// app/shell-tauri/src-tauri/src/printer.rs
// The Linux proof renderer. Windows uses printer_windows.rs; the report parser
// and Printed result are shared so both engines feed the same export contract.
//
// WHAT IT DOES. It loads the proof document `pdf.rs` built into a WebKitGTK web
// view of its own, lets that document's own script cut the flow into leaves,
// reads the leaves back, and asks the same view to print itself into a PDF
// file. One load, one layout, one set of leaf boundaries: the preview shows the
// leaves the printer was handed, which is 043's "the preview is the file, read
// back" met for a format that cannot be read back.
//
// WHY WEBKIT AND NOT A PDF CRATE. The publishing track's design record, section
// (d): `webkit2gtk` with feature `v2_40` is already a direct dependency of this
// crate and nothing else in the 450-package lock rasterizes text or emits PDF.
// It was VERIFIED before it was chosen -- headless, under Xvfb, printing to a
// file with no printer and no CUPS. `gtk` and
// `javascriptcore-rs` are named in Cargo.toml and neither is a new
// package: both are already in the lock under `webkit2gtk` and `tauri`, so
// naming them unifies to the same compilation unit rather than adding one --
// the argument this crate already made for `webkit2gtk` itself.
//
// Rendering needs a display and a live web process. The ignored lifecycle test
// runs under an isolated X display; preview-cli covers the shipped export path.
// The document, stylesheet, page count and gutter rules stay pure in pdf.rs.

use crate::pdf::ProofReport;
#[cfg(target_os = "linux")]
use webkit2gtk::{gio, glib};

/// How long a proof render may take before it is abandoned.
///
/// A BOUND RATHER THAN A HANG. A book with no bound on its leaves is a book
/// whose pagination is O(the manuscript), and a writer whose window stopped
/// answering would have no way to tell a slow book from a broken application.
/// The failure is reported; it is never a silent empty preview.
#[cfg(target_os = "linux")]
const RENDER_TIMEOUT_SECONDS: u32 = 180;

#[derive(serde::Deserialize)]
struct PaginatorOutcome {
    report: Option<ProofReport>,
    error: Option<String>,
}

#[cfg(any(windows, test))]
pub(crate) fn proof_pending(json: &str) -> bool {
    serde_json::from_str::<PaginatorOutcome>(json)
        .is_ok_and(|outcome| outcome.report.is_none() && outcome.error.is_none())
}

pub(crate) fn proof_report(json: &str) -> Result<ProofReport, String> {
    let outcome: PaginatorOutcome = serde_json::from_str(json)
        .map_err(|e| format!("{e}: the proof reported nothing this build can read"))?;
    if let Some(error) = outcome.error {
        return Err(format!("proof layout failed: {error}"));
    }
    outcome
        .report
        .ok_or_else(|| "the proof paginator did not report a result".to_string())
}

#[cfg(any(windows, test))]
pub(crate) fn proof_request_authorized(
    label: &str,
    path: &str,
    expected_label: &str,
    nonce: &str,
) -> bool {
    label == expected_label && path.strip_prefix('/') == Some(nonce)
}

#[cfg(any(windows, test))]
pub(crate) fn proof_navigation_allowed(url: &str, nonce: &str) -> bool {
    url == "about:blank"
        || url == format!("proof://localhost/{nonce}")
        || url == format!("http://proof.localhost/{nonce}")
        || url == format!("https://proof.localhost/{nonce}")
}

/// What one render produced.
pub struct Printed {
    pub report: ProofReport,
    /// The PDF, or None when the caller asked only to paginate.
    pub bytes: Option<Vec<u8>>,
}

#[cfg(test)]
fn proof_test_phase(phase: &str) {
    use std::io::Write;
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock");
    let marker = format!(
        "proof-phase ts={:.3} pid={} {phase}\n",
        timestamp.as_secs_f64(),
        std::process::id()
    );
    // The file first: the watchdog can abort between the two writes, and the test
    // expects every marker it reads from stderr to be in the file.
    if let Some(path) = std::env::var_os("GARRET_PROOF_PHASE_LOG") {
        let result = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .and_then(|mut file| file.write_all(marker.as_bytes()));
        if let Err(error) = result {
            let _ = writeln!(std::io::stderr(), "proof-phase log error: {error}");
        }
    }
    // Direct writes bypass libtest capture and leave no userspace buffer at abort.
    let _ = std::io::stderr().write_all(marker.as_bytes());
}

/// Load `html`, let it paginate itself, and optionally print it.
///
/// MUST RUN ON THE THREAD OWNING THE GTK MAIN CONTEXT. Both callers arrange
/// that: the command path posts through `run_on_main_thread`, and the CLI path
/// owns the loop itself. The `finished` handler is what completes the work, so
/// this function returns as soon as the operation is armed.
#[cfg(target_os = "linux")]
pub fn render(
    html: &str,
    dest: Option<&std::path::Path>,
    page_um: (i64, i64),
    done: impl FnOnce(Result<Printed, String>) + 'static,
) {
    render_with_timeout(html, dest, page_um, RENDER_TIMEOUT_SECONDS, done);
}

