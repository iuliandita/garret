//! Quit from the Dock, logging out and shutting down ask the application to
//! terminate. The window toolkit's delegate does not answer that question, so
//! the system would end the process without a close request. This adds the
//! missing answer: the same question as closing the window, while the system
//! waits.

use crate::close_state::{CloseState, Request};
use dispatch2::DispatchQueue;
use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
use objc2::{ffi, sel, MainThreadMarker};
use objc2_app_kit::{NSApplication, NSApplicationTerminateReply as Reply};
use std::sync::OnceLock;
use tauri::Manager;

static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

pub fn install(app: &tauri::AppHandle) -> Result<(), String> {
    let class = AnyClass::get(c"TaoAppDelegateParent")
        .ok_or("the application delegate is missing")?;
    APP.set(app.clone()).map_err(|_| "the quit question is already installed")?;
    type ShouldTerminate = extern "C-unwind" fn(&AnyObject, Sel, &AnyObject) -> Reply;
    // SAFETY: the runtime calls the method with exactly the signature the type
    // encoding states: an NSUInteger reply, the receiver, the selector and the
    // application. `class_addMethod` never replaces an existing method.
    let added = unsafe {
        let method = std::mem::transmute::<ShouldTerminate, Imp>(should_terminate);
        ffi::class_addMethod(
            std::ptr::from_ref(class).cast_mut(),
            sel!(applicationShouldTerminate:),
            method,
            c"Q@:@".as_ptr(),
        )
    };
    // The toolkit answers by itself now: its answer has to be looked at.
    if added == Bool::NO {
        return Err("the application delegate already answers a quit".into());
    }
    Ok(())
}

extern "C-unwind" fn should_terminate(_: &AnyObject, _: Sel, _: &AnyObject) -> Reply {
    let Some(app) = APP.get() else {
        return Reply::TerminateNow;
    };
    let Some(window) = app.get_webview_window("main") else {
        return Reply::TerminateNow;
    };
    let window = window.as_ref().window();
    let (locked, shown) = crate::close_conditions(&window);
    match app.state::<CloseState>().request_quit(locked, shown) {
        None => Reply::TerminateCancel,
        Some(Request::Allow) => Reply::TerminateNow,
        Some(request) => {
            // The question about unsaved work is asked in the window.
            crate::focus_main(app);
            if let Request::Begin(attempt) = request {
                crate::begin_close(&window, attempt);
            }
            Reply::TerminateLater
        }
    }
}

/// Passes a decided close on to a system that waits for it. False when nobody
/// waits, and the window has to be closed instead.
pub fn answer(app: &tauri::AppHandle) -> bool {
    let Some(quit) = app.state::<CloseState>().quit_answer() else {
        return false;
    };
    // Not from inside the toolkit's own event handling, which the exit re-enters.
    DispatchQueue::main().exec_async(move || {
        let main = MainThreadMarker::new().expect("the main queue runs on the main thread");
        NSApplication::sharedApplication(main).replyToApplicationShouldTerminate(quit);
    });
    true
}