#[cfg(target_os = "linux")]
fn render_with_timeout(
    html: &str,
    dest: Option<&std::path::Path>,
    page_um: (i64, i64),
    timeout_seconds: u32,
    done: impl FnOnce(Result<Printed, String>) + 'static,
) {
    use gtk::prelude::*;
    use webkit2gtk::{PrintOperationExt, WebViewExt};

    // A timed-out proof must be terminable without touching the editor's process.
    #[cfg(test)]
    proof_test_phase("creating WebKit context");
    let context = webkit2gtk::WebContext::new_ephemeral();
    #[cfg(test)]
    proof_test_phase("WebKit context created");
    #[cfg(test)]
    proof_test_phase("creating webview");
    let view = webkit2gtk::WebView::with_context(&context);
    #[cfg(test)]
    proof_test_phase("webview created");
    // A REAL TOPLEVEL, NOT AN OFFSCREEN ONE. `Gtk::OffscreenWindow` forces the
    // GL path and WebKitGTK aborts on it under Xvfb -- "GDK is not able to
    // create a GL context: The current backend does not support OpenGL", a core
    // dump rather than an error. Measured; the probe is in the record. The
    // window is never presented, so nothing appears on the writer's desktop.
    let window = gtk::Window::new(gtk::WindowType::Toplevel);
    window.add(&view);
    #[cfg(test)]
    proof_test_phase("realizing window");
    window.realize();
    #[cfg(test)]
    proof_test_phase("window realized");
    #[cfg(test)]
    proof_test_phase("realizing webview");
    view.realize();
    #[cfg(test)]
    proof_test_phase("webview realized");

    let dest = dest.map(|p| p.to_path_buf());
    let holder = std::rc::Rc::new(std::cell::RefCell::new(Some(
        Box::new(done) as Box<dyn FnOnce(Result<Printed, String>)>
    )));
    let keep = std::rc::Rc::new(std::cell::RefCell::new(Some((view.clone(), window))));
    // Where a live print operation waits out its own asynchrony. Cleared with
    // the view, so nothing outlives the render that made it.
    let parked: std::rc::Rc<std::cell::RefCell<Option<webkit2gtk::PrintOperation>>> =
        std::rc::Rc::new(std::cell::RefCell::new(None));
    let timer = std::rc::Rc::new(std::cell::RefCell::new(None::<glib::SourceId>));
    let termination_timer = std::rc::Rc::new(std::cell::RefCell::new(None::<glib::SourceId>));
    let timed_out = std::rc::Rc::new(std::cell::Cell::new(false));

    let answer = {
        let holder = holder.clone();
        let keep = keep.clone();
        let parked = parked.clone();
        let timer = timer.clone();
        let termination_timer = termination_timer.clone();
        move |result: Result<Printed, String>| {
            let Some(callback) = holder.borrow_mut().take() else {
                return;
            };
            if let Some(source) = timer.borrow_mut().take() {
                source.remove();
            }
            if let Some(source) = termination_timer.borrow_mut().take() {
                source.remove();
            }
            // The view and its window outlive this function and are dropped
            // exactly once, when the work is over or abandoned. Dropping them
            // earlier destroys the web process mid-print.
            #[cfg(test)]
            proof_test_phase("WebKit teardown starting");
            let operation = parked.borrow_mut().take();
            drop(operation);
            let kept = keep.borrow_mut().take();
            if let Some((_, window)) = kept {
                unsafe { window.destroy() };
            }
            #[cfg(test)]
            proof_test_phase("WebKit teardown done");
            // The CLI quits its main loop here, after cleanup has finished.
            callback(result);
        }
    };

    {
        let answer = answer.clone();
        let timed_out = timed_out.clone();
        view.connect_web_process_terminated(move |_, reason| {
            let message = if timed_out.get() {
                format!("the proof did not finish within {timeout_seconds} seconds")
            } else {
                format!("the proof web process terminated: {reason:?}")
            };
            answer(Err(message));
        });
    }

    // The timeout is armed before the load, so a document that never finishes
    // loading is bounded too.
    {
        let answer = answer.clone();
        let timer_fired = timer.clone();
        let termination_timer = termination_timer.clone();
        let timed_out = timed_out.clone();
        let weak_view = view.downgrade();
        *timer.borrow_mut() = Some(glib::timeout_add_seconds_local_once(
            timeout_seconds,
            move || {
                timer_fired.borrow_mut().take();
                timed_out.set(true);
                let fallback_timer = termination_timer.clone();
                *termination_timer.borrow_mut() =
                    Some(glib::timeout_add_seconds_local_once(2, move || {
                        fallback_timer.borrow_mut().take();
                        answer(Err(format!(
                            "the proof did not finish within {timeout_seconds} seconds"
                        )));
                    }));
                // Closing IPC cannot interrupt the paginator's synchronous script.
                // Keep pumping GTK until WebKit acknowledges termination.
                if let Some(view) = weak_view.upgrade() {
                    view.terminate_web_process();
                }
            },
        ));
    }

    let printing = std::cell::Cell::new(false);
    let completed = holder.clone();
    view.connect_load_changed(move |view, event| {
        if event != webkit2gtk::LoadEvent::Finished
            || printing.get()
            || timed_out.get()
            || completed.borrow().is_none()
        {
            return;
        }
        #[cfg(test)]
        proof_test_phase("load finished");
        printing.set(true);
        let answer = answer.clone();
        let dest = dest.clone();
        let weak_view = view.downgrade();
        let parked = parked.clone();
        let timed_out = timed_out.clone();
        let completed = completed.clone();
        view.call_async_javascript_function(
            "await window.__proofReady; return JSON.stringify({report:window.__proof || null,error:window.__proofError || null})",
            None,
            None,
            None,
            None::<&gio::Cancellable>,
            move |value| {
                if timed_out.get() || completed.borrow().is_none() {
                    return;
                }
                let Some(view) = weak_view.upgrade() else {
                    return;
                };
                #[cfg(test)]
                proof_test_phase("paginator done");
                let report = match value
                    .map_err(|e| e.to_string())
                    .map(|v| v.to_string())
                    .and_then(|s| proof_report(&s))
                {
                    Ok(report) => report,
                    Err(e) => {
                        answer(Err(e));
                        return;
                    }
                };
                let Some(dest) = dest else {
                    answer(Ok(Printed {
                        report,
                        bytes: None,
                    }));
                    return;
                };
                #[cfg(test)]
                proof_test_phase("creating print operation");
                let operation = webkit2gtk::PrintOperation::new(&view);
                #[cfg(test)]
                proof_test_phase("print operation created");
                let settings = gtk::PrintSettings::new();
                // THE FILE BACKEND, WHICH NEEDS NO PRINTER AND NO CUPS. GTK
                // ships it in-tree; "Print to File" is its printer name and the
                // output uri is where the sheets land.
                settings.set(gtk::PRINT_SETTINGS_OUTPUT_URI, Some(&uri_for(&dest)));
                settings.set(gtk::PRINT_SETTINGS_OUTPUT_FILE_FORMAT, Some("pdf"));
                settings.set_printer("Print to File");
                let setup = gtk::PageSetup::new();
                setup.set_paper_size(&gtk::PaperSize::new_custom(
                    "proof",
                    "Proof",
                    micrometres_to_points(page_um.0),
                    micrometres_to_points(page_um.1),
                    gtk::Unit::Points,
                ));
                // ZERO MARGINS HERE, and the book's own margins are the leaf's
                // padding instead. A margin set twice is a margin applied twice:
                // the printable area would shrink under a leaf box that is
                // already exactly the trim, and every leaf would spill onto a
                // second sheet.
                setup.set_top_margin(0.0, gtk::Unit::Points);
                setup.set_bottom_margin(0.0, gtk::Unit::Points);
                setup.set_left_margin(0.0, gtk::Unit::Points);
                setup.set_right_margin(0.0, gtk::Unit::Points);
                operation.set_print_settings(&settings);
                operation.set_page_setup(&setup);

                let finished = std::cell::RefCell::new(Some((answer.clone(), report, dest)));
                let failed = std::cell::RefCell::new(Some(answer));
                let timed_out_finished = timed_out.clone();
                operation.connect_finished(move |_| {
                    if timed_out_finished.get() {
                        return;
                    }
                    let Some((answer, report, dest)) = finished.borrow_mut().take() else {
                        return;
                    };
                    match std::fs::read(&dest) {
                        Ok(bytes) => answer(Ok(Printed {
                            report,
                            bytes: Some(bytes),
                        })),
                        Err(e) => answer(Err(format!("{}: {e}", dest.display()))),
                    }
                });
                operation.connect_failed(move |_, error| {
                    if timed_out.get() {
                        return;
                    }
                    if let Some(answer) = failed.borrow_mut().take() {
                        answer(Err(error.to_string()));
                    }
                });
                // A LIVE REFERENCE FOR THE LIFE OF THE OPERATION. `print()` is
                // asynchronous; a `PrintOperation` dropped here would take the
                // job with it and the `finished` signal would never arrive.
                // PARKED, NOT LEAKED. `std::mem::forget` was the first draft
                // and it holds one GObject per export for the life of the
                // window; this drops with the view that made it.
                *parked.borrow_mut() = Some(operation.clone());
                #[cfg(test)]
                proof_test_phase("invoking print operation");
                operation.print();
                #[cfg(test)]
                proof_test_phase("print operation invocation returned");
            },
        );
    });

    #[cfg(test)]
    proof_test_phase("invoking load_html");
    view.load_html(html, Some("about:blank"));
    #[cfg(test)]
    proof_test_phase("load_html invocation returned");
}

/// Micrometres as PostScript points, which is what GTK's paper sizes take.
///
/// 1 in is 72 pt and 25 400 um, so a point is 2540/72 um exactly. The division
/// is the only float on this path and it is at the very edge, handing a number
/// to a toolkit that stores doubles anyway.
#[cfg(target_os = "linux")]
fn micrometres_to_points(um: i64) -> f64 {
    um as f64 * 72.0 / 25_400.0
}

/// A path as a `file://` URI.
///
/// Percent-encoded on the conservative side: everything outside the unreserved
/// set plus `/` is escaped, so a destination the writer chose in an OS dialog
/// cannot carry a character that ends the URI. A path is bytes on Linux and the
/// lossy conversion is what the dialog already handed us.
#[cfg(target_os = "linux")]
fn uri_for(path: &std::path::Path) -> String {
    let mut out = String::from("file://");
    for byte in path.to_string_lossy().as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(*byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// A proof render, from a thread that is not the GTK main thread.
///
/// THE COMMAND PATH. `render` must be armed on the thread owning the main
/// context; a Tauri command runs on the async runtime, so the work is posted
/// across and the answer comes back over a channel. Blocking here is safe and
/// deliberate: the thread that is blocked is not the one that has to pump the
/// loop, and an export is already an operation the writer is waiting on.
#[cfg(target_os = "linux")]
pub fn render_via(
    app: &tauri::AppHandle,
    html: &str,
    dest: Option<&std::path::Path>,
    page_um: (i64, i64),
) -> Result<Printed, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let html = html.to_string();
    let dest = dest.map(|p| p.to_path_buf());
    app.run_on_main_thread(move || {
        render(&html, dest.as_deref(), page_um, move |result| {
            let _ = tx.send(result);
        });
    })
    .map_err(|e| e.to_string())?;
    // A wider bound than the render's own, so the render's timeout is what
    // reports a slow book and this only ever fires if the main loop itself is
    // gone -- two failures with two different owners, which is the recorded
    // reason exit codes 2 and 3 are not one code.
    rx.recv_timeout(std::time::Duration::from_secs(
        (RENDER_TIMEOUT_SECONDS + 30) as u64,
    ))
    .map_err(|_| "the proof render never answered".to_string())?
}

/// The same, owning the main loop.
///
/// THE CLI PATH, and it is why `garret export --format pdf` needs a
/// display where the other two formats do not. That is stated in the usage and
/// refused with a sentence rather than a crash: a proof copy is laid out by a
/// web engine, and a web engine needs somewhere to render.
#[cfg(target_os = "linux")]
pub fn render_standalone(
    html: &str,
    dest: Option<&std::path::Path>,
    page_um: (i64, i64),
) -> Result<Printed, String> {
    gtk::init().map_err(|_| {
        "a PDF proof is laid out by a web engine, which needs a display: \
         set DISPLAY or WAYLAND_DISPLAY, or run this under xvfb-run"
            .to_string()
    })?;
    let answer = std::rc::Rc::new(std::cell::RefCell::new(None));
    {
        let answer = answer.clone();
        render(html, dest, page_um, move |result| {
            *answer.borrow_mut() = Some(result);
            gtk::main_quit();
        });
    }
    gtk::main();
    let taken = answer.borrow_mut().take();
    taken.unwrap_or_else(|| Err("the proof render never answered".to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestWatchdog {
        progress: std::sync::mpsc::Sender<Option<&'static str>>,
    }

    impl TestWatchdog {
        fn for_process(timeout: std::time::Duration) -> Self {
            Self::with_process_exit(timeout, true)
        }

        fn with_process_exit(timeout: std::time::Duration, wait_for_process_exit: bool) -> Self {
            proof_test_phase("test process entered; starting watchdog");
            #[cfg(target_os = "linux")]
            rustix::process::setrlimit(
                rustix::process::Resource::Core,
                rustix::process::Rlimit {
                    current: Some(0),
                    maximum: Some(0),
                },
            )
            .expect("disable core dumps for the isolated proof test");
            let (progress, receiver) = std::sync::mpsc::channel();
            let deadline = std::time::Instant::now() + timeout;
            std::thread::spawn(move || {
                proof_test_phase("watchdog thread running");
                let mut phase = "initializing GTK";
                loop {
                    match receiver
                        .recv_timeout(deadline.saturating_duration_since(std::time::Instant::now()))
                    {
                        Ok(Some(next)) => phase = next,
                        Ok(None) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                            if !wait_for_process_exit {
                                return;
                            }
                            phase = "test body returned; waiting for process teardown";
                            proof_test_phase(phase);
                            std::thread::sleep(
                                deadline.saturating_duration_since(std::time::Instant::now()),
                            );
                            break;
                        }
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => break,
                    }
                }
                proof_test_phase(&format!("watchdog expired after {timeout:?}: {phase}"));
                if let Ok(threads) = std::fs::read_dir("/proc/self/task") {
                    for thread in threads.flatten() {
                        let name = std::fs::read_to_string(thread.path().join("comm"))
                            .unwrap_or_else(|error| error.to_string());
                        let wait = std::fs::read_to_string(thread.path().join("wchan"))
                            .unwrap_or_else(|error| error.to_string());
                        proof_test_phase(&format!(
                            "thread {:?}: {}: {}",
                            thread.file_name(),
                            name.trim(),
                            wait.trim()
                        ));
                    }
                }
                std::process::abort();
            });
            proof_test_phase("watchdog armed");
            Self { progress }
        }

        fn phase(&self, phase: &'static str) {
            proof_test_phase(phase);
            self.progress
                .send(Some(phase))
                .expect("watchdog is running");
        }
    }

    impl Drop for TestWatchdog {
        fn drop(&mut self) {
            proof_test_phase("test body end; notifying watchdog");
            let _ = self.progress.send(None);
            proof_test_phase("test body guard dropped");
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn proof_watchdog_bounds_a_blocked_thread_and_cancels_after_completion() {
        use std::os::unix::process::ExitStatusExt;
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};

        const CHILD: &str = "GARRET_PROOF_WATCHDOG_TEST";
        if let Ok(mode) = std::env::var(CHILD) {
            let watchdog = if mode == "teardown" {
                TestWatchdog::for_process(Duration::from_secs(1))
            } else {
                TestWatchdog::with_process_exit(Duration::from_secs(1), false)
            };
            watchdog.phase("deliberately blocked test thread");
            if mode == "blocked" {
                loop {
                    std::thread::park();
                }
            }
            drop(watchdog);
            std::thread::sleep(Duration::from_millis(1250));
            return;
        }
        for mode in ["blocked", "completed", "teardown"] {
            let directory = tempfile::tempdir().unwrap();
            let phase_log = directory.path().join("proof-phases.log");
            std::fs::write(&phase_log, "existing phase log\n").unwrap();
            let mut child = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "printer::tests::proof_watchdog_bounds_a_blocked_thread_and_cancels_after_completion",
                ])
                .env(CHILD, mode)
                .env("GARRET_PROOF_PHASE_LOG", &phase_log)
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            let deadline = Instant::now() + Duration::from_secs(10);
            while child.try_wait().unwrap().is_none() {
                if Instant::now() >= deadline {
                    child.kill().unwrap();
                    child.wait().unwrap();
                    panic!("watchdog child did not finish: {mode}");
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            let output = child.wait_with_output().unwrap();
            let diagnostics = String::from_utf8_lossy(&output.stderr);
            let logged = std::fs::read_to_string(&phase_log).unwrap();
            assert!(logged.starts_with("existing phase log\n"), "{logged}");
            // No --nocapture: even a successful child must expose direct writes.
            for markers in [diagnostics.as_ref(), logged.as_str()] {
                assert!(markers.contains("watchdog armed"), "{mode}: {markers}");
                assert!(
                    markers.contains("deliberately blocked test thread"),
                    "{mode}: {markers}"
                );
            }
            for marker in diagnostics
                .lines()
                .filter(|line| line.starts_with("proof-phase ts="))
            {
                assert!(
                    logged.lines().any(|line| line == marker),
                    "{mode}: missing {marker}"
                );
            }
            if mode != "completed" {
                assert_eq!(output.status.signal(), Some(6), "{diagnostics}");
                assert!(
                    diagnostics.contains("deliberately blocked test thread"),
                    "{diagnostics}"
                );
                assert!(diagnostics.contains("thread "), "{diagnostics}");
                let phase = if mode == "teardown" {
                    "test body returned; waiting for process teardown"
                } else {
                    "deliberately blocked test thread"
                };
                assert!(
                    diagnostics.contains(&format!("watchdog expired after 1s: {phase}")),
                    "{diagnostics}"
                );
            } else {
                assert!(output.status.success(), "{diagnostics}");
            }
        }
    }

    #[test]
    fn proof_document_requires_its_own_window_and_exact_nonce() {
        assert!(proof_request_authorized(
            "proof-abc",
            "/abc",
            "proof-abc",
            "abc"
        ));
        assert!(!proof_request_authorized(
            "main",
            "/abc",
            "proof-abc",
            "abc"
        ));
        assert!(!proof_request_authorized(
            "proof-abc",
            "/abcd",
            "proof-abc",
            "abc"
        ));
        assert!(!proof_request_authorized(
            "proof-abc",
            "/abc/extra",
            "proof-abc",
            "abc"
        ));
    }

    #[test]
    fn proof_navigation_stays_on_its_own_origin() {
        assert!(proof_navigation_allowed(
            "http://proof.localhost/abc",
            "abc"
        ));
        assert!(!proof_navigation_allowed(
            "https://proof.evil.test/abc",
            "abc"
        ));
        assert!(!proof_navigation_allowed(
            "http://proof.localhost/def",
            "abc"
        ));
    }

    #[cfg(target_os = "linux")]
    fn render_for_test(
        html: &str,
        dest: Option<&std::path::Path>,
        page_um: (i64, i64),
        watchdog: &TestWatchdog,
    ) -> Result<Printed, String> {
        render_for_test_with_timeout(html, dest, page_um, watchdog, 15)
    }

    #[cfg(target_os = "linux")]
    fn render_for_test_with_timeout(
        html: &str,
        dest: Option<&std::path::Path>,
        page_um: (i64, i64),
        watchdog: &TestWatchdog,
        timeout_seconds: u32,
    ) -> Result<Printed, String> {
        watchdog.phase("setting up WebKit render");
        let result = std::rc::Rc::new(std::cell::RefCell::new(None));
        let done = result.clone();
        render_with_timeout(html, dest, page_um, timeout_seconds, move |value| {
            *done.borrow_mut() = Some(value);
            proof_test_phase("render answered; draining WebKit callbacks");
            // WebKit's thread-exit queue cleanup can deadlock with IPC dispatch.
            // Let queued callbacks release their references before libtest joins us.
            glib::idle_add_local_full(glib::Priority::LOW, || {
                proof_test_phase("WebKit callbacks drained; leaving GTK");
                gtk::main_quit();
                glib::ControlFlow::Break
            });
        });
        watchdog.phase("dispatching GTK or cleaning up WebKit");
        gtk::main();
        watchdog.phase("checking render result");
        let answer = result.borrow_mut().take().expect("render answered");
        answer
    }

    #[test]
    fn only_an_unfinished_paginator_is_retried() {
        assert!(proof_pending(r#"{"report":null,"error":null}"#));
        assert!(!proof_pending(r#"{"report":null,"error":"image failed"}"#));
        assert!(!proof_pending(r#"{"report":{"leaves":1,"truncated":false,"fontResolved":true,"pages":[]},"error":null}"#));
        assert!(!proof_pending("unreadable"));
    }

    #[test]
    fn paginator_errors_are_returned_before_printing() {
        let error =
            proof_report(r#"{"report":null,"error":"a proof h2 exceeds the page"}"#).unwrap_err();
        assert_eq!(error, "proof layout failed: a proof h2 exceeds the page");
        assert_eq!(
            proof_report(r#"{"report":null,"error":null}"#).unwrap_err(),
            "the proof paginator did not report a result"
        );
    }

    #[test]
    #[ignore = "requires an isolated X display, WebKit and Poppler tools"]
    fn typed_dashes_stay_on_one_line_and_page() {
        let watchdog = TestWatchdog::for_process(std::time::Duration::from_secs(90));
        watchdog.phase("GTK init starting");
        gtk::init().unwrap();
        watchdog.phase("GTK init done");
        let token = format!("{}--{}", "1".repeat(39), "123456789--".repeat(20));
        let flow = format!("<p>123456789-- tail</p><p>123456789-<em>-</em> tail</p><p>123456789--- tail</p><p data-proof-break=\"page\">{token}</p>");
        let shell = r#"<!doctype html><html><head><style>
          @page { size: 180px 150px; margin: 0; }
          html,body { margin: 0; font: 16px/20px monospace; }
          .proof-leaf { width: 180px; height: 150px; box-sizing: border-box;
            padding: 10px; display: flex; flex-direction: column; break-after: page; }
          .proof-runhead,.proof-folio { height: 20px; flex: 0 0 auto; }
          .proof-text { flex: 1 1 auto; min-height: 0; overflow: hidden; }
          p { width: 10.5ch; margin: 0; overflow-wrap: anywhere; hyphens: auto; }
          </style><script type="application/json" id="proof-meta">
          {"book":"Typed dashes","font":"monospace","newPage":false,"markupLimit":null}
          </script></head><body><div id="proof-flow">__FLOW__</div>
          <div id="proof-leaves"></div><script>__SCRIPT__</script><script>
          if (window.__proof) {
            var glyphs = [], text = '', marked = '';
            document.querySelectorAll('.proof-text').forEach(function(column, page) {
              var walk = document.createTreeWalker(column, NodeFilter.SHOW_TEXT);
              while (walk.nextNode()) {
                var node = walk.currentNode;
                text += node.data;
                for (var i = 0; i < node.length; i++) {
                  var range = document.createRange();
                  range.setStart(node, i); range.setEnd(node, i + 1);
                  var box = range.getBoundingClientRect();
                  glyphs.push({ch:node.data[i], page:page, y:box.top});
                }
              }
              column.querySelectorAll('em').forEach(function(em) { marked += em.textContent; });
            });
            var splits = glyphs.filter(function(glyph, i) {
              var previous = glyphs[i - 1];
              return previous && previous.ch === '-' && glyph.ch === '-' &&
                (previous.page !== glyph.page || Math.abs(previous.y - glyph.y) > 1);
            }).length;
            window.__proof.pages.push(JSON.stringify({text:text, marked:marked, splits:splits}));
          }
          </script></body></html>"#;
        let html = shell.replace("__FLOW__", &flow)
            .replace("__SCRIPT__", crate::pdf::PAGINATOR_JS);
        let directory = tempfile::tempdir().unwrap();
        let dest = directory.path().join("dashes.pdf");
        let mut printed = render_for_test(&html, Some(&dest), (47_625, 39_688), &watchdog).unwrap();
        let probe: serde_json::Value = serde_json::from_str(&printed.report.pages.pop().unwrap()).unwrap();
        if let Some(output) = std::env::var_os("GARRET_DASH_TEST_OUTPUT") {
            let output = std::path::PathBuf::from(output);
            std::fs::create_dir_all(&output).unwrap();
            std::fs::copy(&dest, output.join("dashes.pdf")).unwrap();
            std::fs::write(output.join("geometry.json"), serde_json::to_string_pretty(&probe).unwrap()).unwrap();
        }
        assert!(printed.report.leaves > 1);
        assert_eq!(probe["text"], format!("123456789-- tail123456789-- tail123456789--- tail{token}"));
        assert_eq!(probe["marked"], "-");
        assert_eq!(probe["splits"], 0, "a typed dash split across lines or pages: {probe}");
        for flow in [
            format!("<p>{}</p>", "-".repeat(400)),
            format!("<p>before {} after</p>", "-".repeat(400)),
            format!("<h2>Heading {}</h2>", "-".repeat(90)),
        ] {
            let html = shell.replace("__FLOW__", &flow)
                .replace("__SCRIPT__", crate::pdf::PAGINATOR_JS)
                .replace("150px", "350px")
                .replace("p {", "p,h2 { font: inherit;");
            let mut printed = render_for_test(&html, None, (47_625, 92_604), &watchdog)
                .unwrap_or_else(|error| panic!("long hyphen run refused: {flow}: {error:?}"));
            let probe: serde_json::Value = serde_json::from_str(&printed.report.pages.pop().unwrap()).unwrap();
            let expected = flow.replace("<p>", "").replace("</p>", "")
                .replace("<h2>", "").replace("</h2>", "");
            assert_eq!(probe["text"], expected);
        }
        if let Some(output) = std::env::var_os("GARRET_DASH_TEST_OUTPUT") {
            let mut design = crate::design::default_design();
            design.page.width_um = 127_000;
            design.page.height_um = 203_200;
            design.font = "Liberation Serif".into();
            let prose = "The rain had stopped by the time Anna arrived--and the platform still shone under the lamps. She remembered the promise--a small thing, made on an ordinary morning--and waited beside the empty track. ";
            let flow = format!("<p>{prose}{prose}</p><p>{}</p><p>{prose}{prose}</p><p>{prose}{prose}</p>", "-".repeat(100));
            let start = shell.find("<style>").unwrap() + "<style>".len();
            let end = shell.find("</style>").unwrap();
            let html = format!("{}{}{}", &shell[..start],
                crate::pdf::print_stylesheet(&design, &Default::default()), &shell[end..])
                .replace("__FLOW__", &flow).replace("__SCRIPT__", crate::pdf::PAGINATOR_JS);
            let dest = std::path::PathBuf::from(output).join("realistic.pdf");
            render_for_test(&html, Some(&dest), (127_000, 203_200), &watchdog).unwrap();
        }
    }

    #[test]
    #[ignore = "requires an isolated X display and a live WebKit process"]
    fn rich_paragraphs_keep_text_and_marks_and_oversized_headings_refuse() {
        let watchdog = TestWatchdog::for_process(std::time::Duration::from_secs(90));
        fn document(flow: &str) -> String {
            let shell = r#"<!doctype html><html><head><style>
              html,body{margin:0}body{font:16px/20px serif}
              .proof-leaf{width:180px;height:150px;box-sizing:border-box;display:flex;
                flex-direction:column;overflow:hidden}
              .proof-runhead,.proof-folio{height:20px;flex:0 0 auto}
              .proof-text{flex:1 1 auto;min-height:0;overflow:hidden}
              p,h2{margin:0}p{overflow-wrap:anywhere}p.proof-continued{text-indent:0}
              </style><script type="application/json" id="proof-meta">
              {"book":"Test","font":"serif","newPage":false,"markupLimit":null}
              </script></head><body><div id="proof-flow">__FLOW__</div>
              <div id="proof-leaves"></div><script>__SCRIPT__</script>
              <script>if(window.__proof){
                document.querySelectorAll('.proof-text p').forEach(function(p){
                  p.setAttribute('data-lines', String(Math.round(p.offsetHeight / 20)));
                });
                document.querySelectorAll('.proof-text > [data-proof-sink]').forEach(function(el){
                  var box = el.parentNode.getBoundingClientRect();
                  el.setAttribute('data-top', String(Math.round(el.getBoundingClientRect().top - box.top)));
                  el.setAttribute('data-text-height', String(Math.round(box.height)));
                });
                window.__proof.pages = Array.from(document.querySelectorAll('.proof-leaf'),
                  function(page){ return page.outerHTML; });
                if(document.querySelector('.proof-text em strong')){
                  window.__proof.pages.push(JSON.stringify({
                    marked: Array.from(document.querySelectorAll('.proof-text em strong'),
                      function(node){ return node.textContent; }).join(''),
                    underlined: Array.from(document.querySelectorAll('.proof-text u'),
                      function(node){ return node.textContent; }).join('')
                  }));
                }
              }</script></body></html>"#;
            shell
                .replace("__FLOW__", flow)
                .replace("__SCRIPT__", crate::pdf::PAGINATOR_JS)
        }
        let paginate = |html: String| render_for_test(&html, None, (152_400, 228_600), &watchdog);
        fn text_column(page: &str) -> &str {
            let start = page.find("class=\"proof-text\"").expect("text column");
            let start = page[start..].find('>').unwrap() + start + 1;
            let end = page[start..].find("</div>").unwrap() + start;
            &page[start..end]
        }
        fn visible_text(markup: &str) -> String {
            let mut text = String::new();
            let mut inside_tag = false;
            for ch in markup.chars() {
                if ch == '<' {
                    inside_tag = true;
                } else if ch == '>' {
                    inside_tag = false;
                } else if !inside_tag {
                    text.push(ch);
                }
            }
            text
        }

        watchdog.phase("GTK init starting");
        gtk::init().unwrap();
        watchdog.phase("GTK init done");
        let before = "before  ".repeat(35);
        let marked = "café\tinside  marks ".repeat(35);
        let after = "after  ".repeat(35);
        let flow = format!("<p>{before}<em><strong>{marked}</strong></em><u>{after}</u></p>");
        let mut rendered = paginate(document(&flow)).unwrap();
        assert!(rendered.report.leaves > 1);
        let marks: serde_json::Value =
            serde_json::from_str(&rendered.report.pages.pop().expect("mark probe")).unwrap();
        assert_eq!(marks["marked"].as_str(), Some(marked.as_str()));
        assert_eq!(marks["underlined"].as_str(), Some(after.as_str()));
        let columns: Vec<_> = rendered
            .report
            .pages
            .iter()
            .map(|p| text_column(p))
            .collect();
        assert_eq!(
            columns.iter().map(|p| visible_text(p)).collect::<String>(),
            format!("{before}{marked}{after}")
        );
        assert!(columns.iter().any(|p| p.contains("<em><strong>")));
        assert!(columns.iter().any(|p| p.contains("<u>")));
        assert!(
            columns.iter().all(|p| p.contains("data-lines=\"2\"")
                || (3..=7).any(|n| p.contains(&format!("data-lines=\"{n}\"")))),
            "a splittable paragraph left a one-line fragment: {columns:?}"
        );

        let deep = "deeply marked words ".repeat(250);
        let final_run = "final marked words ".repeat(20);
        let all_marked = format!(
            "<p><br><em><strong>{deep}</strong></em><br>\
             <em><strong>{final_run}</strong></em><br></p>"
        );
        let mut marked_proof = paginate(document(&all_marked)).unwrap();
        assert!(marked_proof.report.leaves > 3);
        let marks: serde_json::Value =
            serde_json::from_str(&marked_proof.report.pages.pop().expect("mark probe")).unwrap();
        let expected_marked = format!("{deep}{final_run}");
        assert_eq!(marks["marked"].as_str(), Some(expected_marked.as_str()));
        let marked_columns: Vec<_> = marked_proof
            .report
            .pages
            .iter()
            .map(|p| text_column(p))
            .collect();
        assert_eq!(
            marked_columns
                .iter()
                .map(|p| visible_text(p))
                .collect::<String>(),
            expected_marked
        );
        assert_eq!(
            marked_columns
                .iter()
                .map(|p| p.matches("<br").count())
                .sum::<usize>(),
            3,
            "a hard break was lost at a split"
        );

        for token in ["😀".repeat(200), format!("short {}", "😀".repeat(200))] {
            let unicode = paginate(document(&format!("<p>{token}</p>"))).unwrap();
            assert!(unicode.report.leaves > 1);
            assert_eq!(
                unicode
                    .report
                    .pages
                    .iter()
                    .map(|p| visible_text(text_column(p)))
                    .collect::<String>(),
                token
            );
        }

        let too_wide = format!("<h2 style=\"white-space:nowrap\">{}</h2>", "W".repeat(300));
        let refused = match paginate(document(&too_wide)) {
            Ok(_) => panic!("an overflowing heading was printed"),
            Err(error) => error,
        };
        assert_eq!(refused, "proof layout failed: a proof h2 exceeds the page");

        let impossible_pair = "<h2 style=\"height:100px\">Head</h2><p>tail</p>";
        let refused = match paginate(document(impossible_pair)) {
            Ok(_) => panic!("an unplaceable heading pair was printed"),
            Err(error) => error,
        };
        assert_eq!(
            refused,
            "proof layout failed: a proof heading and following block exceed the page"
        );

        // A SUNK OPENING starts that far down a fresh leaf: the text area of
        // this fixture is 110px.
        let half = paginate(document(
            "<h2 data-proof-sink=\"half\">Chapter</h2><p>text</p>",
        ))
        .unwrap();
        assert_eq!(half.report.leaves, 1);
        assert!(half.report.pages[0].contains("margin-top: 55px"), "{:?}", half.report.pages);
        // The RENDERED offset of the opening inside its text area, not the
        // style that was asked for: a half is a half of the text block, within
        // a line (20px here).
        let offset = |page: &str| -> (f64, f64) {
            let read = |name: &str| -> f64 {
                let at = page.find(name).unwrap_or_else(|| panic!("{name}: {page}")) + name.len();
                page[at..].split('"').next().unwrap().parse().unwrap()
            };
            (read("data-top=\""), read("data-text-height=\""))
        };
        let (top, height) = offset(&half.report.pages[0]);
        assert_eq!(height, 110.0);
        assert!((top - height / 2.0).abs() <= 20.0, "half: {top} of {height}");
        let third = paginate(document(
            "<p>before</p><h2 data-proof-sink=\"third\">Chapter</h2><p>text</p>",
        ))
        .unwrap();
        assert_eq!(third.report.leaves, 2, "a sunk opening opens its own leaf");
        assert!(!third.report.pages[0].contains("Chapter"));
        assert!(third.report.pages[1].contains("margin-top: 37px"), "{:?}", third.report.pages);
        let (top, height) = offset(&third.report.pages[1]);
        assert!((top - height / 3.0).abs() <= 20.0, "third: {top} of {height}");
        // With the ornament above the title the ornament leads and carries the
        // sink; the title follows it.
        let led = paginate(document(
            "<p class=\"ornament ornament-above\" data-proof-sink=\"third\">*</p><h2>Head</h2><p>text</p>",
        ))
        .unwrap();
        let (top, height) = offset(&led.report.pages[0]);
        assert!((top - height / 3.0).abs() <= 20.0, "led: {top} of {height}");

        // A sink that leaves no room for the heading and its text gives way
        // rather than refusing the proof; the same pair without a sink is the
        // refusal asserted above.
        let yielded = paginate(document(
            "<h2 data-proof-sink=\"half\" style=\"height:60px\">Head</h2><p>tail</p>",
        ))
        .unwrap();
        assert_eq!(yielded.report.leaves, 1);
        assert!(!yielded.report.pages[0].contains("margin-top"), "{:?}", yielded.report.pages);

        // A leaf is named by the division that starts it: not the leaf before
        // it, and also when the leaf was made before the division arrived.
        let heads = |flow: &str| -> Vec<String> {
            paginate(document(flow)).unwrap().report.pages.iter().map(|page| {
                let head = page.split_once("class=\"proof-runhead\"").unwrap().1;
                head.split_once('>').unwrap().1.split_once('<').unwrap().0.to_string()
            }).collect()
        };
        let named = |tag: &str, class: &str, name: &str| format!(
            "<{tag} class=\"{class}\" data-proof-break=\"page\" data-proof-running=\"{name}\">*</{tag}>");
        let (one, two) = (named("p", "ornament", "One"), named("p", "ornament", "Two"));
        let page = "<p data-proof-break=\"page\">text</p>";
        assert_eq!(heads(&format!("<p>a</p>{page}{one}{page}{two}{page}")), ["Test", "Test", "One", "Test", "Two", "Test"]);
        assert_eq!(heads(&format!("<p>a</p>{one}{two}{page}{page}")), ["Test", "Test", "Two", "Test", "Two"]);
        let plate = "<div data-proof-leaf=\"interior\">plate</div>";
        let after = named("h2", "", "Three");
        assert_eq!(heads(&format!("<p>a</p>{plate}{after}"))[2], "Three");
        assert_eq!(heads("<h2 data-proof-running=\"Front\">Front</h2><p>a</p><p data-proof-running=\"Test\">b</p>"), ["Test"]);

        // A heading group is never left at the foot of a leaf without the text
        // it introduces, whichever side the ornament is on.
        let long = "words to wrap ".repeat(40);
        let below = paginate(document(&format!(
            "<p>a</p><p>b</p><p>c</p><h2>Head</h2><p class=\"ornament\">*</p><p>{long}</p>"
        )))
        .unwrap();
        assert!(!below.report.pages[0].contains("Head"), "{:?}", below.report.pages);
        assert!(below.report.pages[1].contains("Head"));
        let above = paginate(document(&format!(
            "<p>a</p><p>b</p><p>c</p><p class=\"ornament ornament-above\">*</p>\
             <h2>Head</h2><p>{long}</p>"
        )))
        .unwrap();
        assert!(!above.report.pages[0].contains("ornament"), "{:?}", above.report.pages);
        let second = &above.report.pages[1];
        assert!(second.find("ornament").unwrap() < second.find("Head").unwrap());
        let stacked = paginate(document(&format!(
            "<p>a</p><p>b</p><p>c</p><h2>Part</h2><h2>Scene</h2><p>{long}</p>"
        )))
        .unwrap();
        assert!(!stacked.report.pages[0].contains("Part"), "{:?}", stacked.report.pages);
        assert!(stacked.report.pages[1].contains("Part"));
    }

    #[test]
    #[ignore = "requires an isolated X display, WebKit and Poppler tools"]
    fn notes_figures_and_plates_decode_before_layout_and_print_intact() {
        use std::process::Command;
        let watchdog = TestWatchdog::for_process(std::time::Duration::from_secs(180));
        watchdog.phase("GTK init starting");
        gtk::init().unwrap();
        watchdog.phase("GTK init done");
        let directory = tempfile::tempdir().unwrap();
        let dest = directory.path().join("notes-figures.pdf");
        let design = crate::design::default_design();
        let page = (design.page.width_um, design.page.height_um);
        let document = crate::pdf::publication_tests::document("Platecaption: the complete survey occupies its own interior leaf.");
        let delayed = document.replace("<script>function proofFigureDpi", r#"<script>
            var originalDecode = HTMLImageElement.prototype.decode;
            var decodeCalls = 0, decoded = 0;
            HTMLImageElement.prototype.decode = function() {
                decodeCalls += 1;
                var image = this;
                return new Promise(function(resolve) { setTimeout(resolve, 120); })
                  .then(function() { return originalDecode.call(image); })
                  .then(function() { decoded += 1; });
            };
            function proofFigureDpi"#);
        let delayed = delayed.replace("  try {\n  var current", "  try {\n  if (decoded !== 3) throw new Error('pagination started before decode');\n  var current");
        assert_ne!(delayed, document, "decode probe was not installed");
        let probe = r#"<script>
          window.__proofReady.then(function() {
            if (decodeCalls !== 3 || decoded !== 3) throw new Error('decode barrier missing');
            var geometry = [];
            document.querySelectorAll('figure').forEach(function(figure) {
              var box = figure.closest('.proof-text').getBoundingClientRect();
              var image = figure.querySelector('img').getBoundingClientRect();
              var caption = figure.querySelector('figcaption').getBoundingClientRect();
              var page = figure.closest('.proof-leaf');
              if (image.bottom > caption.top + 1 || caption.bottom > box.bottom + 1 || image.top < box.top - 1 || image.left < box.left - 1 || image.right > box.right + 1) throw new Error('figure containment failed');
              var preceding = figure.previousElementSibling;
              if (preceding && preceding.tagName === 'P' && image.top - preceding.getBoundingClientRect().bottom < parseFloat(getComputedStyle(figure).fontSize) * 0.59) throw new Error('figure top spacing missing');
              var captionSize = parseFloat(getComputedStyle(figure.querySelector('figcaption')).fontSize);
              var bodySize = parseFloat(getComputedStyle(figure).fontSize);
              if (Math.abs(captionSize / bodySize - 0.9) > 0.01 || caption.top - image.bottom < captionSize * 0.39) throw new Error('caption size or spacing missing');
              geometry.push({id:figure.getAttribute('data-instance'), page:Number(page.getAttribute('data-folio')), kind:page.getAttribute('data-kind'), image:{x:image.left-box.left,y:image.top-box.top,width:image.width,height:image.height}, caption:{y:caption.top-box.top,height:caption.height}, column:{width:box.width,height:box.height}, decoded:decoded});
            });
            window.__proof.pages.push(JSON.stringify(geometry));
          }).catch(function(error) { window.__proofError = error.message; });
        </script>"#;
        let delayed = delayed.replace("</body>", &format!("{probe}</body>"));
        let mut printed = render_for_test(&delayed, Some(&dest), page, &watchdog).unwrap();
        let geometry: serde_json::Value = serde_json::from_str(&printed.report.pages.pop().unwrap()).unwrap();
        assert_eq!(geometry.as_array().unwrap().len(), 3);
        assert_eq!(printed.report.figures.len(), 3);
        for check in &printed.report.figures {
            assert!(check.dpi > 0.0);
            assert_eq!(check.warning, check.dpi < 300.0);
            assert_eq!(check.flag, check.dpi < 200.0);
        }
        let plate = printed.report.pages.iter().find(|p| p.contains("data-kind=\"interior\"")).unwrap();
        assert!(plate.contains("Platecaption:"));
        assert!(!plate.contains("Afterplate:"));
        assert!(!plate.contains("The river"));
        assert!(plate.contains("class=\"proof-folio\">"));
        let last = printed.report.pages.last().unwrap();
        assert!(last.contains("Crossingnote:"), "book notes must follow the last chapter");
        assert_eq!(crate::pdf::pdf_page_count(printed.bytes.as_ref().unwrap()), Some(printed.report.leaves));
        let outside = |program: &str, args: &[&str]| {
            let output = Command::new(program).args(args).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            String::from_utf8(output.stdout).unwrap()
        };
        let text = outside("pdftotext", &["-layout", dest.to_str().unwrap(), "-"]);
        let pages: Vec<_> = text.split('\u{c}').collect();
        let plate_page = pages.iter().position(|text| text.contains("Platecaption:")).unwrap() + 1;
        let images = outside("pdfimages", &["-list", dest.to_str().unwrap()]);
        assert!(images.lines().skip(2).any(|line| line.split_whitespace().next().and_then(|s| s.parse::<usize>().ok()) == Some(plate_page)));
        assert!(!pages[plate_page - 1].contains("Afterplate:"));
        assert!(text.find("Arrivalprose:") < text.find("Crossingnote:"));
        assert!(text.contains("Second line retained."));
        for (align, caption, image_at, caption_at) in [
            ("left", "right", 0.0, 1.0), ("right", "left", 0.5, 0.0), ("center", "left", 0.25, 0.0),
        ] {
            let side = if align == "center" { String::new() } else { format!(" data-align=\"{align}\"") };
            let placed = document.replace(" data-width=\"half\"", &format!("{side} data-caption-align=\"{caption}\" data-placed data-width=\"half\""));
            let probe = r#"<script>
              window.__proofReady.then(function() {
                var figure = document.querySelector('figure[data-placed]');
                var box = figure.closest('.proof-text').getBoundingClientRect();
                var image = figure.querySelector('img').getBoundingClientRect();
                var range = document.createRange(); range.selectNodeContents(figure.querySelector('figcaption'));
                var line = range.getClientRects()[0];
                window.__proof.pages.push(JSON.stringify([(image.left - box.left) / box.width, image.width / box.width,
                  (line.left - image.left) / (image.width - line.width)]));
              }).catch(function(error) { window.__proofError = error.message; });
            </script>"#;
            let mut shown = render_for_test(&placed.replace("</body>", &format!("{probe}</body>")), None, page, &watchdog).unwrap();
            let found: Vec<f64> = serde_json::from_str(&shown.report.pages.pop().unwrap()).unwrap();
            for (found, wanted) in found.iter().zip([image_at, 0.5, caption_at]) {
                assert!((found - wanted).abs() < 0.02, "{align} {caption}: {found} is not {wanted}");
            }
        }
        if let Some(out) = std::env::var_os("GARRET_PDF_TEST_OUTPUT") {
            let out = std::path::PathBuf::from(out);
            std::fs::create_dir_all(&out).unwrap();
            std::fs::copy(&dest, out.join("notes-figures.pdf")).unwrap();
            std::fs::write(out.join("geometry.json"), serde_json::to_string_pretty(&geometry).unwrap()).unwrap();
            std::fs::write(out.join("report.json"), serde_json::to_string_pretty(&printed.report).unwrap()).unwrap();
            std::fs::write(out.join("images.txt"), images).unwrap();
            std::fs::write(out.join("text.txt"), &text).unwrap();
        }
        assert!(text.contains("***"), "scene separator missing from the PDF");
        let start = document.find("<figure class=\"proof-figure\"").unwrap();
        let end = start + document[start..].find("</figure>").unwrap() + "</figure>".len();
        let flow_start = document.find("<div id=\"proof-flow\">\n").unwrap() + "<div id=\"proof-flow\">\n".len();
        let flow_end = flow_start + document[flow_start..].find("</div>\n<div id=\"proof-leaves\">").unwrap();
        let heading_figure = format!("{}<h2>Survey</h2>{}{}", &document[..flow_start], &document[start..end], &document[flow_end..]);
        let heading_figure = render_for_test(&heading_figure, None, page, &watchdog).unwrap();
        assert_eq!(heading_figure.report.leaves, 1, "the image must shrink below its heading");
        assert!(heading_figure.report.pages[0].contains("Fullcaption:"));
        let plate_start = document.find("<figure class=\"proof-figure\" data-proof-leaf=\"interior\"").unwrap();
        let plate_end = plate_start + document[plate_start..].find("</figure>").unwrap() + "</figure>".len();
        for prose in ["", "<p>Beforeplateheading: preceding prose stays behind.</p>"] {
            let heading_plate = format!("{}{prose}<h2>Platepart</h2><div class=\"ornament\">*</div><h3>Platesurvey</h3>{}{}", &document[..flow_start], &document[plate_start..plate_end], &document[flow_end..]);
            let heading_plate = render_for_test(&heading_plate, None, page, &watchdog).unwrap();
            assert_eq!(heading_plate.report.leaves, if prose.is_empty() { 1 } else { 2 });
            let plate = heading_plate.report.pages.last().unwrap();
            assert!(plate.contains("Platepart") && plate.contains("Platesurvey") && plate.contains("Platecaption:"));
            assert!(!plate.contains("Beforeplateheading:"));
        }
        let rotated = crate::pdf::publication_tests::exif_document();
        let rotated = rotated.replace("</body>", r#"<script>
          window.__proofReady.then(function() {
            document.querySelectorAll('figure').forEach(function(figure) {
              var image = figure.querySelector('img').getBoundingClientRect();
              var width = Number(figure.getAttribute('data-pixels-width'));
              var height = Number(figure.getAttribute('data-pixels-height'));
              if (figure.getAttribute('data-orientation') !== '6' || Math.abs(image.width / image.height - height / width) > 0.001) throw new Error('EXIF print geometry is not oriented');
              var expected = Math.min(height / (image.width / 96), width / (image.height / 96));
              if (Math.abs(Number(figure.getAttribute('data-dpi')) - expected) > 0.01) throw new Error('EXIF DPI is not oriented');
            });
          }).catch(function(error) { window.__proofError = error.message; });
        </script></body>"#);
        let rotated = render_for_test(&rotated, None, page, &watchdog).unwrap();
        assert_eq!(rotated.report.figures.len(), 3);
        assert!(rotated.report.figures.iter().all(|figure| figure.warning && figure.flag));
        let png = crate::pdf::publication_tests::png_exif_document();
        let png = png.replace("</body>", r#"<script>
          window.__proofReady.then(function() {
            document.querySelectorAll('figure').forEach(function(figure) {
              var image = figure.querySelector('img');
              var box = image.getBoundingClientRect();
              if (figure.getAttribute('data-orientation') !== '6' || image.naturalWidth !== 300 || image.naturalHeight !== 200) throw new Error('PNG eXIf fixture did not retain raw geometry');
              if (Math.abs(box.width / box.height - 1.5) > 0.001) throw new Error('PNG eXIf distorted the proof');
              var expected = Math.min(300 / (box.width / 96), 200 / (box.height / 96));
              if (Math.abs(Number(figure.getAttribute('data-dpi')) - expected) > 0.01) throw new Error('PNG eXIf DPI does not match displayed pixels');
            });
          }).catch(function(error) { window.__proofError = error.message; });
        </script></body>"#);
        let png = render_for_test(&png, None, page, &watchdog).unwrap();
        assert_eq!(png.report.figures.len(), 3);
        for (bytes, mime) in [
            (&include_bytes!("../fixtures/black-and-clear.png")[..40], "image/png"),
            (&include_bytes!("../fixtures/two-halves.jpg")[..40], "image/jpeg"),
        ] {
            let legacy = crate::pdf::publication_tests::legacy_cover_document(bytes, mime).replace("</body>", r#"<script>
              Promise.resolve(window.__proofReady).then(function() {
                if (document.querySelector('.proof-plate img').naturalWidth !== 0) throw new Error('damaged cover fixture decoded');
              }).catch(function(error) { window.__proofError = error.message; });
            </script></body>"#);
            let legacy = render_for_test(&legacy, Some(&dest), page, &watchdog).unwrap();
            assert!(legacy.report.figures.is_empty());
            assert!(legacy.report.pages[0].contains("data-kind=\"plate\""));
            assert!(outside("pdftotext", &["-layout", dest.to_str().unwrap(), "-"]).contains("Legacycoverprose:"));
            assert_eq!(crate::pdf::pdf_page_count(legacy.bytes.as_ref().unwrap()), Some(legacy.report.leaves));
        }
        for (bytes, mime) in [
            (include_bytes!("../fixtures/partial-cover.png").as_slice(), "image/png"),
            (include_bytes!("../fixtures/partial-cover.jpg").as_slice(), "image/jpeg"),
        ] {
            let legacy = crate::pdf::publication_tests::legacy_cover_document(bytes, mime);
            let legacy = render_for_test(&legacy, Some(&dest), page, &watchdog).unwrap();
            assert!(legacy.report.figures.is_empty());
            let images = outside("pdfimages", &["-list", dest.to_str().unwrap()]);
            assert!(images.lines().skip(2).any(|line| {
                let columns: Vec<_> = line.split_whitespace().collect();
                columns.first() == Some(&"1") && columns.get(3) == Some(&"1200") && columns.get(4) == Some(&"1800")
            }), "partial {mime} cover lost its image: {images}");
            assert!(outside("pdftotext", &["-layout", dest.to_str().unwrap(), "-"]).contains("Legacycoverprose:"));
        }
        let refused = crate::pdf::publication_tests::document(&"Caption line\n".repeat(100));
        let error = match render_for_test(&refused, None, page, &watchdog) { Ok(_) => panic!("unfit caption printed"), Err(error) => error };
        assert_eq!(error, "proof layout failed: a proof figure caption exceeds the page");
        let broken = document.replace("<script>function proofFigureDpi", "<script>HTMLImageElement.prototype.decode = function() { return Promise.reject(new Error('broken figure')); }; function proofFigureDpi");
        assert_ne!(broken, document);
        let error = match render_for_test(&broken, None, page, &watchdog) { Ok(_) => panic!("undecoded image printed"), Err(error) => error };
        assert_eq!(error, "proof layout failed: a proof image did not decode");
        let stalled = document.replace("<script>function proofFigureDpi", "<script>HTMLImageElement.prototype.decode = function() { return new Promise(function() {}); }; function proofFigureDpi");
        let error = match render_for_test_with_timeout(&stalled, None, page, &watchdog, 2) { Ok(_) => panic!("stalled decode printed"), Err(error) => error };
        assert_eq!(error, "the proof did not finish within 2 seconds");
    }

    #[test]
    #[ignore = "requires an isolated X display, WebKit and Poppler tools"]
    fn printed_rich_paragraph_is_readable_from_the_pdf() {
        use crate::covers::CoverFit;
        use crate::design::{default_design, ChapterStyle};
        use crate::export::Book;
        use crate::pdf::{pdf_page_count, proof_document, Cover, Proof};
        use std::process::Command;

        let watchdog = TestWatchdog::for_process(std::time::Duration::from_secs(90));
        watchdog.phase("GTK init starting");
        gtk::init().unwrap();
        watchdog.phase("GTK init done");
        let chapters = vec![("chapter".to_string(), "Chapter".to_string(), 0)];
        let book = Book {
            publication: None,
            single_scene: false,
            name: "Proof Test",
            contents_title: "Contents",
            front: &[],
            chapters: &chapters,
            back: &[],
        };
        let body = serde_json::json!({
            "type": "doc",
            "content": [{"type": "paragraph", "content": [
                {"type": "text", "text": format!("Beginproof {}", "plain words ".repeat(220))},
                {"type": "text", "text": format!("Middleproof {}", "marked words ".repeat(220)),
                    "marks": [{"type": "em"}, {"type": "strong"}]},
                {"type": "text", "text": format!("{}Endproof", "final words ".repeat(220)),
                    "marks": [{"type": "underline"}]}
            ]}]
        })
        .to_string();
        let bodies = std::collections::HashMap::from([("chapter".to_string(), body)]);
        let design = default_design();
        let html = proof_document(&Proof {
            language: "en",
            book: &book,
            openings: Default::default(),
            bodies: &bodies,
            design: &design,
            style: ChapterStyle {
                glyph: None,
                new_page: false,
                caps_title: false,
                drop_cap: false,
                ..Default::default()
            },
            front_cover: Some(Cover {
                bytes: include_bytes!("../fixtures/black-and-clear.png").to_vec(),
                media_type: "image/png",
                fit: CoverFit::Contain,
            }),
            back_cover: Some(Cover {
                bytes: include_bytes!("../fixtures/black-and-clear.png").to_vec(),
                media_type: "image/png",
                fit: CoverFit::Fill,
            }),
            markup_limit: None,
            pin: None,
        });
        let directory = tempfile::tempdir().unwrap();
        let dest = directory.path().join("proof.pdf");
        let printed = render_for_test(
            &html,
            Some(&dest),
            (design.page.width_um, design.page.height_um),
            &watchdog,
        )
        .unwrap();
        let bytes = printed.bytes.expect("printed bytes");
        assert!(printed.report.leaves > 4);
        assert!(printed.report.pages[0].contains("data-kind=\"plate\""));
        assert!(printed.report.pages[1].contains("data-kind=\"title\""));
        assert!(printed
            .report
            .pages
            .last()
            .unwrap()
            .contains("data-kind=\"plate\""));
        assert_eq!(pdf_page_count(&bytes), Some(printed.report.leaves));

        let info = Command::new("pdfinfo").arg(&dest).output().unwrap();
        assert!(
            info.status.success(),
            "{}",
            String::from_utf8_lossy(&info.stderr)
        );
        let info = String::from_utf8(info.stdout).unwrap();
        let pages: u32 = info
            .lines()
            .find_map(|line| line.strip_prefix("Pages:"))
            .expect("pdfinfo page count")
            .trim()
            .parse()
            .unwrap();
        assert_eq!(pages, printed.report.leaves);

        let images = Command::new("pdfimages")
            .args(["-list"])
            .arg(&dest)
            .output()
            .unwrap();
        assert!(
            images.status.success(),
            "{}",
            String::from_utf8_lossy(&images.stderr)
        );
        let image_pages: Vec<u32> = String::from_utf8(images.stdout)
            .unwrap()
            .lines()
            .skip(2)
            .filter_map(|line| line.split_whitespace().next()?.parse().ok())
            .collect();
        assert!(
            image_pages.contains(&1),
            "front cover image missing: {image_pages:?}"
        );
        assert!(
            image_pages.contains(&pages),
            "back cover image is not last: {image_pages:?}"
        );

        let extracted = Command::new("pdftotext")
            .args(["-layout", dest.to_str().unwrap(), "-"])
            .output()
            .unwrap();
        assert!(
            extracted.status.success(),
            "{}",
            String::from_utf8_lossy(&extracted.stderr)
        );
        let extracted = String::from_utf8(extracted.stdout).unwrap();
        // The PDF reader emits the font's fi ligature as one Unicode scalar.
        let extracted = extracted.replace('ﬁ', "fi");
        let normalized = extracted.split_whitespace().collect::<Vec<_>>().join(" ");
        for marker in ["Beginproof", "Middleproof", "Endproof"] {
            assert!(normalized.contains(marker), "PDF lost {marker}");
        }
        for word in ["plain", "marked", "final"] {
            assert_eq!(
                normalized
                    .split_whitespace()
                    .filter(|part| *part == word)
                    .count(),
                220,
                "PDF lost prose from the {word} run"
            );
        }
        assert!(
            normalized.find("Beginproof") < normalized.find("Middleproof")
                && normalized.find("Middleproof") < normalized.find("Endproof")
        );
        assert!(normalized.rfind("final words") < normalized.rfind("Endproof"));

        if let Some(stem) = std::env::var_os("WRITE_PROOF_SCREENSHOT") {
            let shot = Command::new("pdftoppm")
                .args([
                    "-f",
                    "3",
                    "-l",
                    "3",
                    "-scale-to",
                    "1200",
                    "-png",
                    "-singlefile",
                ])
                .arg(&dest)
                .arg(stem)
                .output()
                .unwrap();
            assert!(
                shot.status.success(),
                "{}",
                String::from_utf8_lossy(&shot.stderr)
            );
        }
    }

    #[test]
    #[ignore = "requires an isolated X display and a live WebKit process"]
    fn a_busy_proof_times_out_once_without_killing_another_view() {
        use gtk::prelude::*;
        use javascriptcore::ValueExt;
        use webkit2gtk::WebViewExt;
        proof_test_phase("GTK init starting");
        gtk::init().unwrap();
        proof_test_phase("GTK init done");
        // Avoid the process-global default context: libtest runs this on a
        // worker, but drops globals on its main thread after that worker exits.
        let other_context = webkit2gtk::WebContext::new_ephemeral();
        let other = webkit2gtk::WebView::with_context(&other_context);
        let other_window = gtk::Window::new(gtk::WindowType::Toplevel);
        other_window.add(&other);
        other_window.realize();
        other.realize();
        let ready = std::rc::Rc::new(std::cell::Cell::new(false));
        let ready_load = ready.clone();
        other.connect_load_changed(move |_, event| {
            if event == webkit2gtk::LoadEvent::Finished {
                ready_load.set(true);
                gtk::main_quit();
            }
        });
        other.load_html("<script>window.sentinel = 42</script>", None);
        gtk::main();
        assert!(ready.get());
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("busy.pdf");
        let calls = std::rc::Rc::new(std::cell::Cell::new(0));
        let error = std::rc::Rc::new(std::cell::RefCell::new(None));
        let calls_done = calls.clone();
        let error_done = error.clone();
        let started = std::time::Instant::now();
        render_with_timeout(
            "<script>while (true) {}</script>",
            Some(&dest),
            (152_400, 228_600),
            1,
            move |result| {
                calls_done.set(calls_done.get() + 1);
                *error_done.borrow_mut() = Some(result.err());
                gtk::main_quit();
            },
        );
        gtk::main();
        assert_eq!(calls.get(), 1);
        assert_eq!(
            error.borrow().as_ref().unwrap().as_deref(),
            Some("the proof did not finish within 1 seconds")
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        assert!(!dest.exists());
        let sentinel = std::rc::Rc::new(std::cell::Cell::new(0));
        let sentinel_done = sentinel.clone();
        other.evaluate_javascript(
            "window.sentinel",
            None,
            None,
            None::<&gio::Cancellable>,
            move |value| {
                sentinel_done.set(value.unwrap().to_int32());
                gtk::main_quit();
            },
        );
        gtk::main();
        assert_eq!(sentinel.get(), 42);
        let normal_calls = std::rc::Rc::new(std::cell::Cell::new(0));
        let normal_done = normal_calls.clone();
        render_with_timeout(
            r#"<script>window.__proof = {leaves:1,truncated:false,fontResolved:true,pages:["ok"]}</script>"#,
            None,
            (152_400, 228_600),
            1,
            move |result| {
                normal_done.set(normal_done.get() + 1);
                assert_eq!(result.unwrap().report.leaves, 1);
                gtk::main_quit();
            },
        );
        gtk::main();
        // Run beyond both short render deadlines to catch late completion.
        glib::timeout_add_seconds_local_once(3, gtk::main_quit);
        gtk::main();
        assert_eq!(normal_calls.get(), 1);
        assert_eq!(calls.get(), 1);
        unsafe {
            other_window.destroy();
        }
    }

    /// The two pure lines in this file, and they are the two that can be wrong
    /// without anything looking wrong: a bad conversion prints a book at the
    /// wrong size and a bad URI prints it nowhere.
    #[test]
    fn a_trim_size_converts_to_the_points_gtk_takes() {
        // 1 in is 72 pt and 25 400 um. 6 x 9 in is 432 x 648 pt, which is what
        // `pdfinfo` reports for a proof of this book -- the number the probe
        // read back off a real file.
        assert_eq!(micrometres_to_points(152_400), 432.0);
        assert_eq!(micrometres_to_points(228_600), 648.0);
        assert_eq!(micrometres_to_points(25_400), 72.0);
    }

    #[test]
    fn a_destination_with_a_space_or_a_hash_in_it_still_names_one_file() {
        // A writer names this file in an OS dialog, so it can hold anything a
        // filename can. A bare `file://` join would end the URI at the `#` and
        // print the book to a path nobody asked for.
        assert_eq!(
            uri_for(std::path::Path::new("/tmp/a b.pdf")),
            "file:///tmp/a%20b.pdf"
        );
        assert_eq!(
            uri_for(std::path::Path::new("/tmp/x#1.pdf")),
            "file:///tmp/x%231.pdf"
        );
        assert_eq!(
            uri_for(std::path::Path::new("/tmp/plain.pdf")),
            "file:///tmp/plain.pdf"
        );
        // Non-ASCII is bytes, and every byte is escaped rather than passed on.
        assert_eq!(
            uri_for(std::path::Path::new("/tmp/\u{e9}.pdf")),
            "file:///tmp/%C3%A9.pdf"
        );
    }
}
