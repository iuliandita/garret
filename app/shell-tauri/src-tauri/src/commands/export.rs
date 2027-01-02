use crate::export::strip_xml_text;
use crate::{export_dir, locked, open_project, projects, store, DataHome, StoreState};
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use tauri::State;

#[derive(Debug, serde::Serialize)]
pub(crate) struct ExportResult {
    pub(crate) path: String,
    pub(crate) items: u64,
    pub(crate) words: u64,
    pub(crate) assets_written: bool,
    /// Underlined runs the Markdown could not carry. Markdown has no underline,
    /// so the mark is dropped -- and the drop is REPORTED, because a loss the
    /// writer is never told about is the class of silent loss this repo
    /// deliberately avoids. The page says it in the export notice.
    /// See `export::document_markdown_counted`.
    pub(crate) underlined: u64,
    pub(crate) xml_characters_removed: u64,
    /// The titles of the pages whose stored text could not be read. The file
    /// has their headings and nothing under them.
    pub(crate) unreadable: Vec<String>,
    /// The covers this book names, as `covers::SIDE_FRONT` and `SIDE_BACK`,
    /// whose picture is gone or cannot be read, so the file is without them.
    pub(crate) missing_covers: Vec<&'static str>,
    /// WHICH FILE THIS IS, as `export::Format::id` spells it -- `"markdown"`
    /// today, and the reason this field exists before there is a second answer.
    /// The page words its own notice from it (`export-formats.ts`), so the
    /// value is a stable machine word and never a display name.
    ///
    /// Taken from the RENDER rather than from the caller's intention: a build
    /// that asked for one format and wrote another must report what it wrote.
    pub(crate) format: String,
    /// How many pages the written file holds, for a format that has pages.
    ///
    /// READ BACK OUT OF THE FILE, never taken from the renderer's intention --
    /// `pdf::pdf_page_count` over the bytes that landed. It is `None` for
    /// Markdown and for an EPUB, and that is the honest answer rather than a
    /// zero: a reflowable format has no page and a text file has no page, and a
    /// `0` there would be a claim that they have none.
    pub(crate) pages: Option<u32>,
    /// What this export was checked for, and what each check does and does not
    /// prove.
    ///
    /// IT TRAVELS WITH THE RESULT rather than being asked for separately,
    /// because a report a writer has to go and fetch is a report about an export
    /// that already happened. A BLOCKER never reaches here at all: it stops the
    /// render, so there is no file and no result.
    pub(crate) preflight: crate::identity::Preflight,
}

/// The catalog key for the heading the generated table of contents is written
/// under.
///
/// A KEY AND NO LONGER A CONSTANT. It was `CONTENTS_TITLE = "Contents"`,
/// and was left a parameter on `export::Book` precisely so a later change
/// could source it -- `export.rs` is pure and holds no writer-facing words of
/// its own, which `no_writer_facing_literal_in_the_renderers` now enforces.
/// The word comes from `strings`, which comes from the locale in
/// `settings.json`, which is the same file the theme comes from and the only
/// source a `garret export` run with no window can read.
pub(crate) const CONTENTS_KEY: &str = "book.contents";

/// Export the project at `path` into `dest`.
///
/// A free function over a path rather than the open `Store`, for the reason
/// `word_count_at` is one: the open store lives behind the mutex `doc_flush`
/// needs, and a full read of the manuscript through it would put the save path
/// behind a file write for as long as the export takes. It is also the only
/// shape a unit test can call -- a `#[tauri::command]` cannot be.
///
/// `open_readonly`, never `open`: `open` creates schema v1 on a blank file and
/// migrates, so using it to merely read WRITES. WAL gives this reader a
/// consistent snapshot, which makes the file "as saved at the moment it began".
pub(crate) fn export_to(
    path: &Path,
    name: &str,
    dest: &Path,
    vault: &crate::identity::Vault,
    strings: crate::strings::Strings,
) -> std::result::Result<ExportResult, String> {
    export_into(
        path,
        name,
        dest,
        Dest::New,
        crate::export::Format::Markdown,
        vault,
        strings,
    )
}

/// The same, as `format`. The two exist because `export_open_project` injects
/// its exporter as a three-argument function and every caller of THAT is
/// Markdown's automatic path; a fourth argument on the injection point would be
/// carried by every test that only ever passes one value.
#[cfg(test)]
pub(crate) fn export_as(
    path: &Path,
    name: &str,
    dest: &Path,
    format: crate::export::Format,
    vault: &crate::identity::Vault,
    strings: crate::strings::Strings,
) -> std::result::Result<ExportResult, String> {
    export_into(path, name, dest, Dest::New, format, vault, strings)
}

/// Whether the destination may already exist.
///
/// The two callers differ in who chose the name, and that is the whole
/// distinction. `project_export` picks its own free filename, so a collision
/// there is a race or a caller bug and never an intention — it must refuse.
/// `project_export_as` writes to a path the WRITER typed into an OS dialog that
/// already asked them about replacing it, and refusing that would be the
/// application overruling an answer the writer had just given.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Dest {
    New,
    Replace,
}

fn check_destination_mode(written: &crate::export::Manuscript, mode: Dest) -> Result<(), String> {
    if mode == Dest::Replace && !written.assets.is_empty() {
        return Err("Markdown packages cannot use Export as or replace files. Use Export manuscript in a folder without an existing assets folder".into());
    }
    Ok(())
}

/// A proof is laid out by the platform's web engine, and only two platforms have
/// that step. Everywhere else the answer comes before a file name is asked for.
pub(crate) fn check_renderer(format: crate::export::Format, os: &str) -> Result<(), String> {
    if format == crate::export::Format::Pdf && !matches!(os, "linux" | "windows") {
        return Err("PDF proofs are not available on this system yet. Export EPUB or Word instead.".into());
    }
    Ok(())
}

pub(crate) fn check_save_as(
    path: &Path, name: &str, format: crate::export::Format, vault: &crate::identity::Vault,
    strings: crate::strings::Strings, story_id: Option<&str>,
) -> Result<(), String> {
    check_renderer(format, std::env::consts::OS)?;
    if format == crate::export::Format::Markdown {
        let (written, _, _, _, _, _) = render_scope_with(path, name, format, vault, strings, None, story_id)?;
        check_destination_mode(&written, Dest::Replace)?;
    }
    Ok(())
}

/// The whole export on disk, under a temporary name. Beside the destination,
/// because a rename only works within one file system, and under a name of its
/// own, so one left by a crash is never in the way.
fn stage(dest: &Path, bytes: &[u8]) -> Result<tempfile::NamedTempFile, String> {
    let failed = |error: std::io::Error| format!("{}: {error}", dest.display());
    let mut builder = tempfile::Builder::new();
    builder.prefix(".").suffix(".tmp-export");
    // The umask decides, as for any file a writer saves.
    #[cfg(unix)]
    builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o666));
    let mut file = builder.tempfile_in(crate::backup_bundle::folder_of(dest).unwrap_or(Path::new("."))).map_err(failed)?;
    file.write_all(bytes).and_then(|()| file.as_file().sync_all()).map_err(failed)?;
    Ok(file)
}

pub(crate) fn export_into(
    path: &Path,
    name: &str,
    dest: &Path,
    mode: Dest,
    format: crate::export::Format,
    vault: &crate::identity::Vault,
    strings: crate::strings::Strings,
) -> std::result::Result<ExportResult, String> {
    // The three formats whose render IS the file. A PDF's is not: see
    // `export_into_with`.
    export_into_with(path, name, dest, mode, format, vault, strings, Ok)
}

/// The same, with the step that turns a render into the bytes that land.
///
/// THE INJECTION EXISTS BECAUSE ONE FORMAT NEEDS A DISPLAY AND THE OTHER THREE
/// DO NOT. `pdf::proof_document` answers with HTML; the PDF is what a web engine
/// makes of it, which needs a platform webview, its event loop and somewhere to
/// render -- none of which a `cargo test` has, and none of which belongs inside
/// a function whose subject is crash-safe file writing.
///
/// EVERYTHING BELOW THE CONVERSION IS UNCHANGED AND THAT IS THE POINT. The
/// `create_new` refusal, the sibling temp file, the rename and the reclaim are
/// the crash safety, not decoration, and a format that wrote its own file would
/// have quietly left all four behind. A test can pass a converter of its own and
/// prove that safety applies to the new format without a display anywhere.
pub(crate) fn export_into_with(
    path: &Path,
    name: &str,
    dest: &Path,
    mode: Dest,
    format: crate::export::Format,
    vault: &crate::identity::Vault,
    strings: crate::strings::Strings,
    convert: impl FnOnce(Vec<u8>) -> std::result::Result<Vec<u8>, String>,
) -> std::result::Result<ExportResult, String> {
    export_scope_into_with(path, name, dest, mode, format, vault, strings, None, convert)
}

pub(crate) fn export_scope_into_with(
    path: &Path, name: &str, dest: &Path, mode: Dest, format: crate::export::Format,
    vault: &crate::identity::Vault, strings: crate::strings::Strings, story_id: Option<&str>,
    convert: impl FnOnce(Vec<u8>) -> std::result::Result<Vec<u8>, String>,
) -> std::result::Result<ExportResult, String> {
    let (written, items, words, preflight, xml_characters_removed, gaps) = render_scope_with(path, name, format, vault, strings, None, story_id)?;
    check_destination_mode(&written, mode)?;
    let bytes = convert(written.bytes)?;
    let pages = match format {
        crate::export::Format::Pdf => Some(
            crate::pdf::pdf_page_count(&bytes)
                .ok_or_else(|| "the proof produced no pages".to_string())?,
        ),
        _ => None,
    };

    let assets_written = !written.assets.is_empty();
    if assets_written {
        crate::markdown_package::publish(dest, &bytes, &written.assets)?;
    } else {
        match mode {
            Dest::New => create_file(dest, &bytes)?,
            // Write beside the destination and rename over it. NOT `truncate(true)`
            // on `dest` itself: that destroys the writer's existing file at the
            // instant it opens, so an ENOSPC halfway through leaves them with
            // neither their old manuscript nor a complete new one.
            Dest::Replace => replace_file(dest, &bytes)?,
        }
    }

    Ok(ExportResult {
        path: dest.to_string_lossy().into_owned(),
        items,
        words,
        underlined: written.underlined_runs,
        xml_characters_removed,
        unreadable: gaps.unreadable,
        missing_covers: gaps.covers,
        assets_written,
        format: written.format.id().to_string(),
        pages,
        preflight,
    })
}

/// Write `bytes` beside `dest` and rename over it: the `Dest::Replace` arm,
/// on its own so the statistics export (whose bytes the page composed) lands
/// with the same crash safety as a manuscript and not a second, weaker write.
pub(crate) fn replace_file(dest: &Path, bytes: &[u8]) -> std::result::Result<(), String> {
    refuse_book_file(dest)?;
    stage(dest, bytes)?.persist(dest).map_err(|e| format!("{}: {}", dest.display(), e.error))?;
    Ok(())
}

/// The writer may name any file to replace, except a manuscript: what an export
/// put there would be all that is left of the book.
pub(crate) fn refuse_book_file(dest: &Path) -> std::result::Result<(), String> {
    use std::io::Read;
    const SQLITE: &[u8] = b"SQLite format 3\0";
    let log = dest.extension().and_then(|extension| extension.to_str())
        .is_some_and(|extension| matches!(extension.to_ascii_lowercase().as_str(), "db-wal" | "db-shm" | "db-journal"));
    let refused = || Err(format!("{}: this is a book's own file and cannot be replaced by an export; choose another name", dest.display()));
    // Known by its name, and not opened: closing a file again gives up the
    // locks this process holds on it, and it may be the book that is open.
    let named = dest.extension().is_some_and(|extension| extension.eq_ignore_ascii_case("db"));
    if log || named && crate::projects::occupied(dest) || crate::private_fs::refuse_held(dest).is_err() {
        return refused();
    }
    let mut head = Vec::new();
    match fs::File::open(dest) {
        Ok(file) => { file.take(SQLITE.len() as u64).read_to_end(&mut head).map_err(|e| format!("{}: {e}", dest.display()))?; }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        // Something is there and nobody can say what.
        Err(e) => return Err(format!("{}: {e}", dest.display())),
    }
    if head == SQLITE {
        return refused();
    }
    Ok(())
}

/// Write a file that must not exist yet. The name appears once the file is
/// whole, and never over another file, whoever made that one and when.
fn create_file(dest: &Path, bytes: &[u8]) -> std::result::Result<(), String> {
    match stage(dest, bytes)?.persist_noclobber(dest) {
        Ok(_) => Ok(()),
        Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => Err(format!("{}: {}", dest.display(), e.error)),
        // Some file systems cannot rename that carefully. `create_new` still
        // refuses an existing file there.
        Err(_) => {
            let file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(dest)
                .map_err(|e| format!("{}: {e}", dest.display()))?;
            write_manuscript(file, dest, bytes)
        }
    }
}

/// The book at `path`, rendered as `format`, plus the two figures that describe
/// the BOOK rather than the file.
///
/// ONE RENDER FOR EVERY CALLER, and that is the design record's constraint met
/// by construction. `export_into` writes what comes back from here and
/// `preview_of` reads what comes back from here BACK OUT of the archive; there
/// is no second path a preview could be right on while the file is wrong.
///
/// `open_readonly`, never `open`, for `export_into`'s recorded reason: `open`
/// creates schema v1 on a blank file and migrates, so using it to merely read
/// WRITES. It is also what makes the preview safe to run while the writer is
/// typing.
fn render_project(
    path: &Path,
    name: &str,
    format: crate::export::Format,
    vault: &crate::identity::Vault,
    strings: crate::strings::Strings,
) -> std::result::Result<Rendered, String> {
    render_project_with(path, name, format, vault, strings, None)
}

/// What one render answers with: the bytes, the two figures that describe the
/// BOOK rather than the file, and what the export was checked for.
type Rendered = (crate::export::Manuscript, u64, u64, crate::identity::Preflight, u64, Gaps);

/// What the book holds and the written file does not.
struct Gaps {
    unreadable: Vec<String>,
    covers: Vec<&'static str>,
}

/// The same, with the bound a PREVIEW puts on how much markup comes back. Every
/// other format ignores it, which is why it is a parameter here and not a field
/// on `Format`: it is a property of the CALL and not of the file.
fn render_project_with(
    path: &Path,
    name: &str,
    format: crate::export::Format,
    vault: &crate::identity::Vault,
    strings: crate::strings::Strings,
    markup_limit: Option<u32>,
) -> std::result::Result<Rendered, String> {
    render_scope_with(path, name, format, vault, strings, markup_limit, None)
}

#[cfg(test)]
thread_local! {
    static PUBLICATION_FIXTURE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

fn render_scope_with(
    path: &Path, name: &str, format: crate::export::Format, vault: &crate::identity::Vault,
    strings: crate::strings::Strings, markup_limit: Option<u32>, story_id: Option<&str>,
) -> std::result::Result<Rendered, String> {
    let store = store::Store::open_readonly(path).map_err(|e| e.to_string())?;
    let story = story_id.map(|id| crate::collection::story(&store, id)).transpose()?;
    let name = story.as_ref().map(|story| story.title.as_str()).unwrap_or(name);
    let book_id = store.book_id().map_err(|e| e.to_string())?;
    let mut walked = walk_scope(&store, story_id)?;
    let mut pin = crate::identity::pin_of_project(&store)?;
    let mut export_pin = pin.clone();
    if let Some(story) = &story {
        let author = story.author.as_deref().or_else(|| pin.as_ref().map(|pin| pin.public.name.as_str())).filter(|value| !value.trim().is_empty());
        walked.publication.author = author.map(str::to_string);
        if story.author.is_some() {
            export_pin = author.map(|name| crate::identity::Pin {
                public: crate::identity::Public { name: name.to_string(), ..Default::default() },
                ..Default::default()
            });
        }
    }
    let mut contents_title = strings.t(CONTENTS_KEY);
    let mut name = name.to_string();
    let named = !name.trim().is_empty();
    let mut xml_characters_removed = clean_xml_inputs(format, &mut name, &mut contents_title, &mut walked, &mut export_pin);
    if named && name.trim().is_empty() {
        return Err("the title has no characters this file format can hold; rename it before exporting".into());
    }
    let Walked { front, chapters, back, bodies, openings, single_scene, publication, unreadable } = walked;
    if matches!(format, crate::export::Format::Epub | crate::export::Format::Docx) {
        if let Some(pin) = pin.as_mut() {
            clean_xml_pin(pin);
        }
    }
    let name = name.as_str();
    // ONE list for every question that is about the file as a whole -- the word
    // count below and the reported item count. A dedication is prose in the
    // exported file, so it is prose in the figure that describes it.
    let items: Vec<&(String, String, i64)> = front
        .iter()
        .chain(chapters.iter())
        .chain(back.iter())
        .collect();

    // Counted over the WALKED items only, not over every `doc` row, so the
    // figure describes the file that was written. `manuscript` emits prose for
    // `bodies.get(id)` of walked items and nothing else, so a `doc` row whose
    // item is not in the walk contributes no prose -- and must contribute no
    // words. Counting the whole map instead would make `project_word_count` and
    // this agree by sharing one omission, and `export_word_count_agrees` would
    // PASS with prose silently missing from the manuscript. Diverging is the
    // point: the graded gate is a tripwire, not a pair of matching blind spots.
    let mut index = store::WordIndex::default();
    for (item_id, _, _) in &items {
        if let Some(body) = bodies.get(item_id) {
            index.record(item_id, body);
        }
    }

    let book = crate::export::Book {
        publication: (story.is_some() || publication.contents.is_some()).then_some(&publication),
        single_scene,
        name,
        contents_title: &contents_title,
        front: &front,
        chapters: &chapters,
        back: &back,
    };
    // THE PREFLIGHT, AND THIS IS THE ONE PLACE IT GOES.
    //
    // Every entry -- Export manuscript, Export as, the EPUB preview and the PDF
    // preview -- builds one `Book` here and then matches on `Format`, so a check
    // between the two sees the project name, the whole walk and every body, for
    // all four formats, once, and for previews as well as saves. Placed in the
    // four format arms instead it would be four checks with four drift paths,
    // and it would violate the one-table rule the field map rests on.
    //
    // PURE AND INJECTABLE: `identity::check` takes what is already in memory,
    // opens nothing and writes nothing, so it is unit-testable without a command
    // and without a display. It is also why the override log is NOT in this
    // slice: this function opens the store READ-ONLY and cannot record one.
    let planning = if crate::identity::has_needles(vault, pin.as_ref()) {
        let mut texts = planning_texts(&store)?;
        if let Some(story) = story_id {
            // A note on another story is not about this file.
            texts.retain(|text| text.item_id.as_deref().is_none_or(|id| id == story || items.iter().any(|(item, _, _)| item == id)));
        }
        texts.extend(story_author_texts(&publication));
        texts.extend(metadata_texts(format, export_pin.as_ref()));
        texts
    } else { Vec::new() };
    let has_new = items.iter().filter_map(|(id, _, _)| bodies.get(id)).any(|body| crate::figure_salvage::has_new_nodes(body));
    #[cfg(test)]
    let fixture = PUBLICATION_FIXTURE.get();
    #[cfg(not(test))]
    let fixture = false;
    if has_new && !fixture && store.user_version().map_err(|e| e.to_string())? < store::document_format::READ_SCHEMA_VERSION {
        return Err("This document format cannot be exported by this build".into());
    }

    let (plan, covers) = publication_media(&store, path, format, &book, &bodies, story.is_none())?;
    let mut preflight = checked(format, name, vault, pin.as_ref(), &items, &bodies, &planning);
    crate::identity::publication_assets_checked(&mut preflight, plan.as_ref().is_some_and(|p| !p.assets.is_empty()) || covers.any());
    publication_disclosures(&mut preflight, &publication, format, export_pin.as_ref(), story.is_some(), single_scene);
    preflight.reason_history = crate::warning_history::read(&store)?;
    // A CROSS-IDENTITY LEAK BLOCKS AND CANNOT BE DISMISSED. Section 8 says so in
    // those words, and the rule that stops a blocker being a trap is that a
    // check may only raise one if it can name the location of what it objects
    // to -- which a literal match has by definition. Everything else is a
    // warning and rides back on the result.
    if preflight.blockers > 0 {
        return Err(crate::identity::blocked_message(&preflight.findings));
    }

    let written = match format {
        crate::export::Format::Markdown => {
            crate::export::manuscript_planned(&book, &bodies, plan.as_ref())
        },
        // A PROOF COPY, and what the render answers with is HTML: the
        // book laid out for a page, with the script that cuts it into leaves.
        // Turning that into PDF bytes is `printer.rs`'s job and the caller's
        // injected step.
        crate::export::Format::Pdf => {
            let design = crate::design::design_of(&store)?;
            let style = crate::design::chapter_style_of(&store)?;
            let cover = |side: &str, copy: Option<(crate::pictures::Format, Vec<u8>)>| -> std::result::Result<Option<crate::pdf::Cover>, String> {
                copy.map(|(format, bytes)| Ok(crate::pdf::Cover {
                    bytes,
                    media_type: format.mime(),
                    fit: crate::covers::fit_of(&store, side)?,
                })).transpose()
            };
            let html = crate::pdf::proof_document_planned(&crate::pdf::Proof {
                language: strings.tag(),
                book: &book,
                bodies: &bodies,
                design: &design,
                style,
                openings,
                // BOTH COVERS. 043 recorded that an EPUB has one slot and the
                // back cover has nowhere to go; a bound book has a back and this
                // is where it goes.
                front_cover: cover(crate::covers::SIDE_FRONT, covers.front)?,
                back_cover: cover(crate::covers::SIDE_BACK, covers.back)?,
                markup_limit,
                pin: export_pin.as_ref(),
            }, plan.as_ref(), &strings.t("book.notes"))?;
            crate::export::Manuscript {
                assets: Default::default(),
                bytes: html.into_bytes(),
                format: crate::export::Format::Pdf,
                // A PROOF COPY CARRIES THE UNDERLINE, exactly as the EPUB does
                // and for its reason: this is a measurement and not a default.
                underlined_runs: 0,
            }
        }
        crate::export::Format::Epub => {
            let design = crate::design::design_of(&store)?;
            let style = crate::design::chapter_style_of(&store)?;
            let mut notes_title = strings.t("book.notes");
            if plan.as_ref().is_some_and(|plan| !plan.notes.is_empty()) {
                xml_characters_removed += strip_xml_text(&mut notes_title);
            }
            crate::epub::manuscript(&crate::epub::Epub {
                plan: plan.as_ref(),
                notes_title: &notes_title,
                book: &book,
                language: strings.tag(),
                bodies: &bodies,
                book_id: book_id.as_deref(),
                story_id,
                font: &design.font,
                style,
                openings,
                cover: covers.front.map(|(format, bytes)| crate::epub::Cover {
                    bytes, media_type: format.mime(), extension: format.extension(),
                }),
                modified: &crate::epub::iso8601_utc(now_seconds()),
                pin: export_pin.as_ref(),
            })?
        }
        // NEEDS NO DESIGN, NO COVER, NO DISPLAY -- unlike PDF, it works
        // on Windows, and the CLI export works headless. An editor's own
        // Word document is Letter/A4 by their own default and this only has
        // to be valid, so `docx::render` asks this function for nothing but
        // the book, the bodies and the language.
        crate::export::Format::Docx => {
            crate::docx::render_planned(&book, &bodies, strings.tag(), plan.as_ref())?
        },
    };
    Ok((written, items.len() as u64, index.count().words, preflight, xml_characters_removed, Gaps { unreadable, covers: covers.missing }))
}

fn clean_xml_inputs(
    format: crate::export::Format, name: &mut String, contents_title: &mut String,
    walked: &mut Walked, pin: &mut Option<crate::identity::Pin>,
) -> u64 {
    if !matches!(format, crate::export::Format::Epub | crate::export::Format::Docx) { return 0; }
    let mut removed = strip_xml_text(name) + strip_xml_text(contents_title);
    for (id, title, _) in walked.front.iter_mut().chain(walked.chapters.iter_mut()).chain(walked.back.iter_mut()) {
        removed += strip_xml_text(title);
        if let Some(body) = walked.bodies.get_mut(id) { removed += strip_xml_prose(body); }
    }
    let has_author = walked.publication.author.is_some();
    for author in walked.publication.author.iter_mut().chain(walked.publication.bylines.values_mut()) {
        removed += strip_xml_text(author);
        *author = author.trim().to_string();
    }
    walked.publication.author = walked.publication.author.take().filter(|author| !author.is_empty());
    walked.publication.bylines.retain(|_, author| !author.is_empty());
    if let Some(pin) = pin.as_mut() {
        let [name, sort_name, imprint, rights] = clean_xml_pin(pin);
        if format == crate::export::Format::Epub {
            if !has_author { removed += name; }
            removed += sort_name + imprint + rights;
        }
    }
    removed
}

fn clean_xml_pin(pin: &mut crate::identity::Pin) -> [u64; 4] {
    let counts = [&mut pin.public.name, &mut pin.public.sort_name, &mut pin.publishing.imprint, &mut pin.publishing.rights].map(strip_xml_text);
    if counts[0] > 0 { pin.public.name = pin.public.name.trim().to_string(); }
    counts
}

fn strip_xml_prose(body: &mut String) -> u64 {
    fn clean(node: &mut serde_json::Value) -> u64 {
        let mut removed = 0;
        if node["type"] == "text" {
            if let Some(serde_json::Value::String(text)) = node.get_mut("text") {
                removed += strip_xml_text(text);
            }
        }
        let fields: &[&str] = match node["type"].as_str() {
            Some("endnote") => &["body"],
            Some("figure") => &["caption", "alt"],
            _ => &[],
        };
        for field in fields {
            if let Some(serde_json::Value::String(text)) = node.get_mut("attrs").and_then(|attrs| attrs.get_mut(*field)) {
                removed += strip_xml_text(text);
            }
        }
        if let Some(children) = node.get_mut("content").and_then(|v| v.as_array_mut()) {
            removed += children.iter_mut().map(clean).sum::<u64>();
            if removed > 0 {
                children.retain(|child| !(child["type"] == "text" && child["text"] == ""));
            }
        }
        removed
    }
    let Ok(mut value) = serde_json::from_str(body) else { return 0; };
    let removed = clean(&mut value);
    if removed > 0 { *body = value.to_string(); }
    removed
}

/// Seconds since the Unix epoch, or the epoch itself if this machine's clock is
/// set before it.
///
/// THE ONLY NON-DETERMINISTIC FACT IN AN EPUB, and it is one field of the
/// package document (`dcterms:modified`). Every zip entry carries a fixed
/// timestamp instead, so two exports of an unchanged book differ in exactly
/// those twenty bytes and a diff of two archives is still readable.
/// The book's three runs and every stored body: one statement of what an export
/// is about, so the render and the preflight-only path cannot walk differently.
///
/// Deleted items are not the manuscript, and neither is the bible. Filtering the
/// WALK rather than the bodies is what makes this one edit instead of two: the
/// word count is fed from the walked items, so an excluded scene leaves the
/// prose and the reported figure together, and `export_word_count_agrees` stays
/// a tripwire rather than a pair of matching blind spots.
struct Walked {
    single_scene: bool,
    publication: crate::export::Publication,
    front: Vec<(String, String, i64)>,
    chapters: Vec<(String, String, i64)>,
    back: Vec<(String, String, i64)>,
    bodies: std::collections::HashMap<String, String>,
    openings: crate::export::ChapterOpenings,
    unreadable: Vec<String>,
}

/// Clean copies of the covers this format prints.
#[derive(Default)]
struct CoverCopies {
    front: Option<(crate::pictures::Format, Vec<u8>)>,
    back: Option<(crate::pictures::Format, Vec<u8>)>,
    missing: Vec<&'static str>,
}

impl CoverCopies {
    fn any(&self) -> bool { self.front.is_some() || self.back.is_some() }
}

fn publication_media(
    store: &store::Store, path: &Path, format: crate::export::Format,
    book: &crate::export::Book, bodies: &std::collections::HashMap<String, String>, include_cover: bool,
) -> Result<(Option<crate::publication_plan::Plan>, CoverCopies), String> {
    let has_new = book.front.iter().chain(book.chapters).chain(book.back)
        .filter_map(|(id, _, _)| bodies.get(id)).any(|body| crate::figure_salvage::has_new_nodes(body));
    let plan = if has_new {
        let mut scopes = publication_scopes(store)?;
        // A heading the book does not print is no name for its notes either.
        for scope in &mut scopes.rows {
            if book.chapters.iter().any(|(id, title, _)| Some(id) == scope.owner.as_ref() && title.trim().is_empty()) {
                scope.label.clear();
            }
        }
        if matches!(format, crate::export::Format::Epub | crate::export::Format::Docx) {
            for scope in &mut scopes.rows { strip_xml_text(&mut scope.label); }
        }
        // The proof uses the same sanitized copies: not every platform's PDF
        // renderer re-encodes the images it is handed.
        Some(crate::publication_plan::Plan::from_store(book, bodies, scopes, store, path)?)
    } else { None };
    // A missing or damaged cover still leaves the book exportable, without
    // changing its stored selection: the file goes without it and the result
    // says so. An EPUB has no place for a back cover.
    let mut covers = CoverCopies::default();
    let mut copy = |side: &'static str| -> Result<_, String> {
        let Some(stored) = crate::covers::cover_of(store, side)? else { return Ok(None) };
        let clean = crate::pictures::original(&crate::pictures::dir_for(path), &stored)
            // A PDF shows what it can of a partly damaged picture. An e-book hands
            // the file to the reader, which may show nothing and say nothing.
            .filter(|(_, bytes)| !matches!(format, crate::export::Format::Epub) || crate::pictures::inspect_original(bytes).is_ok())
            .and_then(|(format, bytes)| Some((format, crate::publication_plan::image_metadata::sanitize(&bytes).ok()?)));
        if clean.is_none() { covers.missing.push(side); }
        Ok(clean)
    };
    let (front, back) = match format {
        crate::export::Format::Epub if include_cover => (copy(crate::covers::SIDE_FRONT)?, None),
        crate::export::Format::Pdf if include_cover => (copy(crate::covers::SIDE_FRONT)?, copy(crate::covers::SIDE_BACK)?),
        _ => (None, None),
    };
    (covers.front, covers.back) = (front, back);
    Ok((plan, covers))
}

fn publication_scopes(store: &store::Store) -> Result<crate::publication_plan::Scopes, String> {
    let walk = store::book_walk(store.items().map_err(|e| e.to_string())?);
    let collection = store.project_preset().map_err(|e| e.to_string())? == "collection";
    let numbering = store.get_meta("notes.numbering").map_err(|e| e.to_string())?;
    Ok(crate::publication_plan::Scopes::of(&walk,
        crate::publication_plan::Numbering::parse(numbering.as_deref(), collection)?, collection))
}

fn walk_of(store: &store::Store) -> std::result::Result<Walked, String> {
    walk_scope(store, None)
}

fn walk_scope(store: &store::Store, story_id: Option<&str>) -> std::result::Result<Walked, String> {
    let mut walk = store::book_walk(store.items().map_err(|e| e.to_string())?);
    let collection = store.project_preset().map_err(|e| e.to_string())? == "collection";
    let mut publication = crate::export::Publication::default();
    if let Some(id) = story_id {
        crate::collection::story(store, id)?;
        let start = walk.chapters.iter().position(|item| item.id == id).ok_or("the story is no longer available")?;
        let depth = walk.chapters[start].depth;
        let end = walk.chapters.iter().enumerate().skip(start + 1).find(|(_, item)| item.depth <= depth).map(|(index, _)| index).unwrap_or(walk.chapters.len());
        walk.chapters = walk.chapters.drain(start + 1..end).map(|mut item| { item.depth -= depth + 1; item }).collect();
        walk.front.clear();
        walk.back.clear();
    } else if collection {
        let ids = crate::collection::story_ids(&walk.chapters);
        publication.bylines = crate::collection::authors(store, &ids)?;
        publication.contents = Some(ids);
    }
    let single_scene = walk.chapters.last().is_some_and(|item| item.item_type == "scene")
        && walk.chapters.windows(2).all(|pair| pair[1].parent_id.as_deref() == Some(pair[0].id.as_str()))
        && walk.chapters.iter().take(walk.chapters.len().saturating_sub(1))
            .all(|item| item.item_type == "part" || item.item_type == "chapter");
    let bodies = store.documents().map_err(|e| e.to_string())?;
    let unreadable = walk.front.iter().chain(&walk.chapters).chain(&walk.back)
        .filter(|item| store::carries_document(&item.item_type)
            && !bodies.get(&item.id).is_some_and(|body| store::reads_as_document(body)))
        .map(|item| item.title.clone()).collect();
    let mut openings = crate::export::ChapterOpenings::default();
    for item in &walk.chapters {
        if item.item_type == "chapter" || (story_id.is_none() && item.depth == 0 && item.item_type != "part") {
            openings.styled.insert(item.id.clone());
        }
        if item.item_type == "chapter" || item.item_type == "part" {
            openings.page.insert(item.id.clone());
        }
    }
    let tuples = |rows: Vec<store::Item>, single_scene: bool| -> Vec<(String, String, i64)> {
        rows.into_iter().map(|item| {
            // Suppress only this item's own default, including defaults from an earlier locale.
            let title = if single_scene && (crate::strings::is_numbered_heading(&item.title, &item.item_type) || (collection && item.item_type == "chapter" && crate::strings::is_numbered_heading(&item.title, "story"))) {
                String::new()
            } else { item.title };
            (item.id, title, item.depth)
        }).collect()
    };
    let chapters = tuples(walk.chapters, single_scene);
    if single_scene {
        publication.bylines.retain(|id, _| chapters.iter().any(|(item, title, _)| item == id && !title.trim().is_empty()));
    }
    Ok(Walked {
        publication,
        single_scene,
        // Only the body reads without a title; a page beside it keeps its own.
        front: tuples(walk.front, false),
        chapters,
        back: tuples(walk.back, false),
        bodies,
        openings,
        unreadable,
    })
}

/// What this export would be checked for, without rendering it.
///
/// THE SAME INPUTS AND THE SAME `identity::check` the render uses, gathered by
/// the same `walk_of`. It exists because a BLOCKER stops a render, so the only
/// way a writer could ever read the report of a blocked export is a path that
/// does not render -- and a panel that asked for one by attempting an export
/// would have to succeed to say why it would fail.
pub(crate) fn preflight_of(
    path: &Path,
    name: &str,
    format: crate::export::Format,
    vault: &crate::identity::Vault,
) -> std::result::Result<crate::identity::Preflight, String> {
    let store = store::Store::open_readonly(path).map_err(|e| e.to_string())?;
    preflight_of_store(&store, path, name, format, vault)
}

pub(crate) fn preflight_of_store(
    store: &store::Store,
    path: &Path,
    name: &str,
    format: crate::export::Format,
    vault: &crate::identity::Vault,
) -> std::result::Result<crate::identity::Preflight, String> {
    let mut walked = walk_of(store)?;
    let mut pin = crate::identity::pin_of_project(store)?;
    let mut name = name.to_string();
    clean_xml_inputs(format, &mut name, &mut String::new(), &mut walked, &mut pin);
    let Walked { front, chapters, back, bodies, openings: _, single_scene, publication, unreadable: _ } = walked;
    let items: Vec<&(String, String, i64)> = front.iter().chain(chapters.iter()).chain(back.iter()).collect();
    let planning = if crate::identity::has_needles(vault, pin.as_ref()) {
        let mut texts = planning_texts(&store)?;
        texts.extend(story_author_texts(&publication));
        texts.extend(metadata_texts(format, pin.as_ref()));
        texts
    } else { Vec::new() };
    let book = crate::export::Book {
        publication: publication.contents.is_some().then_some(&publication),
        single_scene, name: &name, contents_title: "", front: &front, chapters: &chapters, back: &back,
    };
    let (plan, covers) = publication_media(store, path, format, &book, &bodies, true)?;
    let mut report = checked(format, &name, vault, pin.as_ref(), &items, &bodies, &planning);
    crate::identity::publication_assets_checked(&mut report, plan.as_ref().is_some_and(|p| !p.assets.is_empty()) || covers.any());
    publication_disclosures(&mut report, &publication, format, pin.as_ref(), false, single_scene);
    report.reason_history = crate::warning_history::read(store)?;
    Ok(report)
}

fn publication_disclosures(report: &mut crate::identity::Preflight, publication: &crate::export::Publication, format: crate::export::Format, pin: Option<&crate::identity::Pin>, scoped: bool, single_scene: bool) {
    if scoped || format == crate::export::Format::Epub {
        report.fields = crate::identity::disclosed(format, pin).into_iter().map(|(at, value)| crate::identity::DisclosedField { field: crate::identity::fields_for(format).iter().find(|row| row.at == at).map(|row| row.field.id()).unwrap_or(at), at, value: value.to_string() }).collect();
    }
    if scoped {
        if let Some(author) = &publication.author {
            if format != crate::export::Format::Pdf {
                report.fields.push(crate::identity::DisclosedField { field: "name", at: "title-page", value: author.clone() });
            }
        }
    }
    let mut bylines: Vec<_> = publication.bylines.iter().collect();
    bylines.sort_by_key(|(id, _)| *id);
    for (_, author) in bylines {
        for at in if single_scene { &["story-heading"][..] } else { &["story-heading", "story-contents"][..] } {
            report.fields.push(crate::identity::DisclosedField { field: "name", at, value: author.clone() });
        }
    }
}

/// A story's own author line is typed by hand and printed, so it is compared
/// like the titles are.
fn story_author_texts(publication: &crate::export::Publication) -> Vec<crate::identity::PlanningText> {
    let mut bylines: Vec<_> = publication.bylines.iter().map(|(id, author)| (Some(id.clone()), author)).collect();
    bylines.sort();
    publication.author.iter().map(|author| (None, author)).chain(bylines)
        .map(|(item_id, author)| crate::identity::PlanningText { surface: "story_author", item_id, text: author.clone() })
        .collect()
}

/// The rights and imprint lines this format writes into the file. The byline and
/// its sort form are left out: they are the name the book is pinned to.
fn metadata_texts(format: crate::export::Format, pin: Option<&crate::identity::Pin>) -> Vec<crate::identity::PlanningText> {
    use crate::identity::PinField;
    crate::identity::fields_for(format)
        .iter()
        .filter(|row| !matches!(row.field, PinField::Name | PinField::SortName))
        .filter_map(|row| crate::identity::emitted(format, pin, row.at))
        .map(|text| crate::identity::PlanningText { surface: "export_metadata", item_id: None, text: text.to_string() })
        .collect()
}

fn planning_texts(store: &store::Store) -> std::result::Result<Vec<crate::identity::PlanningText>, String> {
    let mut out = Vec::new();
    for pass in store.revision_passes().map_err(|e| e.to_string())? {
        out.push(crate::identity::PlanningText {
            surface: "revision_pass_name", item_id: None, text: pass.name,
        });
        if let Some(purpose) = pass.purpose {
            out.push(crate::identity::PlanningText {
                surface: "revision_pass_purpose", item_id: None, text: purpose,
            });
        }
    }
    for task in store.revision_tasks().map_err(|e| e.to_string())? {
        out.push(crate::identity::PlanningText {
            surface: "revision_task_body", item_id: task.item_id, text: task.body,
        });
    }
    Ok(out)
}

/// The preflight over inputs already in memory.
///
/// ONE FUNCTION FOR BOTH CALLERS -- the render and the report -- so a project
/// cannot be checked one way when it is exported and another way when it is
/// asked about. Everything it decides lives in `identity::check`; this only
/// projects the walk into the shape that function takes.
fn checked(
    format: crate::export::Format,
    name: &str,
    vault: &crate::identity::Vault,
    pin: Option<&crate::identity::Pin>,
    items: &[&(String, String, i64)],
    bodies: &std::collections::HashMap<String, String>,
    planning: &[crate::identity::PlanningText],
) -> crate::identity::Preflight {
    let titles: Vec<(&str, &str)> = items
        .iter()
        .map(|(id, title, _)| (id.as_str(), title.as_str()))
        .collect();
    // THE PROSE IS PROJECTED ONLY WHEN THERE IS SOMETHING TO COMPARE IT
    // AGAINST. With an empty vault -- which is every installation today -- the
    // cross-identity check has no needles, reports `not_applicable`, and this
    // walk does not happen at all, so the export path costs exactly what it cost
    // before. `check` decides the answer either way; this only avoids building
    // an input nothing will read.
    let prose: Vec<(&str, String)> = if crate::identity::has_needles(vault, pin) {
        titles
            .iter()
            .filter_map(|(id, _)| {
                bodies
                    .get(*id)
                    .and_then(|body| {
                        crate::store::document_fields::fields(body)
                            .map(|fields| fields.into_iter().map(|field| field.text).collect::<Vec<_>>().join("\n"))
                            .or_else(|| crate::store::document_text(body))
                    })
                    .map(|text| (*id, text))
            })
            .collect()
    } else {
        Vec::new()
    };
    crate::identity::check(&crate::identity::Subject {
        format,
        project_name: name,
        titles: &titles,
        bodies: &prose,
        planning,
        pin,
        vault,
    })
}

fn now_seconds() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// One document of the preview, as it sits in the archive.
#[derive(Debug, serde::Serialize)]
pub(crate) struct PreviewDocument {
    /// Its path INSIDE the container. Not a path on this machine: nothing here
    /// names a file the page could ask for.
    pub(crate) name: String,
    pub(crate) xhtml: String,
}

/// What the rail paints: the book's own bytes, read back out of the archive
/// this application would have written.
#[derive(Debug, serde::Serialize)]
pub(crate) struct EpubPreview {
    pub(crate) documents: Vec<PreviewDocument>,
    pub(crate) css: String,
    /// The front cover as a data URI, or None. Cut from the bytes IN THE
    /// ARCHIVE and not from the file on disk, for this whole surface's reason:
    /// what is shown is what was packed.
    pub(crate) cover_data_uri: Option<String>,
    /// The figure images the documents name, as their path inside the OEBPS
    /// folder (`assets/<sha256>.png`), which is what a document's `src` is once
    /// its leading `../` is dropped. NAMES ONLY: the page's CSP allows `data:`
    /// and nothing that resolves a path inside the archive, so it fetches each
    /// image once through `epub_preview_image`. The names are content hashes, so
    /// a refresh that repeats them costs the page nothing.
    pub(crate) figure_keys: Vec<String>,
    /// The figures the rail states, so a writer can see the preview is of their
    /// whole book and not of part of it.
    pub(crate) items: u64,
    pub(crate) words: u64,
}

/// Render the book at `path` as an EPUB and read the archive back.
///
/// THE UNZIP IS THE POINT. Handing the page the strings the renderer happened
/// to build would be a preview that agrees with itself; reading them out of the
/// packed bytes is a preview that agrees with the FILE, and it exercises the
/// container writer, the CRCs and the reading order on every open.
pub(crate) fn preview_of(
    path: &Path,
    name: &str,
    vault: &crate::identity::Vault,
    strings: crate::strings::Strings,
) -> std::result::Result<EpubPreview, String> {
    let (written, items, words, _, _, _) =
        render_project(path, name, crate::export::Format::Epub, vault, strings)?;
    let entries = crate::epub::read_zip(&written.bytes)?;
    let documents = crate::epub::reading_order(&entries)
        .into_iter()
        .map(|(name, xhtml)| PreviewDocument { name, xhtml })
        .collect();
    let named = |wanted: String| {
        entries
            .iter()
            .find(|(n, _)| *n == wanted)
            .map(|(_, b)| b.clone())
    };
    let css = named(format!("{}/{}", crate::epub::OEBPS, crate::epub::CSS_HREF))
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default();
    let cover_data_uri = entries
        .iter()
        .find(|(n, _)| {
            n.starts_with(&format!("{}/cover.", crate::epub::OEBPS)) && !n.ends_with(".xhtml")
        })
        .map(|(n, bytes)| {
            let mime = if n.ends_with(".png") {
                crate::pictures::Format::Png.mime()
            } else {
                crate::pictures::Format::Jpeg.mime()
            };
            format!("data:{mime};base64,{}", crate::pictures::base64(bytes))
        });
    let oebps = format!("{}/", crate::epub::OEBPS);
    let figure_keys = entries
        .iter()
        .filter_map(|(n, _)| n.strip_prefix(&oebps))
        .filter(|href| href.starts_with("assets/"))
        .map(str::to_string)
        .collect();
    Ok(EpubPreview {
        documents,
        css,
        cover_data_uri,
        figure_keys,
        items,
        words,
    })
}

/// What the rail paints for a proof copy: leaves, and what the render learned
/// about the book while it laid them out.
#[derive(Debug, serde::Serialize)]
pub(crate) struct PdfPreview {
    /// Each leaf, as the markup the printer was handed. Bounded by
    /// `pdf::PREVIEW_LEAVES`; `leaves` is the whole book either way.
    pub(crate) pages: Vec<String>,
    /// The leaves' stylesheet WITHOUT the `@page` rule. Every rule that decides
    /// a line break is here; the one the preview cannot scope is not.
    pub(crate) css: String,
    pub(crate) leaves: u32,
    pub(crate) truncated: bool,
    /// The family 040 stored, and whether it resolved to a face on THIS
    /// machine. A proof copy set in a substitute with nothing saying so is a
    /// proof copy that lies about itself -- 040 recorded the gap and this is
    /// the measurement that closes it.
    pub(crate) font: String,
    pub(crate) font_resolved: bool,
    pub(crate) figures: Vec<crate::pdf::FigureCheck>,
    /// KDP's gutter minimum for a book of this many pages, and the inner margin
    /// the writer set, both in micrometres. `None` for a page count outside the
    /// range they print. 040 left this open because nothing knew the page
    /// count; a laid-out proof does.
    pub(crate) gutter_minimum_um: Option<i64>,
    pub(crate) inner_um: i64,
    pub(crate) items: u64,
    pub(crate) words: u64,
}

/// Write the manuscript through `file`, durably, and reclaim `dest` if it fails.
///
/// Two things the plain `write_all` did not do:
///
///  - `sync_all`. An export is the copy a writer made for safety; a file that is
///    only in the page cache is not that copy. The store already runs
///    `synchronous = FULL` for the same reason.
///  - The removal. A failed write (ENOSPC is the realistic one) otherwise leaves
///    a truncated manuscript at the picked path, `pick_export_path` advances past
///    it forever, and its name is indistinguishable in form from a good one. A
///    file that never fully existed must not survive as one.
///
/// Takes the open handle rather than opening it, so the failure path is
/// reachable from a test: the caller's `create_new` open is what makes a
/// write-failure destination impossible to construct through the path alone.
/// BYTES, not `&str`. An EPUB is a zip container and a PDF is
/// binary; a writer that could only take text would have to be rewritten by the
/// change that adds the first of them, and the `Dest::New` / `Dest::Replace`
/// crash safety above it -- the `create_new` refusal, the sibling temp file, the
/// rename, the reclaim -- would be rewritten with it. That safety is the reason
/// this function exists and it is unchanged: only the type of what it writes
/// moved.
pub(crate) fn write_manuscript(
    mut file: fs::File,
    dest: &Path,
    bytes: &[u8],
) -> std::result::Result<(), String> {
    match file.write_all(bytes).and_then(|()| file.sync_all()) {
        Ok(()) => Ok(()),
        Err(e) => {
            // Best effort: if the removal also fails there is nothing further to
            // try, and the write error is the one worth reporting.
            let _ = fs::remove_file(dest);
            Err(format!("{}: {e}", dest.display()))
        }
    }
}

/// The file name stem for a project's export. `slugify` returns None when the
/// name holds nothing that survives it, and `.md` alone is a hidden file with no
/// name rather than a manuscript the writer can find.
pub(crate) fn export_slug(name: &str) -> String {
    projects::slugify(name).unwrap_or_else(|| "manuscript".to_string())
}

/// Write the open project to a Markdown file and say where it went.
///
/// TAKES NO PATH, and must not gain one. `may_open`/`in_library` exist to stop a
/// page-supplied path naming a file outside the library; a destination argument
/// would be the same crossing outbound, as a write, from a webview. Declining
/// the argument is stronger than validating it.
///
/// `APP_EXPORT_DIR` overrides the destination directory, in the same spirit as
/// `APP_PROJECT`: an operator escape hatch, read in Rust only and never
/// interpolated into the page's init script, so it needs no `js_string`.
#[command_boundary::command]
pub(crate) fn project_export(
    state: State<'_, StoreState>,
    data_home: State<'_, DataHome>,
) -> std::result::Result<ExportResult, String> {
    export_open_project(&state, &data_home.0, export_to)
}

/// The vault, or a refusal that STOPS whatever asked for it.
///
/// THE ONE RULE THIS SLICE RESTS ON. A vault that will not parse must never read
/// as an empty one, because an empty vault makes the cross-identity check report
/// that it found nothing -- on the machine where there was something to find.
/// `read_settings` beside it does the opposite and is right to: losing a theme
/// costs a click.
pub(crate) fn vault_for(data_home: &Path) -> std::result::Result<crate::identity::Vault, String> {
    crate::identity::read_vault(data_home).map_err(|e| e.to_string())
}

/// The language the host writes in, for any caller that has a data home.
///
/// LENIENT, AND DELIBERATELY THE OPPOSITE OF `vault_for` DIRECTLY ABOVE IT. An
/// unreadable vault must stop the export, because an empty one makes the
/// cross-identity check report it found nothing on the machine where there was
/// something to find. An unreadable settings file costs the writer English --
/// `read_settings`' own recorded rule -- and refusing to export over it would
/// be worse than exporting in the wrong language.
///
/// READ AT EXPORT TIME rather than taken from the startup injection, so a
/// writer who changes the language and exports gets the language they chose,
/// and so a CLI run -- which has no startup injection at all -- reads the same
/// file the window would have.
pub(crate) fn strings_for(data_home: &Path) -> crate::strings::Strings {
    crate::projects::read_settings(data_home).locale.strings()
}

/// The whole of `project_export` except unwrapping Tauri's `State`, which is the
/// only part a `#[tauri::command]` signature makes untestable.
///
/// The lock discipline is HERE, and it is asserted rather than asserted-about:
/// the path and name come out under the guard, the guard drops with that block,
/// and the O(manuscript) work runs off-mutex. The previous slice found
/// `project_word_count` holding this same lock across a full scan -- a deadlock
/// proven by a test that hung for 10 s -- and a comment claiming an ordering is
/// not a test of it.
///
/// `export` is injected for exactly that reason. `the_export_runs_off_the_store_
/// mutex` passes a probe that calls `try_lock` at the moment the export would
/// begin, so moving the guard's scope to span this call turns the probe red on
/// the same thread, with no timing and no second thread.
pub(crate) fn export_open_project(
    state: &StoreState,
    data_home: &Path,
    export: impl FnOnce(
        &Path,
        &str,
        &Path,
        &crate::identity::Vault,
        crate::strings::Strings,
    ) -> std::result::Result<ExportResult, String>,
) -> std::result::Result<ExportResult, String> {
    let (path, name) = {
        let guard = locked(state);
        let project = open_project(&guard)?;
        crate::book_open::require_identity(&project.path, &project.book_id, project.store.file())?;
        (project.path.clone(), project.name.clone())
    };

    // BEFORE THE DIRECTORY IS EVEN MADE. An unreadable vault stops the export
    // here rather than letting it run against an empty one, which is the whole
    // point of the vault failing loud where `settings.json` fails soft.
    let vault = vault_for(data_home)?;

    let dir = export_dir(data_home);
    projects::create_export_dir(data_home, &dir).map_err(|e| format!("{}: {e}", dir.display()))?;

    export(
        &path,
        &name,
        &projects::pick_export_path(&dir, &export_slug(&name)),
        &vault,
        strings_for(data_home),
    )
}

/// The open book, rendered as an EPUB and read back out of the archive.
///
/// A FREE FUNCTION OVER A PATH BEHIND IT, exactly as `project_export` is, and
/// for that command's reason: the open store lives behind the mutex `doc_flush`
/// needs, and a full read of the manuscript through it would put the writer's
/// keystrokes behind the render for as long as it takes.
///
/// ON DEMAND AND NEVER ON A KEYSTROKE. The render is O(manuscript) -- the
/// graded run measures 240-300 ms at the `stress` fixture -- and this
/// application's keystroke path is measured and gated. A preview that repainted
/// as a writer typed would put a full walk of the book on the budget that
/// decides whether their typing feels instant. The rail refreshes when it is
/// opened and when it is asked to, and it drains the flush scheduler first, so
/// what it shows is the book AS SAVED -- which is what an export is.
#[command_boundary::command]
pub(crate) fn epub_preview(
    state: State<'_, StoreState>,
    data_home: State<'_, DataHome>,
) -> std::result::Result<EpubPreview, String> {
    let (path, name) = {
        let guard = locked(&state);
        let project = open_project(&guard)?;
        crate::book_open::require_identity(&project.path, &project.book_id, project.store.file())?;
        (project.path.clone(), project.name.clone())
    };
    preview_of(
        &path,
        &name,
        &vault_for(&data_home.0)?,
        strings_for(&data_home.0),
    )
}

/// One figure of the open book's EPUB preview, by the key `epub_preview` listed.
///
/// BY CONTENT HASH, so it needs no open-book generation: the key names bytes,
/// the lookup is in the registry of the book that is open NOW, and a key from
/// another book either is not registered here or names the same bytes. The
/// original is hash-verified and bounded by `MAX_PICTURE_BYTES`, and read
/// outside the store lock for `figure_details`' reason.
#[command_boundary::command]
pub(crate) fn epub_preview_image(
    state: State<'_, StoreState>,
    key: String,
) -> std::result::Result<String, String> {
    let (records, path) = {
        let guard = locked(&state);
        let project = open_project(&guard)?;
        (project.store.figure_assets().map_err(|error| error.to_string())?, project.path.clone())
    };
    let asset = crate::figures::archive_asset(&records, &path, &key)?;
    crate::figures::archive_image(&path, &asset)
}

/// The open book, laid out as a proof copy, with the leaves read back.
///
/// ONE RENDER, TWO CONSUMERS, exactly as `epub_preview` is: the document this
/// paginates is the document the save prints, and the leaves the rail paints
/// are the leaves that run produced. There is no second paginator for the
/// preview to be right on while the file is wrong.
///
/// ON DEMAND AND NEVER ON A KEYSTROKE, for `epub_preview`'s recorded reason and
/// more so: this one lays out every page of the book.
/// ASYNC, AND THAT IS NOT A STYLE CHOICE. A synchronous `#[tauri::command]`
/// runs on the thread that owns the GTK main loop; this one posts work TO that
/// thread and blocks until the answer comes back, which on the main thread is a
/// deadlock -- the render is queued behind the command waiting for it. The
/// symptom is the whole window freezing with the File menu still painted, which
/// is exactly what the first capture photographed. `epub_preview` beside it may
/// stay synchronous: it never leaves the thread it is on.
#[cfg(any(target_os = "linux", windows))]
#[command_boundary::command]
pub(crate) async fn pdf_preview(
    app: tauri::AppHandle,
    state: State<'_, StoreState>,
    data_home: State<'_, DataHome>,
) -> std::result::Result<PdfPreview, String> {
    let (path, name) = {
        let guard = locked(&state);
        let project = open_project(&guard)?;
        crate::book_open::require_identity(&project.path, &project.book_id, project.store.file())?;
        (project.path.clone(), project.name.clone())
    };
    let vault = vault_for(&data_home.0)?;
    let strings = strings_for(&data_home.0);
    proof_preview_of(&path, &name, &vault, strings, |html, page| {
        #[cfg(target_os = "linux")]
        {
            crate::printer::render_via(&app, html, None, page).map(|p| p.report)
        }
        #[cfg(windows)]
        {
            crate::printer_windows::render_via(&app, html, false, page).map(|p| p.report)
        }
    })
}

#[cfg(not(any(target_os = "linux", windows)))]
#[command_boundary::command]
pub(crate) async fn pdf_preview() -> std::result::Result<PdfPreview, String> {
    check_renderer(crate::export::Format::Pdf, std::env::consts::OS)?;
    Err("the proof has no renderer in this build".into())
}

/// The whole of `pdf_preview` except the part that needs a display.
///
/// The renderer is INJECTED for `export_open_project`'s recorded reason: a
/// `#[tauri::command]` cannot be called from a test, and neither can a web
/// process. What is left here -- which design the proof is laid out to, which
/// covers reach it, what the rail is told about the gutter -- is the part that
/// can be wrong without a display, so it is the part a test can reach.
pub(crate) fn proof_preview_of(
    path: &Path,
    name: &str,
    vault: &crate::identity::Vault,
    strings: crate::strings::Strings,
    render: impl FnOnce(&str, (i64, i64)) -> std::result::Result<crate::pdf::ProofReport, String>,
) -> std::result::Result<PdfPreview, String> {
    let (written, items, words, _, _, _) = render_project_with(
        path,
        name,
        crate::export::Format::Pdf,
        vault,
        strings,
        Some(crate::pdf::PREVIEW_LEAVES),
    )?;
    let design = {
        let store = store::Store::open_readonly(path).map_err(|e| e.to_string())?;
        crate::design::design_of(&store)?
    };
    let style = {
        let store = store::Store::open_readonly(path).map_err(|e| e.to_string())?;
        crate::design::chapter_style_of(&store)?
    };
    let html = String::from_utf8(written.bytes).map_err(|e| e.to_string())?;
    let report = render(&html, (design.page.width_um, design.page.height_um))?;
    Ok(PdfPreview {
        pages: report.pages,
        css: crate::pdf::stylesheet(&design, &style),
        leaves: report.leaves,
        truncated: report.truncated,
        font: design.font.clone(),
        font_resolved: report.font_resolved,
        figures: report.figures,
        gutter_minimum_um: crate::pdf::gutter_minimum_um(report.leaves),
        inner_um: design.margins.inner_um,
        items,
        words,
    })
}

#[cfg(test)]
mod tests {
    use super::{
        export_open_project, export_slug, strings_for, walk_of, write_manuscript, Dest,
        CONTENTS_KEY,
    };

    /// A vault with nothing in it, which is the state of every installation
    /// today and therefore the state most of this file's tests are about.
    ///
    /// THE SIX SHIMS BELOW EXIST SO THE VAULT IS AN EXPLICIT ARGUMENT WHERE IT
    /// MATTERS AND INVISIBLE WHERE IT DOES NOT. Every test in this module that
    /// is about crash-safe writing, the walk, the figures or the round trip is
    /// not about an identity, and threading an empty vault through forty call
    /// sites would bury the handful of tests that ARE about one. The shims
    /// shadow the real functions by name; the tests that care call `super::`
    /// explicitly, which is what makes them visible.
    fn no_vault() -> crate::identity::Vault {
        crate::identity::Vault::default()
    }

    /// A CATALOG THAT IS NOT ENGLISH, so that "the export used the catalog" is
    /// falsifiable at all. Every value differs from the English one and the tag
    /// differs from `en`: a build that ignored the catalog and a build that
    /// honoured it agree on nothing here, which is the whole requirement a
    /// fixture in this repo has repeatedly failed to meet.
    ///
    /// NOT A SHIPPED LANGUAGE, and `qq`/`QQ-CONTENTS` deliberately, now that
    /// `de` IS one: a tag or a value this fixture shared with the real German
    /// catalog would make a test reading either indistinguishable from a test
    /// of the shipped catalog, which is a different claim than this fixture
    /// exists to prove.
    static PSEUDO_ENTRIES: &[(&str, &str)] = &[("book.contents", "QQ-CONTENTS")];
    static PSEUDO: crate::strings::Locale = crate::strings::Locale::new("qq", PSEUDO_ENTRIES);

    fn pseudo() -> crate::strings::Strings {
        crate::strings::Strings::new(&PSEUDO)
    }

    #[test]
    fn the_language_a_headless_run_writes_in_comes_from_the_settings_file() {
        // THE SEAM THE WHOLE ARCHITECTURE RESTS ON, and the case that decides
        // it: `garret export`, `validate` and `salvage` run with no
        // window and no page to ask, so the language has to come off disk.
        //
        // `fr` NAMES A LANGUAGE THIS BUILD DOES NOT SHIP, `en` and `de` being
        // the two it does, so "fr selects French" is not a claim this build
        // can make or falsify. What IS asserted is that the file is read, that
        // an unshipped tag costs English rather than an empty catalog, and
        // that the catalog which comes back actually holds the key the export
        // asks it for -- which is what a resolver returning an empty
        // `Strings` would fail.
        let dir = tempdir().unwrap();
        let settings = crate::projects::settings_path(dir.path());
        std::fs::create_dir_all(settings.parent().unwrap()).unwrap();

        // No file at all: the state of every fresh installation.
        assert_eq!(strings_for(dir.path()).tag(), "en");
        assert_eq!(strings_for(dir.path()).t(CONTENTS_KEY), "Contents");

        std::fs::write(&settings, r#"{"locale":"fr"}"#).unwrap();
        assert_eq!(strings_for(dir.path()).tag(), "en");
        assert_eq!(strings_for(dir.path()).t(CONTENTS_KEY), "Contents");

        // And an unreadable settings file costs the language and never the
        // export -- `read_settings`' own rule, restated here because this is
        // the path an export takes.
        std::fs::write(&settings, b"{ this is not json").unwrap();
        assert_eq!(strings_for(dir.path()).tag(), "en");
    }

    #[test]
    fn a_real_second_catalog_makes_this_seam_falsifiable_without_the_pseudo_locale() {
        // THE FOUR EQUIVALENT MUTANTS from the single-catalog record: with one
        // shipped language every input to `strings_for` resolved to the same
        // catalog, so a resolver that read `settings.json` and one that
        // ignored it agreed on everything. `de` is now a REAL shipped catalog
        // rather than the `PSEUDO` fixture above, so this reads it through the
        // actual production seam: `strings_for` -> `LocaleTag` ->
        // `strings::locale_for`.
        let dir = tempdir().unwrap();
        let settings = crate::projects::settings_path(dir.path());
        std::fs::create_dir_all(settings.parent().unwrap()).unwrap();

        std::fs::write(&settings, r#"{"locale":"de"}"#).unwrap();
        assert_eq!(strings_for(dir.path()).tag(), "de");
        assert_eq!(strings_for(dir.path()).t(CONTENTS_KEY), "Inhalt");
    }

    #[test]
    fn the_generated_contents_heading_comes_from_the_catalog() {
        // 041 LEFT THIS A PARAMETER FOR THIS SLICE. The heading was
        // `CONTENTS_TITLE`, a host constant, and it was written into every
        // Markdown export and every EPUB in English whatever the writer's
        // language. Both halves are asserted: the catalog's word is there AND
        // the English one is not, because a renderer that emitted both would
        // satisfy the first alone.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        let store = seeded_project(&db);
        store.item_create(None, "scene", "Second scene").unwrap();
        drop(store);
        let dest = dir.path().join("out.md");
        super::export_to(&db, "My Novel", &dest, &no_vault(), pseudo()).unwrap();
        let text = std::fs::read_to_string(&dest).unwrap();
        assert!(text.contains("QQ-CONTENTS"), "{text}");
        assert!(!text.contains("Contents"), "{text}");
    }

    #[test]
    fn the_epub_carries_the_language_of_the_catalog_it_was_rendered_from() {
        // 043's `LANGUAGE = "en"` was a constant on `<package xml:lang>`,
        // `dc:language` and every XHTML document. All three are asserted, and
        // the English tag is asserted ABSENT: three attributes written from one
        // value can only be proved to share it by moving that value.
        //
        // The archive stores its entries UNCOMPRESSED (043: an OCF container
        // permits STORED entries and that is what this writes), so the bytes
        // can be read without a zip reader.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        let store = seeded_project(&db);
        store.item_create(None, "scene", "Second scene").unwrap();
        drop(store);
        let dest = dir.path().join("out.epub");
        super::export_into(
            &db,
            "N",
            &dest,
            Dest::New,
            crate::export::Format::Epub,
            &no_vault(),
            pseudo(),
        )
        .unwrap();
        let bytes = std::fs::read(&dest).unwrap();
        let text = String::from_utf8_lossy(&bytes).into_owned();
        assert!(text.contains("<dc:language>qq</dc:language>"), "{text}");
        assert!(text.contains("xml:lang=\"qq\""), "{text}");
        assert!(text.contains("lang=\"qq\">"), "{text}");
        assert!(!text.contains("\"en\""), "{text}");
        assert!(text.contains("QQ-CONTENTS"), "{text}");
    }

    #[test]
    fn the_proof_document_carries_the_language_of_the_catalog_too() {
        // The third surface 043's constant reached, through 044. Read off the
        // HTML the printer is handed, which is where the attribute is written.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        drop(seeded_project(&db));
        let mut html = None;
        super::export_into_with(
            &db,
            "N",
            &dir.path().join("a.pdf"),
            Dest::New,
            crate::export::Format::Pdf,
            &no_vault(),
            pseudo(),
            |bytes| {
                html = Some(String::from_utf8(bytes).unwrap());
                Ok(fake_pdf(1))
            },
        )
        .unwrap();
        let html = html.unwrap();
        assert!(html.contains("<html lang=\"qq\">"), "{html}");
        assert!(!html.contains("<html lang=\"en\">"), "{html}");
    }

    #[test]
    fn a_catalog_missing_the_heading_key_says_so_in_the_file() {
        // The fallback, through the REAL export path rather than through the
        // lookup's own unit test: a key that is not there renders visibly,
        // because a silently empty heading in an exported book is a defect
        // nobody can see and `⟦book.contents⟧` is a bug report.
        static EMPTY: &[(&str, &str)] = &[];
        static NOTHING: crate::strings::Locale = crate::strings::Locale::new("zz", EMPTY);
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        let store = seeded_project(&db);
        store.item_create(None, "scene", "Second scene").unwrap();
        drop(store);
        let dest = dir.path().join("out.md");
        super::export_to(
            &db,
            "My Novel",
            &dest,
            &no_vault(),
            crate::strings::Strings::new(&NOTHING),
        )
        .unwrap();
        let text = std::fs::read_to_string(&dest).unwrap();
        assert!(text.contains("⟦book.contents⟧"), "{text}");
    }

    fn export_to(
        path: &Path,
        name: &str,
        dest: &Path,
    ) -> std::result::Result<super::ExportResult, String> {
        super::export_to(
            path,
            name,
            dest,
            &no_vault(),
            crate::strings::Strings::english(),
        )
    }

    fn export_as(
        path: &Path,
        name: &str,
        dest: &Path,
        format: crate::export::Format,
    ) -> std::result::Result<super::ExportResult, String> {
        super::export_as(
            path,
            name,
            dest,
            format,
            &no_vault(),
            crate::strings::Strings::english(),
        )
    }

    fn export_into(
        path: &Path,
        name: &str,
        dest: &Path,
        mode: Dest,
        format: crate::export::Format,
    ) -> std::result::Result<super::ExportResult, String> {
        super::export_into(
            path,
            name,
            dest,
            mode,
            format,
            &no_vault(),
            crate::strings::Strings::english(),
        )
    }

    fn export_into_with(
        path: &Path,
        name: &str,
        dest: &Path,
        mode: Dest,
        format: crate::export::Format,
        convert: impl FnOnce(Vec<u8>) -> std::result::Result<Vec<u8>, String>,
    ) -> std::result::Result<super::ExportResult, String> {
        super::export_into_with(
            path,
            name,
            dest,
            mode,
            format,
            &no_vault(),
            crate::strings::Strings::english(),
            convert,
        )
    }

    fn preview_of(path: &Path, name: &str) -> std::result::Result<super::EpubPreview, String> {
        super::preview_of(path, name, &no_vault(), crate::strings::Strings::english())
    }

    fn proof_preview_of(
        path: &Path,
        name: &str,
        render: impl FnOnce(&str, (i64, i64)) -> std::result::Result<crate::pdf::ProofReport, String>,
    ) -> std::result::Result<super::PdfPreview, String> {
        super::proof_preview_of(
            path,
            name,
            &no_vault(),
            crate::strings::Strings::english(),
            render,
        )
    }

    use crate::store::{FlushEntry, WordCount};
    use crate::test_support::{body, seeded_project};
    use crate::{locked, word_count_at, OpenProject, StoreState};
    use std::path::Path;
    use std::sync::mpsc;
    use std::sync::Mutex;
    use std::time::Duration;
    use tempfile::tempdir;

    #[test]
    fn an_export_reports_which_format_it_wrote() {
        // The discriminator the publishing track's design record asks for, and
        // the reason it is here before there is a second answer: the page words
        // its notice from this field, so a build that started writing something
        // else and went on reporting `markdown` would tell a writer the wrong
        // thing about their own file.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        drop(seeded_project(&db));
        let dest = dir.path().join("out.md");
        let r = export_to(&db, "My Novel", &dest).unwrap();
        assert_eq!(r.format, crate::export::Format::Markdown.id());
        assert!(!r.assets_written);
        assert!(!dest.parent().unwrap().join("assets").exists());
    }

    #[test]
    fn the_written_bytes_are_the_rendered_bytes() {
        // `write_manuscript` takes bytes and the render produces them;
        // nothing in between may reinterpret. Asserted against the renderer
        // rather than against a literal, so this stays true for a format whose
        // bytes are not text.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        drop(seeded_project(&db));
        let dest = dir.path().join("out.md");
        export_to(&db, "My Novel", &dest).unwrap();

        let store = crate::store::Store::open_readonly(&db).unwrap();
        let walk = crate::store::manuscript_items(store.items().unwrap());
        let items: Vec<(String, String, i64)> =
            walk.into_iter().map(|i| (i.id, i.title, i.depth)).collect();
        let bodies = store.documents().unwrap();
        let rendered = crate::export::manuscript(
            &crate::export::Book {
                publication: None,
                single_scene: true,
                name: "My Novel",
                contents_title: &crate::strings::Strings::english().t(CONTENTS_KEY),
                front: &[],
                chapters: &items,
                back: &[],
            },
            &bodies,
        );

        assert_eq!(std::fs::read(&dest).unwrap(), rendered.bytes);
    }

    #[test]
    fn export_to_writes_every_item_and_reports_the_counts() {
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        {
            let store = crate::store::Store::open(&db).unwrap();
            let s = store.item_create(None, "scene", "Opening").unwrap();
            store
                .flush(&[FlushEntry {
                    item_id: s.id.clone(),
                    body: body("two words"),
                    base_rev: s.doc_rev.unwrap(),
                    comments: None,
                }])
                .unwrap();
        }
        let dest = dir.path().join("out.md");
        let r = export_to(&db, "My Novel", &dest).unwrap();
        let text = std::fs::read_to_string(&dest).unwrap();
        assert!(text.starts_with("# My Novel\n"), "{text}");
        assert!(text.contains("## Opening"), "{text}");
        assert!(text.contains("two words"), "{text}");
        assert_eq!(r.items, 1);
        assert_eq!(r.words, 2);
        assert_eq!(r.path, dest.to_string_lossy());
    }

    #[test]
    fn xml_exports_strip_and_count_forbidden_scene_characters_without_changing_clean_bytes() {
        let dir = tempdir().unwrap();
        let db = dir.path().join("book.db");
        let store = crate::store::Store::open(&db).unwrap();
        let scene = store.item_create(None, "scene", "Opening").unwrap();
        let forbidden: String = (0..=8).chain([11, 12]).chain(14..=31).chain([0xfffe, 0xffff])
            .map(|c| char::from_u32(c).unwrap()).collect();
        assert_eq!(forbidden.chars().count(), 31);
        let clean = serde_json::json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"keep  \tline\n\r café 😀 & <text>","marks":[{"type":"em"}]}]}]}).to_string();
        let mut value: serde_json::Value = serde_json::from_str(&clean).unwrap();
        value["content"][0]["content"][0]["text"] = serde_json::json!(format!("keep{forbidden}\tline\n\r café 😀 & <text>"));
        let dirty = value.to_string();
        let conn = rusqlite::Connection::open(&db).unwrap();
        for format in [crate::export::Format::Epub, crate::export::Format::Docx] {
            let mut results = Vec::new();
            for (index, source) in [&clean, &dirty].into_iter().enumerate() {
                conn.execute("UPDATE doc SET body=?1 WHERE item_id=?2", rusqlite::params![source, scene.id]).unwrap();
                let dest = dir.path().join(format!("{index}.{}", format.id()));
                let result = super::export_as(&db, "Book", &dest, format, &crate::identity::Vault::default(), crate::strings::Strings::english()).unwrap();
                assert_eq!(result.xml_characters_removed, if index == 0 {0} else {31});
                assert_eq!(store.load_doc(&scene.id).unwrap().body, *source);
                let mut entries = crate::epub::read_zip(&std::fs::read(dest).unwrap()).unwrap();
                for (path, bytes) in &mut entries {
                    if path.ends_with(".xml") || path.ends_with(".xhtml") || path.ends_with(".opf") {
                        let mut text = String::from_utf8(bytes.clone()).unwrap();
                        assert!(!text.chars().any(|c| forbidden.contains(c)), "{path}");
                        if let Some(start) = text.find("<meta property=\"dcterms:modified\">") {
                            let start = start + "<meta property=\"dcterms:modified\">".len();
                            text.replace_range(start..start + 20, "2000-01-01T00:00:00Z");
                        }
                        *bytes = text.into_bytes();
                    }
                }
                assert!(entries.iter().any(|(_, bytes)| String::from_utf8_lossy(bytes).contains("café 😀 &amp; &lt;text&gt;")));
                results.push(entries);
            }
            assert_eq!(results[0], results[1], "{} clean output changed", format.id());
        }
    }

    #[test]
    fn a_title_no_xml_file_can_hold_is_refused() {
        let dir = tempdir().unwrap();
        let db = dir.path().join("book.db");
        crate::store::Store::open(&db).unwrap().item_create(None, "scene", "Opening").unwrap();
        let export = |name: &str, format: crate::export::Format| super::export_as(&db, name, &dir.path().join(format!("out.{}", format.id())),
            format, &crate::identity::Vault::default(), crate::strings::Strings::english());
        for format in [crate::export::Format::Epub, crate::export::Format::Docx] {
            assert!(export("\u{1}", format).unwrap_err().contains("rename it"));
            export("a\u{1}", format).unwrap();
        }
        export("\u{1}", crate::export::Format::Markdown).unwrap();
    }

    #[test]
    fn notes_do_not_name_a_chapter_the_book_does_not() {
        let dir = tempdir().unwrap();
        let db = dir.path().join("book.db");
        let store = crate::store::Store::open(&db).unwrap();
        let chapter = store.item_create(None, "chapter", "Chapter 1").unwrap();
        let scene = store.item_create(Some(&chapter.id), "scene", "Scene 1").unwrap();
        let body = serde_json::json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"words"},
            {"type":"endnote","attrs":{"id":"0199ed16-8c00-7000-8000-000000000001","fmt":"text","body":"A note"}}]}]}).to_string();
        let conn = rusqlite::Connection::open(&db).unwrap();
        conn.execute("UPDATE doc SET body=?1 WHERE item_id=?2", rusqlite::params![body, scene.id]).unwrap();
        conn.execute("INSERT OR REPLACE INTO meta(key, value) VALUES('notes.numbering', 'chapter')", []).unwrap();
        let notes = |to: &str| {
            let dest = dir.path().join(to);
            super::export_as(&db, "Book", &dest, crate::export::Format::Epub, &crate::identity::Vault::default(), crate::strings::Strings::english()).unwrap();
            let all: String = crate::epub::read_zip(&std::fs::read(dest).unwrap()).unwrap().iter()
                .map(|(_, bytes)| String::from_utf8_lossy(bytes).into_owned()).collect();
            assert!(all.contains("A note"));
            all.contains("Notes: ")
        };
        assert!(!notes("default.epub"));
        let chapter = store.items().unwrap().into_iter().find(|item| item.id == chapter.id).unwrap();
        store.item_rename(&chapter.id, "The Storm", chapter.rev).unwrap();
        assert!(notes("named.epub"));
    }

    #[test]
    fn xml_exports_replace_manual_breaks_with_spaces() {
        let dir = tempdir().unwrap();
        let db = dir.path().join("book.db");
        let store = crate::store::Store::open(&db).unwrap();
        let scene = store.item_create(None, "scene", "Opening").unwrap();
        let conn = rusqlite::Connection::open(&db).unwrap();
        for format in [crate::export::Format::Epub, crate::export::Format::Docx] {
            for (index, text) in ["a\u{b}b", "a\u{c}b"].into_iter().enumerate() {
                let body = serde_json::json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":text}]}]}).to_string();
                conn.execute("UPDATE doc SET body=?1 WHERE item_id=?2", rusqlite::params![body, scene.id]).unwrap();
                let dest = dir.path().join(format!("{index}.{}", format.id()));
                let result = super::export_as(&db, "Book", &dest, format, &crate::identity::Vault::default(), crate::strings::Strings::english()).unwrap();
                assert_eq!(result.xml_characters_removed, 1);
                assert_eq!(result.words, 2);
                assert_eq!(store.load_doc(&scene.id).unwrap().body, body);
                let entries = crate::epub::read_zip(&std::fs::read(dest).unwrap()).unwrap();
                assert!(entries.iter().any(|(_, bytes)| String::from_utf8_lossy(bytes).contains(">a b<")), "{}: {text:?}", format.id());
            }
        }
    }

    #[test]
    fn xml_exports_check_identity_after_prose_cleanup() {
        let dir = tempdir().unwrap();
        let db = dir.path().join("book.db");
        let store = crate::store::Store::open(&db).unwrap();
        let scene = store.item_create(None, "scene", "Opening").unwrap();
        let body = serde_json::json!({"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Br\u{0}am Kell"}]}]}).to_string();
        store.flush(&[FlushEntry {item_id: scene.id.clone(),body:body.clone(),base_rev:scene.doc_rev.unwrap(),comments:None}]).unwrap();
        let vault = vault_with(&[("i1", "Ada Vane"), ("i2", "Bram Kell")]);
        pin_project(&db, &vault.identities[0]);
        for format in [crate::export::Format::Epub, crate::export::Format::Docx] {
            let dest = dir.path().join(format.id());
            let error = super::export_as(&db, "Book", &dest, format, &vault, crate::strings::Strings::english()).unwrap_err();
            assert!(error.contains("Bram Kell"), "{error}");
            assert!(!dest.exists());
        }
        assert_eq!(store.load_doc(&scene.id).unwrap().body, body);
    }

    #[test]
    fn the_export_reports_how_many_underlined_runs_it_dropped() {
        // THE COUNTED, SURFACED LOSS. Markdown has no underline, so the mark is
        // dropped -- deliberately. What must never happen
        // is the drop being silent, so the figure rides back with the result and
        // the page says it in the export notice.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        {
            let store = crate::store::Store::open(&db).unwrap();
            let s = store.item_create(None, "scene", "Opening").unwrap();
            let underlined = serde_json::json!({"type":"doc","content":[
                {"type":"paragraph","content":[
                    {"type":"text","text":"plain "},
                    {"type":"text","text":"under","marks":[{"type":"underline"}]},
                ]}
            ]})
            .to_string();
            store
                .flush(&[FlushEntry {
                    item_id: s.id.clone(),
                    body: underlined,
                    base_rev: s.doc_rev.unwrap(),
                    comments: None,
                }])
                .unwrap();
        }
        let dest = dir.path().join("out.md");
        let r = export_to(&db, "N", &dest).unwrap();
        assert_eq!(r.underlined, 1);
        // The TEXT is not lost, only the emphasis: the count is a report and
        // never a refusal.
        let text = std::fs::read_to_string(&dest).unwrap();
        assert!(text.contains("plain under"), "{text}");
        // And no smuggled markup. Emitting `<u>` was the rejected option: the
        // escaper escapes `<`, the importer has no HTML path, and accepting a
        // mirror edit would strip every underline in the document.
        assert!(!text.contains("<u>"), "{text}");
    }

    #[test]
    fn a_manuscript_with_no_underline_reports_none() {
        // The control for the test above. A figure that was really "did this
        // export carry any marks" would tell a writer who never pressed the
        // control that they had lost something.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        {
            let store = crate::store::Store::open(&db).unwrap();
            let s = store.item_create(None, "scene", "Opening").unwrap();
            store
                .flush(&[FlushEntry {
                    item_id: s.id.clone(),
                    body: body("two words"),
                    base_rev: s.doc_rev.unwrap(),
                    comments: None,
                }])
                .unwrap();
        }
        let r = export_to(&db, "N", &dir.path().join("out.md")).unwrap();
        assert_eq!(r.underlined, 0);
    }

    #[test]
    fn the_exported_word_count_is_the_figure_the_project_bar_shows() {
        // The graded run uses one as an oracle for the other, so a divergence
        // here would make `export_word_count_agrees` a test of nothing. The
        // comparison is against the INDEPENDENT full scan, not against the
        // index this build happens to feed the export from.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        {
            let store = crate::store::Store::open(&db).unwrap();
            for (title, text) in [
                ("One", "four words go here"),
                ("Two", "and three more"),
                ("Three", ""),
            ] {
                let s = store.item_create(None, "scene", title).unwrap();
                store
                    .flush(&[FlushEntry {
                        item_id: s.id.clone(),
                        body: body(text),
                        base_rev: s.doc_rev.unwrap(),
                        comments: None,
                    }])
                    .unwrap();
            }
            // An unreadable body: the scan reports it as skipped rather than
            // counted, and the export must undercount identically.
            let bad = store.item_create(None, "scene", "Bad").unwrap();
            let conn = rusqlite::Connection::open(&db).unwrap();
            conn.execute(
                "UPDATE doc SET body = '{not json at all' WHERE item_id = ?1",
                [&bad.id],
            ).unwrap();
        }
        let scanned = word_count_at(&db).unwrap();
        assert_eq!(
            scanned,
            WordCount {
                words: 7,
                skipped: 1
            }
        );
        let r = export_to(&db, "N", &dir.path().join("out.md")).unwrap();
        assert_eq!(r.words, scanned.words);
        assert_eq!(r.unreadable, ["Bad"]);
    }

    #[test]
    fn the_exported_word_count_describes_the_file_that_was_written() {
        // A `doc` row whose item is not in the walk contributes no prose to the
        // manuscript, so it must contribute no words to the figure either.
        // Foreign keys make this unreachable through the app; the point of the
        // test is that the figure is derived from what was EMITTED, so the
        // graded oracle gate is a tripwire rather than a second copy of the same
        // blind spot. The row is inserted on a raw connection because the
        // store's own handle enforces the constraint that forbids it.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        {
            let store = crate::store::Store::open(&db).unwrap();
            let s = store.item_create(None, "scene", "Opening").unwrap();
            store
                .flush(&[FlushEntry {
                    item_id: s.id.clone(),
                    body: body("two words"),
                    base_rev: s.doc_rev.unwrap(),
                    comments: None,
                }])
                .unwrap();
        }
        let raw = rusqlite::Connection::open(&db).unwrap();
        raw.pragma_update(None, "foreign_keys", "OFF").unwrap();
        raw.execute(
            "INSERT INTO doc (item_id, body, rev, updated_at) VALUES ('ghost', ?1, 1, 0)",
            rusqlite::params![body("three ghostly words")],
        )
        .unwrap();

        let dest = dir.path().join("out.md");
        let r = export_to(&db, "N", &dest).unwrap();
        let text = std::fs::read_to_string(&dest).unwrap();
        assert!(!text.contains("ghostly"), "{text}");
        assert_eq!(r.words, 2);
        // And the divergence from the project bar's figure is the signal: the
        // full scan still counts the orphan, so the two disagree exactly when
        // prose is missing from the manuscript.
        assert_eq!(word_count_at(&db).unwrap().words, 5);
    }

    #[test]
    fn export_to_does_not_create_a_schema_on_a_blank_file() {
        // Store::open would migrate it. Reading must never write.
        let dir = tempdir().unwrap();
        let blank = dir.path().join("blank.db");
        std::fs::write(&blank, b"").unwrap();
        assert!(export_to(&blank, "N", &dir.path().join("o.md")).is_err());
        assert_eq!(std::fs::read(&blank).unwrap().len(), 0);
        assert!(!dir.path().join("blank.db-wal").exists());
        // And nothing half-written is left behind claiming to be a manuscript.
        assert!(!dir.path().join("o.md").exists());
    }

    #[test]
    fn export_to_refuses_to_overwrite_an_existing_destination() {
        // pick_export_path picks a free name, but the command must not depend on
        // that alone: a race or a caller bug must not destroy a manuscript.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        crate::store::Store::open(&db).unwrap();
        let dest = dir.path().join("taken.md");
        std::fs::write(&dest, "prior").unwrap();
        assert!(export_to(&db, "N", &dest).is_err());
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), "prior");
    }

    #[test]
    fn export_into_replace_overwrites_a_file_the_writer_named() {
        // The control for the test above, and the reason `Dest` exists. The
        // automatic export picks its own free name, so a collision is a bug; a
        // dialog destination was typed by the writer over a prompt that already
        // asked them, and refusing it would overrule the answer they just gave.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        crate::store::Store::open(&db).unwrap();
        let dest = dir.path().join("taken.md");
        std::fs::write(&dest, "prior").unwrap();

        export_into(
            &db,
            "The Harbour",
            &dest,
            Dest::Replace,
            crate::export::Format::Markdown,
        )
        .expect("the replace to land");
        let written = std::fs::read_to_string(&dest).unwrap();
        assert!(written.starts_with("# The Harbour"), "{written}");
        assert!(!written.contains("prior"), "{written}");
    }

    #[test]
    fn an_export_leaves_no_temp_file_behind() {
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        crate::store::Store::open(&db).unwrap();
        for (mode, lands) in [(Dest::New, true), (Dest::New, false), (Dest::Replace, true)] {
            let done = export_into(&db, "N", &dir.path().join("out.md"), mode, crate::export::Format::Markdown);
            assert_eq!(done.is_ok(), lands, "{done:?}");
        }
        let strays: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.file_name().to_string_lossy().into_owned()))
            .filter(|n| n.contains("tmp-export"))
            .collect();
        assert!(strays.is_empty(), "{strays:?}");
    }

    #[test]
    fn a_replace_that_cannot_be_written_leaves_the_original_manuscript_intact() {
        // The reason a replace writes a sibling and renames rather than opening
        // the destination with `truncate`. Truncating destroys the writer's file
        // at the instant it opens, so a failure halfway through would leave them
        // with neither their old manuscript nor a complete new one.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        crate::store::Store::open(&db).unwrap();
        let guarded = dir.path().join("guarded");
        std::fs::create_dir(&guarded).unwrap();
        let dest = guarded.join("book.md");
        std::fs::write(&dest, "the writer's manuscript").unwrap();

        // Read-only directory: the temp file cannot be created, so the failure
        // lands before anything has touched `dest`.
        let mut perms = std::fs::metadata(&guarded).unwrap().permissions();
        perms.set_readonly(true);
        std::fs::set_permissions(&guarded, perms).unwrap();

        let result = export_into(
            &db,
            "N",
            &dest,
            Dest::Replace,
            crate::export::Format::Markdown,
        );

        let mut perms = std::fs::metadata(&guarded).unwrap().permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(false);
        std::fs::set_permissions(&guarded, perms).unwrap();

        assert!(
            result.is_err(),
            "a replace into a read-only directory must fail"
        );
        assert_eq!(
            std::fs::read_to_string(&dest).unwrap(),
            "the writer's manuscript"
        );
    }

    #[test]
    fn an_export_never_replaces_a_book_or_its_logs() {
        let dir = tempdir().unwrap();
        let db = dir.path().join("book.db");
        crate::test_support::seeded_project(&db);
        let other = dir.path().join("other.epub");
        std::fs::copy(&db, &other).unwrap();
        let log = dir.path().join("book.db-wal");
        std::fs::write(&log, b"pending").unwrap();
        for dest in [&db, &other, &log] {
            let before = std::fs::read(dest).unwrap();
            let error = export_into(&db, "N", dest, Dest::Replace, crate::export::Format::Epub).err().unwrap();
            assert!(error.contains("book's own file"), "{error}");
            assert_eq!(std::fs::read(dest).unwrap(), before);
        }
        let old = dir.path().join("old.epub");
        std::fs::write(&old, b"short").unwrap();
        export_into(&db, "N", &old, Dest::Replace, crate::export::Format::Epub).unwrap();
    }

    #[test]
    fn an_export_is_whole_before_it_has_its_name() {
        // `rename` is atomic only within a filesystem. A temp in /tmp would be a
        // different one on this machine, which turns the rename into a copy that
        // can fail halfway.
        let dir = tempdir().unwrap();
        let dest = dir.path().join("book.md");
        let file = super::stage(&dest, b"whole").unwrap();
        assert_eq!((file.path().parent(), dest.exists()), (Some(dir.path()), false));
        assert_eq!(std::fs::read(file.path()).unwrap(), b"whole");
        // One left behind by a crash does not stop the next export.
        file.keep().unwrap();
        for mode in [Dest::New, Dest::Replace] {
            match mode {
                Dest::New => super::create_file(&dest, b"first").unwrap(),
                Dest::Replace => super::replace_file(&dest, b"second").unwrap(),
            }
        }
        assert_eq!(std::fs::read(&dest).unwrap(), b"second");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode();
            std::fs::write(dir.path().join("ordinary"), "").unwrap();
            assert_eq!(mode(&dest), mode(&dir.path().join("ordinary")));
        }
    }

    #[test]
    fn a_project_whose_items_have_no_bodies_exports_its_headings() {
        // Parts and chapters hold no document. A manuscript that is all
        // structure and no prose is a legal one, and it must not export as an
        // error or as an empty file.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        {
            let store = crate::store::Store::open(&db).unwrap();
            let part = store.item_create(None, "part", "Part One").unwrap();
            store
                .item_create(Some(&part.id), "chapter", "Chapter One")
                .unwrap();
        }
        let dest = dir.path().join("out.md");
        let r = export_to(&db, "N", &dest).unwrap();
        assert_eq!(r.items, 2);
        assert_eq!(r.words, 0);
        assert_eq!(
            std::fs::read_to_string(&dest).unwrap(),
            "# N\n\n## Contents\n\n- Part One\n  - Chapter One\n\n## Part One\n\n### Chapter One\n"
        );
    }

    #[test]
    fn export_to_reports_a_store_that_cannot_be_opened() {
        let dir = tempdir().unwrap();
        let missing = dir.path().join("nothing.db");
        let err = export_to(&missing, "N", &dir.path().join("o.md")).unwrap_err();
        assert!(!err.is_empty());
        // Read-only, so the failure must not have created the file it named.
        assert!(!missing.exists());
    }

    #[test]
    fn export_to_reads_the_file_on_its_own_connection() {
        // Named for what it establishes, and no more. It drives `export_to`,
        // which does not take the state and never touches the mutex, so it can
        // say nothing about the COMMAND's ordering -- that claim belongs to
        // `the_export_runs_off_the_store_mutex` below. What it does prove is the
        // property that makes the ordering possible at all: the export reaches
        // the file on a second connection, so it can run while the open store's
        // mutex is held by an in-flight doc_flush.
        let dir = tempdir().unwrap();
        let path = dir.path().join("counted.db");
        let store = seeded_project(&path);
        let words = store.word_index().unwrap();
        // Built from the walk, exactly as a real open builds it: a helper that
        // hardcoded an empty set would make every test here blind to the bin.
        let excluded = crate::store::excluded_from_book(&store.items().unwrap());
        let state = StoreState(Mutex::new(Some(OpenProject {
            book_id: crate::project_book_id(&store).unwrap(),
            registry_home: None,
            store,
            path: path.clone(),
            name: "counted".to_string(),
            generation: 1,
            words,
            excluded,
            analytics: None,
            tracking_on: false,
        })));

        // Held for the whole export, exactly as an in-flight doc_flush would.
        let held = locked(&state);

        let (tx, rx) = mpsc::channel();
        let exported = path.clone();
        let dest = dir.path().join("out.md");
        let worker = std::thread::spawn(move || {
            let _ = tx.send(export_to(&exported, "counted", &dest));
        });
        let answer = rx
            .recv_timeout(Duration::from_secs(10))
            .expect("the export did not finish while the store mutex was held");

        drop(held);
        worker.join().unwrap();
        // And it exported something real, not an error swallowed into a zero: a
        // failure to open the file would satisfy the timing claim alone.
        let result = answer.unwrap();
        assert_eq!(result.items, 1);
        assert_eq!(result.words, 4);
    }

    /// THE THIRD STATE, END TO END. Front matter is the opposite of the bible on
    /// every clause of the test below it: its prose is IN the file, its words are
    /// IN the reported figure, and its SECTION ROOT is in neither -- so
    /// `FRONT MATTER` never appears as a heading between two chapters.
    #[test]
    fn front_and_back_matter_are_exported_and_the_section_roots_are_not() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("matter.db");
        {
            let store = seeded_project(&path);
            for (root_type, root_title, title, prose) in [
                (
                    crate::store::FRONT_MATTER_TYPE,
                    "Front matter",
                    "Dedication",
                    "for three good people",
                ),
                (
                    crate::store::BACK_MATTER_TYPE,
                    "Back matter",
                    "Acknowledgements",
                    "thanks to two more",
                ),
            ] {
                let root = store.item_create(None, root_type, root_title).unwrap();
                let doc = store
                    .item_create(Some(&root.id), crate::store::MATTER_TYPE, title)
                    .unwrap();
                store
                    .flush(&[crate::store::FlushEntry {
                        item_id: doc.id.clone(),
                        body: crate::test_support::body(prose),
                        base_rev: doc.doc_rev.unwrap(),
                        comments: None,
                    }])
                    .unwrap();
            }
        }
        let dest = dir.path().join("out.md");
        let result = export_to(&path, "matter", &dest).unwrap();
        let written = std::fs::read_to_string(&dest).unwrap();
        assert!(
            written.contains("## Dedication\n\nfor three good people\n"),
            "{written}"
        );
        assert!(
            written.contains("## Acknowledgements\n\nthanks to two more\n"),
            "{written}"
        );
        assert!(
            !written.contains("Front matter"),
            "the section root is a marker: {written}"
        );
        assert!(
            !written.contains("Back matter"),
            "the section root is a marker: {written}"
        );
        // The dedication prints ABOVE the seeded scene and the acknowledgements
        // below it. Position, not merely presence.
        let at = |needle: &str| written.find(needle).expect(needle);
        assert!(at("## Dedication") < at("four words go here"));
        assert!(at("four words go here") < at("## Acknowledgements"));
        assert_eq!(
            result.items, 3,
            "the scene, the dedication, the acknowledgements"
        );
        // FOUR from the seeded scene and FOUR from each matter document: a
        // dedication's words are in the book, because they are in the file the
        // figure describes and the same walk feeds both.
        assert_eq!(result.words, 12);
    }

    /// Export is the free one: prose comes only from the WALKED items, so
    /// filtering the walk is the entire fix. What this pins is that it WAS
    /// filtered -- the reported word count is fed from the same walk, so a bible
    /// left in would put its words in the manuscript AND in the figure, and the
    /// `export_word_count_agrees` tripwire would stay green while doing it.
    #[test]
    fn the_bible_is_not_the_manuscript_and_is_never_exported() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("counted.db");
        {
            let store = seeded_project(&path);
            let bible = store
                .item_create(None, crate::store::BIBLE_TYPE, "Bible")
                .unwrap();
            let note = store
                .item_create(Some(&bible.id), crate::store::NOTE_TYPE, "Magic System")
                .unwrap();
            store
                .flush(&[crate::store::FlushEntry {
                    item_id: note.id.clone(),
                    body: crate::test_support::body("five whole words of worldbuilding"),
                    base_rev: note.doc_rev.unwrap(),
                    comments: None,
                }])
                .unwrap();
        }
        let dest = dir.path().join("out.md");
        let result = export_to(&path, "counted", &dest).unwrap();
        let written = std::fs::read_to_string(&dest).unwrap();
        assert!(!written.contains("Magic System"), "{written}");
        assert!(!written.contains("worldbuilding"), "{written}");
        assert!(!written.contains("Bible"), "{written}");
        assert_eq!(result.items, 1, "only the manuscript's one scene");
        assert_eq!(result.words, 4);
    }

    /// A TIMELINE UNDER THE BIBLE IS NEVER EXPORTED EITHER. One
    /// assertion, per the plan: it needs no new filter of its own, because it
    /// lives inside the same bible subtree `manuscript_items` already drops --
    /// this pins that the existing exclusion covers it rather than assuming so.
    #[test]
    fn a_timeline_under_the_bible_produces_no_export_output() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("counted.db");
        {
            let store = seeded_project(&path);
            let bible = store
                .item_create(None, crate::store::BIBLE_TYPE, "Bible")
                .unwrap();
            let timeline = store
                .item_create(Some(&bible.id), crate::store::TIMELINE_TYPE, "Timeline")
                .unwrap();
            store
                .flush(&[crate::store::FlushEntry {
                    item_id: timeline.id.clone(),
                    body: crate::store::EMPTY_TIMELINE_BODY.to_string(),
                    base_rev: timeline.doc_rev.unwrap(),
                    comments: None,
                }])
                .unwrap();
        }
        let dest = dir.path().join("out.md");
        let result = export_to(&path, "counted", &dest).unwrap();
        let written = std::fs::read_to_string(&dest).unwrap();
        assert!(!written.contains("Timeline"), "{written}");
        assert_eq!(result.items, 1, "only the manuscript's one scene");
        assert_eq!(result.words, 4);
    }

    /// A SYNOPSIS IS NOT IN THE EXPORT, and it is free for the reason the word
    /// count is: the exporter emits the walked items' `doc` bodies, and a
    /// synopsis is a row in a table it never names. The scene's own words are
    /// asserted too, so the test cannot be satisfied by an export that wrote
    /// nothing.
    ///
    /// This is a PRODUCT answer as much as a mechanical one. What a writer
    /// exports is the book; a summary of a chapter is the writer's scaffolding
    /// and would arrive in a publisher's manuscript as prose nobody wrote.
    #[test]
    fn a_synopsis_is_not_the_manuscript_and_is_never_exported() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("counted.db");
        {
            let store = seeded_project(&path);
            let scene = store.items().unwrap()[0].id.clone();
            store
                .synopsis_set(&scene, "she burns the letter before dawn")
                .unwrap();
        }
        let dest = dir.path().join("out.md");
        let result = export_to(&path, "counted", &dest).unwrap();
        let written = std::fs::read_to_string(&dest).unwrap();
        assert!(!written.contains("burns the letter"), "{written}");
        assert!(written.contains("four words go here"), "{written}");
        assert_eq!(result.items, 1);
        assert_eq!(result.words, 4, "the synopsis reached the reported total");
    }

    /// THE CAST IS NOT IN THE EXPORT, free for the reason the synopsis is: the
    /// exporter emits the walked items' `doc` bodies and a cast member is a row
    /// in two tables it never names. The scene's own words are asserted too, so
    /// the test cannot be satisfied by an export that wrote nothing.
    ///
    /// A PRODUCT ANSWER as much as a mechanical one. A character sheet is the
    /// writer's reference; it would arrive in a publisher's manuscript as
    /// paragraphs nobody wrote, under a heading nobody chose.
    #[test]
    fn the_cast_is_not_the_manuscript_and_is_never_exported() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("counted.db");
        {
            let store = seeded_project(&path);
            let made = store
                .cast_create(crate::store::cast::KIND_CHARACTER, "Ilse Vandermeer")
                .unwrap();
            store
                .cast_set(
                    &made.id,
                    crate::store::cast::KIND_CHARACTER,
                    "Ilse Vandermeer",
                    "Keeps the letter she was told to burn.",
                    &[crate::store::cast::CastField {
                        label: "accent".into(),
                        value: "flat northern".into(),
                    }],
                    &[],
                )
                .unwrap();
        }
        let dest = dir.path().join("out.md");
        let result = export_to(&path, "counted", &dest).unwrap();
        let written = std::fs::read_to_string(&dest).unwrap();
        assert!(!written.contains("Vandermeer"), "{written}");
        assert!(!written.contains("told to burn"), "{written}");
        assert!(!written.contains("flat northern"), "{written}");
        assert!(written.contains("four words go here"), "{written}");
        assert_eq!(result.items, 1);
        assert_eq!(result.words, 4, "the cast reached the reported total");
    }

    /// THE ROUND-TRIP WARNING DOES NOT APPLY TO THIS SLICE, and the judgement is
    /// asserted rather than left as a remark.
    ///
    /// `decisions/2026-08-27-where-pictures-live.md` warns that `escape`'s
    /// `INLINE_METACHARACTERS` omits `!` and that `import.rs` has no image
    /// syntax at all, so an `![alt](path)` emitted into Markdown would import as
    /// literal text and re-export escaped -- breaking the graded
    /// export -> import -> export stability claim. That is true, and NOTHING IN
    /// SLICE 038 CAN REACH IT: the exporter emits the walked items' `doc`
    /// bodies, a cast member is not an item and has no `doc` row, and the mirror
    /// is out for the cast on 036's front-matter argument. There is no `.md`
    /// anywhere a cast photograph could ride on.
    ///
    /// 042 (covers) was the case this named as the one that WOULD make the
    /// warning live, and it does not -- see the test below. What is left is an
    /// inline `image`
    /// NODE in the editor's schema -- which is also the case the recorded
    /// `store::document_text` / `export::document_markdown` forward guard fires
    /// on. This test is what would go red the day either arrives with the
    /// escape unfixed.
    #[test]
    fn a_cast_photograph_never_reaches_the_manuscript_so_the_escape_is_untouched() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("counted.db");
        let picture = "0198c0de-0000-7000-8000-000000000000.jpg";
        {
            let store = seeded_project(&path);
            let made = store
                .cast_create(crate::store::cast::KIND_CHARACTER, "Ilse Vandermeer")
                .unwrap();
            store.cast_set_picture(&made.id, Some(picture)).unwrap();
        }
        let dest = dir.path().join("out.md");

        let result = export_to(&path, "counted", &dest).unwrap();

        let written = std::fs::read_to_string(&dest).unwrap();
        assert!(!written.contains(picture), "{written}");
        assert!(!written.contains(".jpg"), "{written}");
        // THE CHARACTER ITSELF, because `escape` not covering it is the whole of
        // the recorded hazard: an export carrying no `!` cannot be broken by
        // one that is not escaped.
        assert!(!written.contains('!'), "{written}");
        // The control: the export DID run and DID carry the prose, so none of
        // the three assertions above is satisfied by an empty file.
        assert!(written.contains("four words go here"), "{written}");
        assert_eq!(result.words, 4);
    }

    /// THE JUDGEMENT 038 DEFERRED TO 042, MADE: A COVER IS NOT IN THE MARKDOWN,
    /// so the escape stays untouched for a stated reason rather than by
    /// accident.
    ///
    /// Emitting `![Cover](<project>.pictures/<uuid>.jpg)` under the H1 is the
    /// obvious thing to do and is refused on three counts.
    ///
    /// It breaks the graded round trip. `escape`'s `INLINE_METACHARACTERS`
    /// omits `!` and `import.rs` has no image syntax at all, so the line would
    /// import as literal text and re-export escaped. Fixing both is a slice of
    /// its own and it buys Markdown nothing.
    ///
    /// The link would dangle exactly when it is useful. It is RELATIVE to the
    /// picture directory beside the project, and an export is a file the writer
    /// carries somewhere else -- so the one copy of the manuscript that leaves
    /// this machine is the one whose cover cannot resolve.
    ///
    /// And a cover is an artifact of a BOUND book, not of a text file. 043's
    /// EPUB has a real cover slot and 044's PDF has a first page; both are named
    /// as this feature's consumers by the publishing track's record, exactly as
    /// 040's page size and margins have no consumer yet either.
    #[test]
    fn a_cover_never_reaches_the_manuscript_either_and_the_escape_stays_untouched() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("counted.db");
        let cover = "0198c0de-0000-7000-8000-000000000001.jpg";
        {
            let store = seeded_project(&path);
            crate::covers::set_cover(&store, crate::covers::SIDE_FRONT, cover).unwrap();
            crate::covers::set_cover(&store, crate::covers::SIDE_BACK, cover).unwrap();
        }
        let dest = dir.path().join("out.md");

        let result = export_to(&path, "counted", &dest).unwrap();

        let written = std::fs::read_to_string(&dest).unwrap();
        assert!(!written.contains(cover), "{written}");
        assert!(!written.contains(".jpg"), "{written}");
        assert!(!written.contains(".pictures"), "{written}");
        // THE CHARACTER ITSELF, for the reason the test above asserts it: an
        // export carrying no `!` cannot be broken by one that is not escaped.
        assert!(!written.contains('!'), "{written}");
        // The control, so none of the four is satisfied by an empty file.
        assert!(written.contains("four words go here"), "{written}");
        assert_eq!(result.words, 4);
    }

    #[test]
    fn the_export_runs_off_the_store_mutex() {
        // The command's own ordering, which no test had: path and name under the
        // guard, guard dropped, then the O(manuscript) work. The probe runs at
        // the instant the export begins and asks the mutex directly, so widening
        // the guard's scope to span the export turns it red -- deterministically,
        // on one thread, with no timeout. `try_lock` rather than `lock` because
        // std's Mutex is not re-entrant and a second `lock` here would hang the
        // suite instead of failing it.
        let dir = tempdir().unwrap();
        let path = dir.path().join("counted.db");
        let store = seeded_project(&path);
        let words = store.word_index().unwrap();
        // Built from the walk, exactly as a real open builds it: a helper that
        // hardcoded an empty set would make every test here blind to the bin.
        let excluded = crate::store::excluded_from_book(&store.items().unwrap());
        let state = StoreState(Mutex::new(Some(OpenProject {
            book_id: crate::project_book_id(&store).unwrap(),
            registry_home: None,
            store,
            path: path.clone(),
            name: "counted".to_string(),
            generation: 1,
            words,
            excluded,
            analytics: None,
            tracking_on: false,
        })));

        let mut free_at_export = None;
        let result = export_open_project(&state, dir.path(), |p, n, dest, _vault, _strings| {
            free_at_export = Some(state.0.try_lock().is_ok());
            export_to(p, n, dest)
        })
        .unwrap();

        assert_eq!(
            free_at_export,
            Some(true),
            "the store mutex was still held when the export began"
        );
        // And a real export happened: a probe that never ran would leave the
        // flag None, and an export that failed would satisfy nothing here.
        assert_eq!(result.items, 1);
        assert_eq!(result.words, 4);
        assert!(Path::new(&result.path).exists());
    }

    #[test]
    fn a_failed_write_leaves_no_partial_manuscript_behind() {
        // ENOSPC is the realistic failure, and it is the one that leaves a
        // truncated file at a path `pick_export_path` then advances past
        // forever, under a name indistinguishable in form from a good one.
        // `/dev/full` delivers it deterministically; the destination is a real
        // file because reclaiming it is what is under test, and `export_to`'s
        // `create_new` makes a write-failing destination impossible to reach
        // through the path alone.
        let dir = tempdir().unwrap();
        let dest = dir.path().join("half.md");
        std::fs::write(&dest, "partly written").unwrap();
        let full = std::fs::OpenOptions::new()
            .write(true)
            .open("/dev/full")
            .expect("/dev/full: this project is Linux-only and the test needs it");

        let err = write_manuscript(full, &dest, b"the rest of the manuscript").unwrap_err();
        assert!(err.contains("half.md"), "{err}");
        assert!(
            !dest.exists(),
            "a truncated manuscript survived at the picked path"
        );
    }

    #[test]
    fn a_name_with_no_slug_falls_back_rather_than_naming_a_file_nothing() {
        assert_eq!(export_slug("My Novel"), "my-novel");
        // slugify returns None here; ".md" alone is a hidden file with no name.
        assert_eq!(export_slug("...."), "manuscript");
        assert_eq!(export_slug(""), "manuscript");
    }

    #[test]
    fn the_epub_a_writer_saves_is_the_epub_the_preview_shows() {
        // THE WHOLE POINT OF THE SLICE, and it is a property of the code rather
        // than of a convention. The design record's constraint is that the
        // render be callable without writing a file; what is built is stronger.
        // `preview_of` renders the archive and then UNZIPS it, so the documents
        // the rail paints are the file's own bytes, parsed. A preview that is
        // right while the file is wrong is not a defect this build can have.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        drop(seeded_project(&db));
        let dest = dir.path().join("out.epub");
        export_as(&db, "My Novel", &dest, crate::export::Format::Epub).unwrap();

        let preview = preview_of(&db, "My Novel").unwrap();
        let written = std::fs::read(&dest).unwrap();
        let read_back = crate::epub::read_zip(&written).unwrap();
        let documents = crate::epub::reading_order(&read_back);
        assert_eq!(preview.documents.len(), documents.len());
        for (n, doc) in documents.iter().enumerate() {
            assert_eq!(preview.documents[n].name, doc.0);
            assert_eq!(preview.documents[n].xhtml, doc.1);
        }
        // And the stylesheet, which is where three of the four options live.
        let css = read_back
            .iter()
            .find(|(n, _)| n == &format!("{}/{}", crate::epub::OEBPS, crate::epub::CSS_HREF))
            .map(|(_, b)| String::from_utf8(b.clone()).unwrap());
        assert_eq!(Some(preview.css.clone()), css);
    }

    #[test]
    fn an_epub_export_reports_the_format_it_wrote_and_loses_no_underline() {
        // Markdown drops the underline and COUNTS the drop; XHTML carries it,
        // so the honest figure here is nought. A build that reported a loss
        // would tell a writer something untrue about a file that holds their
        // emphasis perfectly.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        {
            let store = crate::store::Store::open(&db).unwrap();
            let s = store.item_create(None, "scene", "Opening").unwrap();
            store
                .flush(&[FlushEntry {
                    item_id: s.id.clone(),
                    body:
                        serde_json::json!({"type":"doc","content":[{"type":"paragraph","content":[
                        {"type":"text","text":"under","marks":[{"type":"underline"}]}]}]})
                        .to_string(),
                    base_rev: s.doc_rev.unwrap(),
                    comments: None,
                }])
                .unwrap();
        }
        let dest = dir.path().join("out.epub");
        let r = export_as(&db, "N", &dest, crate::export::Format::Epub).unwrap();
        assert_eq!(r.format, "epub");
        assert_eq!(r.underlined, 0);
        assert_eq!(r.items, 1);
    }

    #[test]
    fn the_two_formats_count_the_same_book_the_same_way() {
        // The figures describe the BOOK, not the file, so a format cannot move
        // them. `export_word_count_agrees` grades the Markdown side; this is
        // what stops the EPUB path acquiring a second answer to the same
        // question.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        drop(seeded_project(&db));
        let md = export_as(
            &db,
            "N",
            &dir.path().join("a.md"),
            crate::export::Format::Markdown,
        )
        .unwrap();
        let ep = export_as(
            &db,
            "N",
            &dir.path().join("a.epub"),
            crate::export::Format::Epub,
        )
        .unwrap();
        assert_eq!((md.items, md.words), (ep.items, ep.words));
    }

    #[test]
    fn typed_book_walk_selects_chapter_openings_without_matter_or_parts() {
        let dir = tempdir().unwrap();
        let store = crate::store::Store::open(&dir.path().join("p.db")).unwrap();
        let front = store.item_create(None, crate::store::FRONT_MATTER_TYPE, "Front").unwrap();
        let matter = store.item_create(Some(&front.id), crate::store::MATTER_TYPE, "Dedication").unwrap();
        let part = store.item_create(None, "part", "Part").unwrap();
        let chapter = store.item_create(Some(&part.id), "chapter", "Chapter").unwrap();
        let scene = store.item_create(Some(&chapter.id), "scene", "Scene").unwrap();
        let loose = store.item_create(None, "scene", "Loose scene").unwrap();
        let back = store.item_create(None, crate::store::BACK_MATTER_TYPE, "Back").unwrap();
        let afterword = store.item_create(Some(&back.id), crate::store::MATTER_TYPE, "Afterword").unwrap();
        let walked = walk_of(&store).unwrap();
        assert_eq!(walked.openings.styled, [chapter.id.clone(), loose.id.clone()].into());
        assert_eq!(walked.openings.page, [part.id.clone(), chapter.id.clone()].into());
        for id in [matter.id, scene.id, afterword.id] {
            assert!(!walked.openings.styled.contains(&id));
            assert!(!walked.openings.page.contains(&id));
        }
    }

    #[test]
    fn the_epub_carries_the_font_and_the_style_the_book_was_given() {
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        {
            let store = seeded_project(&db);
            store.item_create(None, "scene", "Second scene").unwrap();
            crate::design::write_design(&store, &crate::design::preset("non-fiction").unwrap())
                .unwrap();
            crate::design::write_chapter_style(
                &store,
                &crate::design::ChapterStyle {
                    glyph: Some("fleuron".to_string()),
                    new_page: true,
                    caps_title: true,
                    drop_cap: true,
                    ..Default::default()
                },
            )
            .unwrap();
        }
        let preview = preview_of(&db, "N").unwrap();
        assert!(preview.css.contains("Source Serif 4"), "{}", preview.css);
        assert!(preview.css.contains("break-before"));
        assert!(preview.css.contains("text-transform"));
        assert!(preview.css.contains("first-letter"));
        assert!(
            preview
                .documents
                .iter()
                .any(|d| d.xhtml.contains(crate::epub::ORNAMENT_CLASS)),
            "no ornament in any document"
        );
    }

    #[test]
    fn the_front_cover_reaches_the_epub_and_the_back_cover_does_not() {
        // An EPUB has ONE cover slot and it is the front. The back cover is
        // recorded as having nowhere to go rather than quietly appended as a
        // last page nobody asked for.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        let pictures = crate::pictures::dir_for(&db);
        std::fs::create_dir_all(&pictures).unwrap();
        // TWO DIFFERENT PICTURES, and it is the whole test. The first draft
        // attached the SAME file twice, so embedding the BACK cover produced
        // byte-identical output and a mutation swapping the sides survived the
        // run -- the recorded shape where a fixture two implementations agree on
        // makes the test about the fixture. A PNG and a JPEG cannot be confused:
        // the entry's name, its extension and its media type all differ.
        let source = dir.path().join("in.png");
        std::fs::write(&source, include_bytes!("../../fixtures/two-halves.png")).unwrap();
        let other = dir.path().join("in.jpg");
        std::fs::write(&other, include_bytes!("../../fixtures/two-halves.jpg")).unwrap();
        let front = crate::pictures::attach(&pictures, &source).unwrap();
        let back = crate::pictures::attach(&pictures, &other).unwrap();
        {
            let store = seeded_project(&db);
            crate::covers::set_cover(&store, "front", &front).unwrap();
            crate::covers::set_cover(&store, "back", &back).unwrap();
        }
        let preview = preview_of(&db, "N").unwrap();
        assert_eq!(preview.documents[0].name, "OEBPS/text/cover.xhtml");
        assert_eq!(
            preview
                .documents
                .iter()
                .filter(|d| d.name.contains("cover"))
                .count(),
            1
        );
        // THE FRONT'S OWN BYTES. The data URI carries the media type the sniff
        // decided for the file this book calls its front cover, and the back
        // cover is a JPEG -- so a build that reached for the wrong side says so
        // here rather than shipping the wrong picture on the front of a book.
        let uri = preview.cover_data_uri.expect("a front cover");
        assert!(
            uri.starts_with("data:image/png;base64,"),
            "{}",
            &uri[..40.min(uri.len())]
        );
    }

    #[test]
    fn a_cover_whose_file_has_gone_leaves_the_book_without_one_rather_than_failing() {
        // 038's rule: a missing file does not clear the claim, and it must not
        // stop the writer exporting their book either. The cover is what goes
        // missing, not the manuscript.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        {
            let store = seeded_project(&db);
            crate::covers::set_cover(&store, "front", "deadbeef.png").unwrap();
        }
        let preview = preview_of(&db, "N").unwrap();
        assert!(preview.cover_data_uri.is_none());
        assert!(preview.documents.iter().all(|d| !d.name.contains("cover")));
    }

    /// A PDF whose page count is `pages`, in the least a PDF can be. It is not
    /// a document any reader would open and it is not meant to be: what the
    /// export path does with the bytes is write them, and what it reads out of
    /// them is the count. A real proof needs a display and cannot be built
    /// here -- that is `printer.rs`'s recorded structural gap and `shot-cli
    /// --pdf` is what covers it.
    fn fake_pdf(pages: usize) -> Vec<u8> {
        let mut out = b"%PDF-1.4\n".to_vec();
        for n in 0..pages {
            out.extend_from_slice(format!("{} 0 obj\n<</Type /Page>>\nendobj\n", n + 2).as_bytes());
        }
        out.extend_from_slice(b"%%EOF\n");
        out
    }

    #[test]
    fn a_proof_export_writes_what_the_printer_produced_and_reports_the_pages_it_holds() {
        // THE PAGE COUNT IS READ BACK OUT OF THE FILE, which is 043's unzip for
        // a format that cannot be unzipped. The renderer's own opinion about
        // how many leaves it cut never reaches this field.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        drop(seeded_project(&db));
        let dest = dir.path().join("out.pdf");
        let mut given = None;
        let r = export_into_with(
            &db,
            "My Novel",
            &dest,
            Dest::New,
            crate::export::Format::Pdf,
            |html| {
                given = Some(String::from_utf8(html).unwrap());
                Ok(fake_pdf(7))
            },
        )
        .unwrap();
        assert_eq!(r.format, "pdf");
        assert_eq!(r.pages, Some(7));
        assert_eq!(std::fs::read(&dest).unwrap(), fake_pdf(7));
        // And what the printer was handed is the proof document, not the
        // Markdown and not the archive.
        let html = given.expect("the converter ran");
        assert!(html.starts_with("<!DOCTYPE html>"), "{html}");
        assert!(html.contains("id=\"proof-flow\""), "{html}");
    }

    #[test]
    fn the_two_formats_that_have_no_pages_report_none_rather_than_nought() {
        // A `0` there would be a claim that a text file and a reflowable book
        // have no pages, which is a different statement from having no such
        // thing as a page. `formatCount`'s rule one boundary out.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        drop(seeded_project(&db));
        for (format, name) in [
            (crate::export::Format::Markdown, "a.md"),
            (crate::export::Format::Epub, "a.epub"),
        ] {
            let r = export_as(&db, "N", &dir.path().join(name), format).unwrap();
            assert_eq!(r.pages, None, "{format:?}");
        }
    }

    #[test]
    fn a_proof_that_did_not_come_back_as_a_pdf_is_refused_and_nothing_is_written() {
        // THE CRASH SAFETY APPLIES TO THE NEW FORMAT TOO, and this is what says
        // so. A converter that answered with something that is not a PDF -- a
        // printer that failed halfway, an engine that wrote an error page --
        // must not put a file at the destination for a writer to find and
        // believe.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        drop(seeded_project(&db));
        let dest = dir.path().join("out.pdf");
        let err = export_into_with(
            &db,
            "N",
            &dest,
            Dest::New,
            crate::export::Format::Pdf,
            |_| Ok(b"<html>not a pdf</html>".to_vec()),
        )
        .unwrap_err();
        assert!(err.contains("no pages"), "{err}");
        assert!(!dest.exists(), "a file that is not a proof was left behind");
    }

    #[test]
    fn a_proof_replace_that_fails_to_render_leaves_the_writers_file_untouched() {
        // The sibling-temp-and-rename dance is the crash safety and a format
        // that wrote its own file would have quietly left it behind. The
        // printer's scratch file is not the destination and never becomes one.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        drop(seeded_project(&db));
        let dest = dir.path().join("book.pdf");
        std::fs::write(&dest, "the writer's last proof").unwrap();
        let err = export_into_with(
            &db,
            "N",
            &dest,
            Dest::Replace,
            crate::export::Format::Pdf,
            |_| Err("the web process died".to_string()),
        )
        .unwrap_err();
        assert_eq!(err, "the web process died");
        assert_eq!(
            std::fs::read_to_string(&dest).unwrap(),
            "the writer's last proof"
        );
    }

    #[test]
    fn the_three_formats_count_the_same_book_the_same_way() {
        // The figures describe the BOOK, not the file, so a format cannot move
        // them. `the_two_formats_...` said this of two; a third format is a
        // third chance for one of them to acquire its own answer.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        drop(seeded_project(&db));
        let md = export_as(
            &db,
            "N",
            &dir.path().join("a.md"),
            crate::export::Format::Markdown,
        )
        .unwrap();
        let ep = export_as(
            &db,
            "N",
            &dir.path().join("a.epub"),
            crate::export::Format::Epub,
        )
        .unwrap();
        let pdf = export_into_with(
            &db,
            "N",
            &dir.path().join("a.pdf"),
            Dest::New,
            crate::export::Format::Pdf,
            |_| Ok(fake_pdf(3)),
        )
        .unwrap();
        assert_eq!((md.items, md.words), (pdf.items, pdf.words));
        assert_eq!((ep.items, ep.words), (pdf.items, pdf.words));
    }

    #[test]
    fn the_proof_is_laid_out_to_the_design_the_book_was_given() {
        // 040 STORED A TRIM AND FOUR MARGINS AND NOTHING CONSUMED THEM. This is
        // the consumer, and the assertion is on the bytes the printer receives:
        // a build that laid every book out at one size would say so here.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        {
            let store = seeded_project(&db);
            crate::design::write_design(&store, &crate::design::preset("non-fiction").unwrap())
                .unwrap();
        }
        let mut html = None;
        export_into_with(
            &db,
            "N",
            &dir.path().join("a.pdf"),
            Dest::New,
            crate::export::Format::Pdf,
            |bytes| {
                html = Some(String::from_utf8(bytes).unwrap());
                Ok(fake_pdf(1))
            },
        )
        .unwrap();
        let html = html.unwrap();
        // 7 x 10 in, and the non-fiction preset's 0.875 in gutter.
        assert!(
            html.contains("@page { size: 177.8mm 254mm; margin: 0; }"),
            "{html}"
        );
        assert!(html.contains("22.225mm"), "{html}");
        assert!(html.contains("Source Serif 4"), "{html}");
    }

    #[test]
    fn both_covers_reach_the_proof_and_the_back_one_is_the_last_leaf() {
        // 042 recorded that NOTHING CONSUMES A COVER YET and named this slice;
        // 043 recorded that an EPUB has nowhere to put a back cover. A bound
        // book has a front and a back, and a proof copy of one has both.
        //
        // TWO DIFFERENT PICTURES, on 043's own recorded finding: attaching the
        // same file twice makes the two sides byte-identical and a mutation
        // swapping them survives.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        let pictures = crate::pictures::dir_for(&db);
        std::fs::create_dir_all(&pictures).unwrap();
        let source = dir.path().join("in.png");
        std::fs::write(&source, include_bytes!("../../fixtures/two-halves.png")).unwrap();
        let other = dir.path().join("in.jpg");
        std::fs::write(&other, include_bytes!("../../fixtures/two-halves.jpg")).unwrap();
        let front = crate::pictures::attach(&pictures, &source).unwrap();
        let back = crate::pictures::attach(&pictures, &other).unwrap();
        {
            let store = seeded_project(&db);
            crate::covers::set_cover(&store, "front", &front).unwrap();
            crate::covers::set_cover(&store, "back", &back).unwrap();
        }
        let images = |format| super::preflight_of(&db, "N", format, &Default::default()).unwrap().checks.into_iter()
            .find(|check| check.name == crate::identity::CHECK_ASSETS).unwrap().state;
        assert_eq!(images(crate::export::Format::Pdf), crate::identity::STATE_RAN);
        assert_eq!(images(crate::export::Format::Docx), crate::identity::STATE_VACUOUS);
        let mut html = None;
        export_into_with(
            &db,
            "N",
            &dir.path().join("a.pdf"),
            Dest::New,
            crate::export::Format::Pdf,
            |bytes| {
                html = Some(String::from_utf8(bytes).unwrap());
                Ok(fake_pdf(1))
            },
        )
        .unwrap();
        let html = html.unwrap();
        let png = html
            .find("data:image/png;base64,")
            .expect("the front cover");
        let jpeg = html
            .find("data:image/jpeg;base64,")
            .expect("the back cover");
        assert!(png < jpeg, "the front cover is not first");
        // The PNG is the FRONT: a build that read the two rows the other way
        // round would ship the back of the book on the front of it.
        let (front_format, front_bytes) = crate::pictures::original(&pictures, &front).unwrap();
        assert_eq!(front_format.mime(), "image/png");
        assert!(
            html.contains(&crate::pictures::base64(&front_bytes)),
            "the front cover's own bytes"
        );
    }

    #[test]
    fn a_cover_whose_file_has_gone_leaves_the_proof_without_one_rather_than_failing() {
        // 038's rule, in this format: a missing file does not clear the claim
        // and must not stop the writer making a proof of their book.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        {
            let store = seeded_project(&db);
            crate::covers::set_cover(&store, "front", "deadbeef.png").unwrap();
        }
        let mut html = None;
        export_into_with(
            &db,
            "N",
            &dir.path().join("a.pdf"),
            Dest::New,
            crate::export::Format::Pdf,
            |bytes| {
                html = Some(String::from_utf8(bytes).unwrap());
                Ok(fake_pdf(1))
            },
        )
        .unwrap();
        let html = html.unwrap();
        assert!(!html.contains("data:image/"), "{html}");
        assert!(
            html.contains("proof-title"),
            "the book is still there: {html}"
        );
    }

    #[test]
    fn a_damaged_or_missing_cover_is_left_out_of_the_file_and_named() {
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        let pictures = crate::pictures::dir_for(&db);
        std::fs::create_dir_all(&pictures).unwrap();
        let whole = include_bytes!("../../fixtures/two-halves.png");
        let source = dir.path().join("in.png");
        std::fs::write(&source, whole).unwrap();
        let front = crate::pictures::attach(&pictures, &source).unwrap();
        let other = dir.path().join("in.jpg");
        std::fs::write(&other, include_bytes!("../../fixtures/two-halves.jpg")).unwrap();
        let back = crate::pictures::attach(&pictures, &other).unwrap();
        {
            let store = seeded_project(&db);
            crate::covers::set_cover(&store, "front", &front).unwrap();
            crate::covers::set_cover(&store, "back", &back).unwrap();
        }
        let mut count = 0;
        let mut export = |format| {
            count += 1;
            let dest = dir.path().join(format!("{count}.out"));
            let mut rendered = Vec::new();
            let result = export_into_with(&db, "N", &dest, Dest::New, format, |bytes| {
                rendered = bytes.clone();
                Ok(if format == crate::export::Format::Pdf { fake_pdf(1) } else { bytes })
            }).unwrap();
            (result.missing_covers, String::from_utf8_lossy(&rendered).into_owned())
        };
        use crate::export::Format::{Docx, Epub, Pdf};
        assert!(export(Pdf).0.is_empty());
        // Still a PNG by its first bytes, and nothing that can be drawn.
        std::fs::write(pictures.join(&front), &whole[..whole.len() / 2]).unwrap();
        let (missing, html) = export(Pdf);
        assert_eq!(missing, ["front"]);
        assert_eq!(html.matches("data:image/").count(), 1, "the back cover stays, and the damaged bytes do not go out");
        assert_eq!(export(Epub).0, ["front"]);
        assert!(export(Docx).0.is_empty(), "a Word file has no cover to miss");
        // Every chunk is there and the pixels in them are not.
        let half = std::fs::read(pictures.join(&front)).unwrap();
        let mut broken = whole.to_vec();
        let pixels = broken.windows(4).position(|kind| kind == b"IDAT").unwrap() + 4;
        broken[pixels] ^= 0xff;
        std::fs::write(pictures.join(&front), &broken).unwrap();
        assert_eq!(export(Epub).0, ["front"]);
        std::fs::write(pictures.join(&front), half).unwrap();
        std::fs::remove_file(pictures.join(&back)).unwrap();
        assert_eq!(export(Pdf).0, ["front", "back"]);
        assert!(super::preflight_of(&db, "N", Pdf, &Default::default()).is_ok());
    }

    #[test]
    fn the_preview_asks_for_bounded_markup_and_reports_the_whole_book_anyway() {
        // THE BOUND IS ON WHAT CROSSES, NOT ON WHAT IS LAID OUT. A preview that
        // reported 48 leaves for a 300-page book would put the gutter minimum
        // in the wrong band, which is the one number on that surface a writer
        // would act on.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        drop(seeded_project(&db));
        let mut asked = None;
        let view = proof_preview_of(&db, "N", |html, page| {
            asked = Some((html.to_string(), page));
            Ok(crate::pdf::ProofReport {
                figures: Vec::new(),
                leaves: 312,
                truncated: true,
                font_resolved: true,
                pages: vec!["<div class=\"proof-leaf\"></div>".to_string()],
            })
        })
        .unwrap();
        let (html, page) = asked.expect("the render ran");
        assert!(html.contains("\"markupLimit\":48"), "{html}");
        assert_eq!(page, (152_400, 228_600));
        assert_eq!(view.leaves, 312);
        assert!(view.truncated);
        assert_eq!(view.pages.len(), 1);
        // 312 pages is KDP's 301-500 band: 0.625 in.
        assert_eq!(view.gutter_minimum_um, Some(15_875));
        assert_eq!(view.inner_um, 19_050);
        assert_eq!(view.items, 1);
        assert_eq!(view.words, 4);
    }

    #[test]
    fn the_preview_is_handed_the_leaves_stylesheet_and_never_the_printers() {
        // 043's `scopeStylesheet` REFUSES an at-rule rather than mangling one,
        // so a `@page` in the stylesheet the rail is given is a preview with no
        // styling at all -- and every rule that decides a line break has to be
        // in it or the preview is a second layout.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        drop(seeded_project(&db));
        let view = proof_preview_of(&db, "N", |_, _| {
            Ok(crate::pdf::ProofReport {
                figures: Vec::new(),
                leaves: 1,
                truncated: false,
                font_resolved: true,
                pages: vec![],
            })
        })
        .unwrap();
        assert!(!view.css.contains("@page"), "{}", view.css);
        assert!(view.css.contains(".proof-leaf"), "{}", view.css);
        assert!(view.css.contains("152.4mm"), "{}", view.css);
    }

    #[test]
    fn the_preview_carries_whether_the_books_own_face_resolved() {
        // 040's recorded gap: this application ships no font files, so a writer
        // whose machine lacks the face "gets something else and is told
        // nothing". The render measures it and the rail says it.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        drop(seeded_project(&db));
        for resolved in [true, false] {
            let view = proof_preview_of(&db, "N", |_, _| {
                Ok(crate::pdf::ProofReport {
                figures: Vec::new(),
                    leaves: 1,
                    truncated: false,
                    font_resolved: resolved,
                    pages: vec![],
                })
            })
            .unwrap();
            assert_eq!(view.font_resolved, resolved);
            assert_eq!(view.font, "Crimson Pro");
        }
    }

    #[test]
    fn the_preview_reports_a_render_that_failed_rather_than_an_empty_book() {
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        drop(seeded_project(&db));
        let err = proof_preview_of(&db, "N", |_, _| Err("no display".to_string())).unwrap_err();
        assert_eq!(err, "no display");
    }

    #[test]
    fn a_book_with_nothing_in_it_previews_as_its_title_page_and_a_contents() {
        // WHAT A WRITER SEES WHEN THE BOOK IS EMPTY, and it is not an empty
        // rail. Every book has a title, so every book has a first page.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        drop(crate::store::Store::open(&db).unwrap());
        let preview = preview_of(&db, "Untitled").unwrap();
        assert_eq!(preview.documents.len(), 2);
        assert!(preview.documents[0].xhtml.contains("Untitled"));
    }

    // --------------------------------------------- 053, the export preflight

    fn vault_with(names: &[(&str, &str)]) -> crate::identity::Vault {
        crate::identity::Vault {
            version: crate::identity::VAULT_VERSION,
            identities: names
                .iter()
                .map(|(id, name)| {
                    let mut i = crate::identity::Identity {
                        id: (*id).to_string(),
                        rev: 1,
                        ..crate::identity::Identity::default()
                    };
                    i.public.name = (*name).to_string();
                    i
                })
                .collect(),
        }
    }

    fn pin_project(db: &Path, identity: &crate::identity::Identity) {
        let store = crate::store::Store::open(db).unwrap();
        crate::identity::set_pin(&store, Some(&crate::identity::pin_of(identity, 10))).unwrap();
    }

    #[test]
    fn every_format_is_checked_at_the_one_place_and_the_result_carries_the_report() {
        // THE CONVERGENCE POINT. Markdown, EPUB and a proof copy all build one
        // `Book` in `render_project_with` and then match on `Format`; a check
        // between the two sees all three once. Placed in the three arms it would
        // be three checks with three drift paths.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        drop(seeded_project(&db));
        for (format, ext) in [
            (crate::export::Format::Markdown, "md"),
            (crate::export::Format::Epub, "epub"),
        ] {
            let dest = dir.path().join(format!("out.{ext}"));
            let r = export_as(&db, "My Novel", &dest, format).unwrap();
            assert_eq!(r.preflight.format, format.id());
            // Nothing pinned, so exactly one warning and no blocker -- and the
            // export happened, which is the whole of that decision.
            assert_eq!(r.preflight.blockers, 0);
            assert!(r
                .preflight
                .findings
                .iter()
                .any(|f| f.kind == crate::identity::FINDING_IDENTITY_UNSET));
            assert!(dest.exists());
        }
        // And the PDF, whose render is not the file, through the injected
        // conversion so no display is needed.
        let dest = dir.path().join("out.pdf");
        let r = export_into_with(
            &db,
            "My Novel",
            &dest,
            Dest::New,
            crate::export::Format::Pdf,
            |_| Ok(fake_pdf(1)),
        )
        .unwrap();
        assert_eq!(r.preflight.format, "pdf");
    }

    #[test]
    fn atom_consumers_preflight_checks_every_attribute_text() {
        let vault = vault_with(&[("i1", "Ada Vane"), ("i2", "Bram Kell")]);
        let pin = crate::identity::pin_of(&vault.identities[0], 10);
        let item = ("scene".to_string(), "Opening".to_string(), 0);
        for field in ["note", "caption", "alt"] {
            let mut value = crate::store::document_fields::tests::mixed();
            match field {
                "note" => value["content"][0]["content"][1]["attrs"]["body"] = serde_json::json!("Bram Kell"),
                "caption" => value["content"][1]["attrs"]["caption"] = serde_json::json!("Bram Kell"),
                _ => value["content"][1]["attrs"]["alt"] = serde_json::json!("Bram Kell"),
            }
            let bodies = std::collections::HashMap::from([("scene".into(), value.to_string())]);
            let report = super::checked(crate::export::Format::Markdown, "Book", &vault, Some(&pin), &[&item], &bodies, &[]);
            assert!(report.blockers > 0, "{field}");
        }
        let legacy = serde_json::json!({"type":"doc","content":[{"type":"paragraph","content":[
            {"type":"text","text":"Bram Kell","marks":[{"type":"unknown"}]}
        ]}]}).to_string();
        assert_eq!(crate::store::document_fields::fields(&legacy).unwrap()[0].text, "Bram Kell");
        let bodies = std::collections::HashMap::from([("scene".into(), legacy)]);
        let report = super::checked(crate::export::Format::Markdown, "Book", &vault, Some(&pin), &[&item], &bodies, &[]);
        assert!(report.blockers > 0);
    }

    #[test]
    fn a_rights_or_imprint_line_naming_another_pen_name_blocks_the_epub_alone() {
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        crate::store::Store::open(&db).unwrap().item_create(None, "scene", "Opening").unwrap();
        let vault = vault_with(&[("i1", "Ada Vane"), ("i2", "Bram Kell")]);
        for publishing in [
            crate::identity::Publishing { rights: "Copyright Bram Kell".into(), ..Default::default() },
            crate::identity::Publishing { imprint: "Bram Kell Books".into(), ..Default::default() },
        ] {
            let mut mine = vault.identities[0].clone();
            mine.publishing = publishing;
            pin_project(&db, &mine);
            let blockers = |format| super::preflight_of(&db, "Book", format, &vault).unwrap().blockers;
            assert!(blockers(crate::export::Format::Epub) > 0);
            // Markdown writes neither line.
            assert_eq!(blockers(crate::export::Format::Markdown), 0);
        }
    }

    #[test]
    fn a_proof_is_refused_by_name_where_there_is_no_renderer() {
        use crate::export::Format;
        assert!(super::check_renderer(Format::Pdf, "macos").unwrap_err().contains("not available on this system"));
        assert!(super::check_renderer(Format::Epub, "macos").is_ok());
        assert!(super::check_renderer(Format::Pdf, "linux").is_ok() && super::check_renderer(Format::Pdf, "windows").is_ok());
    }

    #[test]
    fn a_cross_identity_leak_stops_the_export_and_no_file_is_written() {
        // A BLOCKER STOPS THE RENDER, so there is no file and no result -- and
        // the sentence names the location, which is the only reason a check is
        // allowed to block at all.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        {
            let store = crate::store::Store::open(&db).unwrap();
            let scene = store.item_create(None, "scene", "Opening").unwrap();
            store
                .flush(&[FlushEntry {
                    item_id: scene.id.clone(),
                    body: body("Bram Kell was already there"),
                    base_rev: scene.doc_rev.unwrap(),
                    comments: None,
                }])
                .unwrap();
        }
        let vault = vault_with(&[("i1", "Ada Vane"), ("i2", "Bram Kell")]);
        pin_project(&db, &vault.identities[0]);

        let dest = dir.path().join("out.md");
        let err = super::export_to(
            &db,
            "My Novel",
            &dest,
            &vault,
            crate::strings::Strings::english(),
        )
        .unwrap_err();
        assert!(err.contains("Bram Kell"), "{err}");
        assert!(!dest.exists(), "a blocked export must write nothing");

        // THE CONTROL. The same book, the same vault, with the OTHER identity
        // pinned instead -- the name is then this book's own and the export
        // runs. Without this the test would pass against a build that refused
        // every export.
        pin_project(&db, &vault.identities[1]);
        super::export_to(
            &db,
            "My Novel",
            &dest,
            &vault,
            crate::strings::Strings::english(),
        )
        .unwrap();
        assert!(dest.exists());
    }

    #[test]
    fn a_preview_is_blocked_by_the_same_check_as_a_save() {
        // The check sits before the format match, so it covers previews as well
        // as saves. A preview that rendered what a save refuses would be a
        // surface a writer could read their leak out of.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        {
            let store = crate::store::Store::open(&db).unwrap();
            let scene = store.item_create(None, "scene", "Opening").unwrap();
            store
                .flush(&[FlushEntry {
                    item_id: scene.id.clone(),
                    body: body("Bram Kell was already there"),
                    base_rev: scene.doc_rev.unwrap(),
                    comments: None,
                }])
                .unwrap();
        }
        let vault = vault_with(&[("i1", "Ada Vane"), ("i2", "Bram Kell")]);
        pin_project(&db, &vault.identities[0]);
        let err = super::preview_of(&db, "My Novel", &vault, crate::strings::Strings::english())
            .unwrap_err();
        assert!(err.contains("Bram Kell"), "{err}");
        // The control, as above.
        pin_project(&db, &vault.identities[1]);
        super::preview_of(&db, "My Novel", &vault, crate::strings::Strings::english()).unwrap();
    }

    #[test]
    fn an_unreadable_vault_stops_the_export_rather_than_running_against_an_empty_one() {
        // THE LOAD-BEARING FAILURE OF THIS WHOLE SLICE. A vault that will not
        // parse read as empty makes the cross-identity check report that it
        // found nothing, on the one machine where there was something to find.
        // `read_settings` beside it does the opposite and is right to.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        drop(seeded_project(&db));
        let store = crate::store::Store::open(&db).unwrap();
        let store_words = store.word_index().unwrap();
        let excluded = crate::store::excluded_from_book(&store.items().unwrap());
        let state = StoreState(Mutex::new(Some(OpenProject {
            book_id: crate::project_book_id(&store).unwrap(),
            registry_home: None,
            store,
            path: db.clone(),
            name: "My Novel".to_string(),
            generation: 1,
            words: store_words,
            excluded,
            analytics: None,
            tracking_on: false,
        })));
        std::fs::create_dir_all(dir.path().join(crate::APP_DIR)).unwrap();
        std::fs::write(
            crate::identity::vault_path(dir.path()),
            b"{ this is not a vault",
        )
        .unwrap();

        let err = export_open_project(&state, dir.path(), |p, n, d, v, g| {
            super::export_to(p, n, d, v, g)
        })
        .unwrap_err();
        assert!(err.contains("identities.json"), "{err}");
        // Nothing was exported: the refusal is before the directory is even
        // made, so there is no half-done act to undo.
        assert!(!crate::export_dir(dir.path()).exists(), "{err}");

        // THE CONTROL. Remove the file and the same call exports, so this
        // cannot pass against a build that refuses every export.
        std::fs::remove_file(crate::identity::vault_path(dir.path())).unwrap();
        export_open_project(&state, dir.path(), |p, n, d, v, g| super::export_to(p, n, d, v, g))
            .unwrap();
    }

    #[test]
    fn a_pinned_book_writes_its_byline_into_the_epub_and_not_into_the_markdown() {
        // The two ends of the field map, through the real export path: an EPUB
        // carries `dc:creator` and Markdown carries nothing, which is what the
        // disclosure check says of each.
        let dir = tempdir().unwrap();
        let db = dir.path().join("p.db");
        drop(seeded_project(&db));
        let vault = vault_with(&[("i1", "Ada Vane")]);
        pin_project(&db, &vault.identities[0]);

        let epub = dir.path().join("out.epub");
        let r = super::export_as(
            &db,
            "My Novel",
            &epub,
            crate::export::Format::Epub,
            &vault,
            crate::strings::Strings::english(),
        )
        .unwrap();
        assert_eq!(r.preflight.fields.len(), 1);
        assert_eq!(r.preflight.fields[0].at, "dc:creator");
        let entries = crate::epub::read_zip(&std::fs::read(&epub).unwrap()).unwrap();
        let (_, opf) = entries
            .iter()
            .find(|(n, _)| n == crate::epub::OPF_PATH)
            .unwrap();
        assert!(String::from_utf8_lossy(opf).contains("Ada Vane"));

        let md = dir.path().join("out.md");
        let r = super::export_to(
            &db,
            "My Novel",
            &md,
            &vault,
            crate::strings::Strings::english(),
        )
        .unwrap();
        assert!(r.preflight.fields.is_empty());
        assert!(!std::fs::read_to_string(&md).unwrap().contains("Ada Vane"));
    }
}

#[cfg(test)]
mod project_presets_tests {
    use super::*;

    fn assert_byline(text: &str, format: crate::export::Format, title: &str, author: &str, scoped: bool) {
        use crate::export::Format;
        let escaped = crate::epub::xml_escape(author);
        match format {
            Format::Markdown => assert!(text.contains(&format!("#{} {title}\n\n<!-- byline -->\n{author}\n", if scoped { "" } else { "#" })), "{text}"),
            Format::Docx => assert!(text.contains(&format!(">{}</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val=\"StoryByline\"/><w:jc w:val=\"center\"/></w:pPr><w:r><w:t xml:space=\"preserve\">{escaped}</w:t>", crate::epub::xml_escape(title))), "{text}"),
            Format::Epub | Format::Pdf => {
                let class = if scoped && format == Format::Pdf { "proof-byline" } else { "story-byline" };
                let before = text.split(&format!("<p class=\"{class}\">{escaped}</p>")).next().unwrap();
                assert!(before.len() < text.len(), "missing standalone byline: {text}");
                let heading = &before[before.rfind("<h").unwrap()..];
                assert!(heading.contains(&format!(">{}</h", crate::epub::xml_escape(title))), "{heading}");
            }
        }
    }

    fn text_of(written: crate::export::Manuscript, format: crate::export::Format) -> String {
        match format {
            crate::export::Format::Epub => {
                crate::epub::reading_order(&crate::epub::read_zip(&written.bytes).unwrap())
                    .into_iter()
                    .map(|(_, body)| body)
                    .collect()
            }
            crate::export::Format::Docx => String::from_utf8(
                crate::epub::read_zip(&written.bytes)
                    .unwrap()
                    .into_iter()
                    .find(|(name, _)| name == "word/document.xml")
                    .unwrap()
                    .1,
            )
            .unwrap(),
            _ => String::from_utf8(written.bytes).unwrap(),
        }
    }

    #[test]
    fn a_story_author_that_is_another_pen_name_is_reported() {
        let dir = tempfile::tempdir().unwrap();
        let made = crate::projects::create_in_preset(dir.path(), "Collected tales", &crate::strings::Strings::english(), Some("collection")).unwrap();
        let path = Path::new(&made.path);
        let store = store::Store::open(path).unwrap();
        let story = store.items().unwrap().into_iter().find(|item| item.item_type == "chapter").unwrap();
        crate::collection::save(&store, &story.id, "The Harbour", "Bram Kell", None, story.rev).unwrap();
        drop(store);
        let vault = crate::identity::Vault {
            version: crate::identity::VAULT_VERSION,
            identities: vec![crate::identity::Identity {
                id: "other".into(),
                public: crate::identity::Public { name: "Bram Kell".into(), ..Default::default() },
                ..Default::default()
            }],
        };
        let format = crate::export::Format::Epub;
        let whole = preflight_of(path, "Collected tales", format, &vault).unwrap();
        assert!(whole.findings.iter().any(|f| f.surface == "story_author" && f.item_id.as_deref() == Some(story.id.as_str())), "{whole:?}");
        let (_, _, _, scoped, _, _) = render_scope_with(path, "Collected tales", format, &vault, crate::strings::Strings::english(), None, Some(&story.id)).unwrap();
        assert!(scoped.findings.iter().any(|f| f.surface == "story_author" && f.matched == "Bram Kell"), "{scoped:?}");
    }

    #[test]
    fn a_note_on_another_story_does_not_block_this_ones_export() {
        let dir = tempfile::tempdir().unwrap();
        let made = crate::projects::create_in_preset(dir.path(), "Collected tales", &crate::strings::Strings::english(), Some("collection")).unwrap();
        let path = Path::new(&made.path);
        let store = store::Store::open(path).unwrap();
        let first = store.items().unwrap().into_iter().find(|item| item.item_type == "chapter").unwrap();
        let scene = store.items().unwrap().into_iter().find(|item| item.parent_id.as_deref() == Some(&first.id)).unwrap();
        let second = store.item_create(None, "chapter", "The Weir").unwrap();
        let other = store.item_create(Some(&second.id), "scene", "Water").unwrap();
        let pen = |id: &str, name: &str| crate::identity::Identity {
            id: id.into(), public: crate::identity::Public { name: name.into(), ..Default::default() }, ..Default::default()
        };
        let vault = crate::identity::Vault { version: crate::identity::VAULT_VERSION, identities: vec![pen("ada", "Ada Vane"), pen("bram", "Bram Kell")] };
        crate::identity::set_pin(&store, Some(&crate::identity::pin_of(&vault.identities[0], 1))).unwrap();
        let render = |story: Option<&str>| render_scope_with(path, "Collected tales", crate::export::Format::Markdown, &vault, crate::strings::Strings::english(), None, story).map(|_| ());
        for (item, blocked) in [(Some(other.id.as_str()), false), (Some(scene.id.as_str()), true), (Some(first.id.as_str()), true), (None, true)] {
            let task = store.revision_task_create("Ask Bram Kell", item, None).unwrap();
            assert_eq!(render(Some(&first.id)).is_err(), blocked, "{item:?}");
            assert!(render(None).is_err());
            store.revision_task_delete(task).unwrap();
        }
        render(Some(&first.id)).unwrap();
    }

    #[test]
    fn collection_exports_scope_titles_bylines_contents_and_matter_in_every_format() {
        for multi_scene in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let made = crate::projects::create_in_preset(dir.path(), "Collected tales", &crate::strings::Strings::english(), Some("collection")).unwrap();
            let path = Path::new(&made.path);
            let store = store::Store::open(path).unwrap();
            let items = store.items().unwrap();
            let first = items.iter().find(|item| item.item_type == "chapter").unwrap();
            let first_scene = items.iter().find(|item| item.item_type == "scene").unwrap();
            crate::collection::save(&store, &first.id, "The Harbour", "Ada & Lane", Some("done"), first.rev).unwrap();
            let group = multi_scene.then(|| store.item_create(None, "part", "Other shores").unwrap());
            let second = store.item_create(group.as_ref().map(|item| item.id.as_str()), "chapter", "The Forest").unwrap();
            let second_scene = store.item_create(Some(&second.id), "scene", "Scene 1").unwrap();
            let front = store.item_create(None, store::FRONT_MATTER_TYPE, "Front matter").unwrap();
            let dedication = store.item_create(Some(&front.id), "matter", "Dedication").unwrap();
            let back = store.item_create(None, store::BACK_MATTER_TYPE, "Back matter").unwrap();
            let afterword = store.item_create(Some(&back.id), "matter", "Afterword").unwrap();
            for (id, text) in [(&first_scene.id, "Harbour words remain."), (&second_scene.id, "Forest words remain."), (&dedication.id, "For everybody."), (&afterword.id, "Until tomorrow.")] {
                store.flush(&[store::FlushEntry { item_id: id.clone(), body: crate::test_support::body(text), base_rev: store.load_doc(id).unwrap().rev, comments: None }]).unwrap();
            }
            if multi_scene {
                let extra = store.item_create(Some(&second.id), "scene", "The clearing").unwrap();
                store.flush(&[store::FlushEntry { item_id: extra.id, body: crate::test_support::body("Clearing."), base_rev: extra.doc_rev.unwrap(), comments: None }]).unwrap();
            }
            let pin = crate::identity::Pin { public: crate::identity::Public { name: "Book Author".into(), sort_name: "Author, Book".into(), ..Default::default() }, publishing: crate::identity::Publishing { imprint: "Collection Press".into(), rights: "Book rights".into() }, ..Default::default() };
            store.set_meta(crate::core_constants::PIN_KEY, &serde_json::to_string(&pin).unwrap()).unwrap();
            let snapshot = store.items().unwrap().into_iter().map(|item| (item.id, item.rev)).collect::<Vec<_>>();
            drop(store);
            for format in crate::export::Format::ALL {
                let (whole, _, words, report, _, _) = render_scope_with(path, "Collected tales", format, &crate::identity::Vault::default(), crate::strings::Strings::english(), None, None).unwrap();
                assert_eq!(words, if multi_scene { 11 } else { 10 });
                assert!(report.fields.iter().any(|field| field.at == "story-contents" && field.value == "Ada & Lane"));
                if format == crate::export::Format::Epub {
                    let zip = crate::epub::read_zip(&whole.bytes).unwrap();
                    let nav = String::from_utf8_lossy(&zip.iter().find(|(name, _)| name.ends_with("/nav.xhtml")).unwrap().1);
                    assert_eq!(nav.matches("<ol>").count(), 1, "{nav}");
                    assert!(!nav.contains("Other shores"), "{nav}");
                }
                // Read back, the generated page is not a chapter of the book.
                let back = match format {
                    crate::export::Format::Markdown => Some(crate::import::parse(whole.text(), "book")),
                    crate::export::Format::Docx => Some(crate::docx_import::parse(&whole.bytes, "book").unwrap().imported),
                    _ => None,
                };
                if let Some(back) = back {
                    assert_eq!(back.derived_contents.as_deref(), Some("Contents"), "{format:?}");
                    assert!(back.items.iter().all(|item| item.title != "Contents"), "{format:?}");
                    assert!(back.items.iter().all(|item| item.body.as_deref().is_none_or(|body| !body.contains("Ada"))), "{format:?}");
                    assert_eq!(back.bylines, 1, "{format:?}");
                }
                let whole = text_of(whole, format);
                for title in ["Collected tales", "The Harbour", "The Forest", "Dedication", "Afterword", "Harbour words remain.", "Forest words remain."] {
                    assert!(whole.contains(title), "{format:?}: missing {title}");
                }
                let byline = if format == crate::export::Format::Markdown { "The Harbour (Ada & Lane)" } else { "The Harbour (Ada &amp; Lane)" };
                // EPUB reading order includes the visible contents document.
                assert!(whole.contains(byline), "{format:?}: {whole}");
                assert_byline(&whole, format, "The Harbour", "Ada & Lane", false);
                for (id, title, author, prose, other) in [(&first.id, "The Harbour", "Ada & Lane", "Harbour words remain.", "Forest words remain."), (&second.id, "The Forest", "Book Author", "Forest words remain.", "Harbour words remain.")] {
                    let (written, _, count, preflight, _, _) = render_scope_with(path, "Collected tales", format, &crate::identity::Vault::default(), crate::strings::Strings::english(), None, Some(id)).unwrap();
                    assert_eq!(count, if multi_scene && id == &second.id { 4 } else { 3 });
                    assert!(preflight.fields.iter().any(|field| field.value == author), "{format:?}: {preflight:?}");
                    if format == crate::export::Format::Epub {
                        let zip = crate::epub::read_zip(&written.bytes).unwrap();
                        let opf = String::from_utf8_lossy(&zip.iter().find(|(name, _)| name == crate::epub::OPF_PATH).unwrap().1).to_string();
                        assert!(opf.contains(&format!("<dc:title>{title}</dc:title>")), "{opf}");
                        assert!(opf.contains(&crate::epub::xml_escape(author)), "{opf}");
                        assert_eq!(opf.contains("Collection Press"), id == &second.id, "{opf}");
                        assert_eq!(opf.contains("Author, Book"), id == &second.id, "{opf}");
                        let book_id = uuid::Uuid::parse_str(&store::Store::open_readonly(path).unwrap().book_id().unwrap().unwrap()).unwrap();
                        assert!(opf.contains(&format!("urn:garret:collection:{book_id}:story:{id}")), "{opf}");
                    }
                    let text = text_of(written, format);
                    assert_byline(&text, format, title, author, true);
                    assert!(text.contains(title) && text.contains(prose), "{format:?}: {text}");
                    for absent in ["Collected tales", "Dedication", "Afterword", other] { assert!(!text.contains(absent), "{format:?}: unexpected {absent}"); }
                    if !multi_scene || id == &first.id {
                        assert!(!text.contains("Scene 1"), "{format:?}: {text}");
                        assert!(!text.contains("## Contents") && !text.contains(">Contents</"), "{format:?}: {text}");
                    } else {
                        assert!(text.contains("The clearing"), "{format:?}: {text}");
                    }
                    if format == crate::export::Format::Docx {
                        assert!(!text.contains(">Contents</w:t>"), "scoped DOCX contents: {text}");
                    }
                }
            }
            let reader = store::Store::open_readonly(path).unwrap();
            assert_eq!(reader.items().unwrap().into_iter().map(|item| (item.id, item.rev)).collect::<Vec<_>>(), snapshot);
            let dest = dir.path().join("refused.md");
            assert!(export_scope_into_with(path, "Collected tales", &dest, Dest::New, crate::export::Format::Markdown, &crate::identity::Vault::default(), crate::strings::Strings::english(), Some(&first_scene.id), Ok).is_err());
            assert!(!dest.exists());
        }
    }

    #[test]
    fn a_page_and_an_unheaded_scene_read_back_apart() {
        for (chaptered, broken) in [(false, false), (true, false), (false, true)] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("draft.db");
            let store = store::Store::open(&path).unwrap();
            let chapter = chaptered.then(|| store.item_create(None, "chapter", "Chapter 1").unwrap());
            let scene = store.item_create(chapter.as_ref().map(|item| item.id.as_str()), "scene", "Scene 1").unwrap();
            let front = store.item_create(None, store::FRONT_MATTER_TYPE, "Front matter").unwrap();
            let page = store.item_create(Some(&front.id), "matter", "Dedication").unwrap();
            for (id, text) in [(&scene.id, "The story."), (&page.id, "For everybody.")] {
                store.flush(&[store::FlushEntry { item_id: id.clone(), body: crate::test_support::body(text), base_rev: store.load_doc(id).unwrap().rev, comments: None }]).unwrap();
            }
            drop(store);
            // A scene break takes the other Word writer.
            if broken {
                let body = r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"The story."}]},{"type":"scene_break"},{"type":"paragraph","content":[{"type":"text","text":"More."}]}]}"#;
                let conn = rusqlite::Connection::open(&path).unwrap();
                conn.execute("UPDATE doc SET body = ?1 WHERE item_id = ?2", [body, scene.id.as_str()]).unwrap();
                conn.pragma_update(None, "user_version", store::document_format::READ_SCHEMA_VERSION).unwrap();
            }
            for format in [crate::export::Format::Markdown, crate::export::Format::Docx] {
                let written = render_scope_with(&path, "Draft", format, &crate::identity::Vault::default(), crate::strings::Strings::english(), None, None).unwrap().0;
                let back = match format {
                    crate::export::Format::Markdown if broken => crate::markdown::parse(written.text(), "book", |_| Err("no pictures".into())).unwrap().imported,
                    crate::export::Format::Markdown => crate::import::parse(written.text(), "book"),
                    _ => crate::docx_import::parse(&written.bytes, "book").unwrap().imported,
                };
                let read: Vec<_> = back.items.iter().map(|item| (item.parent, item.title.as_str(), item.body.as_deref().is_some_and(|body| body.contains("The story.")))).collect();
                assert_eq!(read, [(None, "Dedication", false), (None, "", true)], "{format:?}");
            }
        }
    }

    #[test]
    fn a_story_reads_back_without_its_author_in_the_text() {
        let dir = tempfile::tempdir().unwrap();
        let made = crate::projects::create_in_preset(dir.path(), "Collected", &crate::strings::Strings::english(), Some("collection")).unwrap();
        let path = Path::new(&made.path);
        let store = store::Store::open(path).unwrap();
        let items = store.items().unwrap();
        let story = items.iter().find(|item| item.item_type == "chapter").unwrap();
        let scene = items.iter().find(|item| item.item_type == "scene").unwrap();
        crate::collection::save(&store, &story.id, "The Harbour", "Ada Lane", None, story.rev).unwrap();
        store.flush(&[store::FlushEntry { item_id: scene.id.clone(), body: crate::test_support::body("Boats."), base_rev: store.load_doc(&scene.id).unwrap().rev, comments: None }]).unwrap();
        for several in [false, true] {
            if several {
                let extra = store.item_create(Some(&story.id), "scene", "Later").unwrap();
                store.flush(&[store::FlushEntry { item_id: extra.id, body: crate::test_support::body("Night."), base_rev: extra.doc_rev.unwrap(), comments: None }]).unwrap();
            }
            for format in [crate::export::Format::Markdown, crate::export::Format::Docx] {
                let written = render_scope_with(path, "Collected", format, &crate::identity::Vault::default(), crate::strings::Strings::english(), None, Some(&story.id)).unwrap().0;
                let file = dir.path().join(if format == crate::export::Format::Docx { "story.docx" } else { "story.md" });
                std::fs::write(&file, &written.bytes).unwrap();
                let library = tempfile::tempdir().unwrap();
                let back = crate::import_path(library.path(), library.path(), &file, &crate::strings::Strings::english()).unwrap();
                assert_eq!(back.losses, crate::docx_import::Losses { bylines: 1, ..Default::default() });
                let read = store::Store::open_readonly(Path::new(&back.summary.path)).unwrap();
                assert_eq!(read.items().unwrap().len(), if several { 2 } else { 1 }, "{format:?}");
                assert!(read.documents().unwrap().values().all(|body| !body.contains("Ada")), "{format:?}");
            }
        }
    }

    #[test]
    fn collection_suppressed_headings_have_no_byline_and_scoped_scenes_are_not_openers() {
        let dir = tempfile::tempdir().unwrap();
        let made = crate::projects::create_in_preset(dir.path(), "Collected", &crate::strings::Strings::english(), Some("collection")).unwrap();
        let path = Path::new(&made.path);
        let store = store::Store::open(path).unwrap();
        let items = store.items().unwrap();
        let story = items.iter().find(|item| item.item_type == "chapter").unwrap();
        let scene = items.iter().find(|item| item.item_type == "scene").unwrap();
        crate::collection::save(&store, &story.id, "Story 1", "Ada Lane", None, story.rev).unwrap();
        let scoped = walk_scope(&store, Some(&story.id)).unwrap();
        assert!(!scoped.openings.styled.contains(&scene.id));
        for format in crate::export::Format::ALL {
            let (written, _, _, _, _, _) = render_scope_with(path, "Collected", format, &crate::identity::Vault::default(), crate::strings::Strings::english(), None, None).unwrap();
            assert!(!text_of(written, format).contains("Ada Lane"), "{format:?}: byline without its heading");
        }
        let section = store.item_create(Some(&story.id), "chapter", "Section").unwrap();
        assert!(walk_scope(&store, Some(&story.id)).unwrap().openings.styled.contains(&section.id));
    }

    #[test]
    fn a_page_beside_a_single_scene_keeps_its_default_title() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("draft.db");
        let store = store::Store::open(&path).unwrap();
        store.item_create(None, "scene", "Scene 2").unwrap();
        for (kind, title) in [(store::FRONT_MATTER_TYPE, "Scene 1"), (store::BACK_MATTER_TYPE, "Scene 3")] {
            let root = store.item_create(None, kind, "Section").unwrap();
            store.item_create(Some(&root.id), "scene", title).unwrap();
        }
        let walked = walk_of(&store).unwrap();
        assert!(walked.single_scene);
        let titles = |rows: &[(String, String, i64)]| rows.iter().map(|row| row.1.clone()).collect::<Vec<_>>();
        assert_eq!(titles(&walked.front), ["Scene 1"]);
        assert_eq!(titles(&walked.chapters), [""]);
        assert_eq!(titles(&walked.back), ["Scene 3"]);
    }

    #[test]
    fn project_presets_single_scene_keeps_custom_headings_through_container_chains() {
        for titles in [
            vec![("scene", "The Storm")],
            vec![("scene", "Chapter 1")],
            vec![("chapter", "Prologue"), ("scene", "Scene 1")],
            vec![
                ("part", "Part 1"),
                ("chapter", "Chapter 1"),
                ("scene", "Scene 1"),
            ],
            vec![
                ("part", "The coast"),
                ("chapter", "Prologue"),
                ("scene", "The Storm"),
            ],
            vec![
                ("part", "Teil 1"),
                ("chapter", "Kapitel 1"),
                ("scene", "Szene 1"),
            ],
            vec![("chapter", ""), ("scene", "")],
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("draft.db");
            let store = store::Store::open(&path).unwrap();
            let mut parent = None;
            for (kind, title) in &titles {
                parent = Some(
                    store
                        .item_create(parent.as_deref(), kind, title)
                        .unwrap()
                        .id,
                );
            }
            assert!(walk_of(&store).unwrap().single_scene);
            drop(store);
            for format in [
                crate::export::Format::Markdown,
                crate::export::Format::Epub,
                crate::export::Format::Docx,
                crate::export::Format::Pdf,
            ] {
                let (written, _, _, _, _, _) = render_project(
                    &path,
                    "Draft",
                    format,
                    &crate::identity::Vault::default(),
                    crate::strings::Strings::english(),
                )
                .unwrap();
                let text = text_of(written, format);
                for title in ["The Storm", "Prologue", "The coast", "Chapter 1"] {
                    let expected = titles.iter().any(|(kind, stored)| {
                        *stored == title && (*kind != "chapter" || title != "Chapter 1")
                    });
                    assert_eq!(text.contains(title), expected, "{format:?}: {text}");
                    if expected
                        && matches!(
                            format,
                            crate::export::Format::Epub | crate::export::Format::Pdf
                        )
                    {
                        assert!(text.contains(&format!(">{title}</h")), "{format:?}: {text}");
                    }
                }
                if titles.iter().all(|(_, title)| title.is_empty()) {
                    assert!(!(2..=6).any(|level| text.contains(&format!("></h{level}>"))), "{text}");
                    assert!(
                        !text
                            .lines()
                            .any(|line| line.starts_with('#') && line.chars().all(|c| c == '#')),
                        "{text}"
                    );
                    if format == crate::export::Format::Docx {
                        assert!(!text.contains("w:val=\"Heading"), "{text}");
                    }
                }
                for title in [
                    "Part 1",
                    "Chapter 1",
                    "Scene 1",
                    "Teil 1",
                    "Kapitel 1",
                    "Szene 1",
                ] {
                    let custom = titles.iter().any(|(kind, stored)| {
                        *stored == title && *kind == "scene" && title == "Chapter 1"
                    });
                    assert_eq!(text.contains(title), custom, "{format:?}: {text}");
                }
            }
        }
    }

    #[test]
    fn project_presets_added_sections_export_normally() {
        for kind in ["scene", "chapter"] {
            let dir = tempfile::tempdir().unwrap();
            let made = crate::projects::create_in_preset(
                dir.path(),
                "Draft",
                &crate::strings::Strings::english(),
                Some("short"),
            )
            .unwrap();
            let path = Path::new(&made.path);
            let store = store::Store::open(path).unwrap();
            store.item_create(None, kind, "Added section").unwrap();
            assert!(!walk_of(&store).unwrap().single_scene);
            drop(store);
            let (written, _, _, _, _, _) = render_project(
                path,
                "Draft",
                crate::export::Format::Markdown,
                &crate::identity::Vault::default(),
                crate::strings::Strings::english(),
            )
            .unwrap();
            let text = String::from_utf8(written.bytes).unwrap();
            assert!(text.contains("## Contents"));
            assert!(text.contains("Added section"));
            assert!(text.contains("Scene 1"));
        }
    }

    #[test]
    fn project_presets_single_scene_exports_keep_prose_and_matter_without_scaffolding() {
        for preset in [None, Some("short"), Some("nonfiction"), Some("collection")] {
            let dir = tempfile::tempdir().unwrap();
            let made = crate::projects::create_in_preset(
                dir.path(),
                "Draft",
                &crate::strings::Strings::english(),
                preset,
            )
            .unwrap();
            let path = Path::new(&made.path);
            let store = store::Store::open(path).unwrap();
            crate::design::write_chapter_style(
                &store,
                &crate::design::ChapterStyle {
                    glyph: Some(crate::design::GLYPHS[0].id.to_string()),
                    drop_cap: true,
                    ..Default::default()
                },
            )
            .unwrap();
            let scene = store
                .items()
                .unwrap()
                .into_iter()
                .find(|item| item.item_type == "scene")
                .unwrap();
            store
                .flush(&[store::FlushEntry {
                    item_id: scene.id.clone(),
                    body: crate::test_support::body("Story prose survives."),
                    base_rev: store.load_doc(&scene.id).unwrap().rev,
                    comments: None,
                }])
                .unwrap();
            let matter = store
                .item_create(None, store::FRONT_MATTER_TYPE, "Front matter")
                .unwrap();
            let dedication = store
                .item_create(Some(&matter.id), "matter", "Dedication")
                .unwrap();
            store
                .flush(&[store::FlushEntry {
                    item_id: dedication.id.clone(),
                    body: crate::test_support::body("For the reader."),
                    base_rev: store.load_doc(&dedication.id).unwrap().rev,
                    comments: None,
                }])
                .unwrap();
            let back = store
                .item_create(None, store::BACK_MATTER_TYPE, "Back matter")
                .unwrap();
            store
                .item_create(Some(&back.id), "matter", "Afterword")
                .unwrap();
            let walked = walk_of(&store).unwrap();
            let book = crate::export::Book {
                publication: None,
                single_scene: true,
                name: "Draft",
                contents_title: "Contents",
                front: &walked.front,
                chapters: &walked.chapters,
                back: &walked.back,
            };
            let entries = crate::export::contents_of(&book);
            assert_eq!(entries.len(), 2);
            assert!(entries.iter().any(|entry| entry.title == "Dedication"));
            assert!(entries.iter().any(|entry| entry.title == "Afterword"));
            drop(store);
            for format in [
                crate::export::Format::Markdown,
                crate::export::Format::Epub,
                crate::export::Format::Docx,
                crate::export::Format::Pdf,
            ] {
                let (written, _, _, _, _, _) = render_project(
                    path,
                    "Draft",
                    format,
                    &crate::identity::Vault::default(),
                    crate::strings::Strings::english(),
                )
                .unwrap();
                let text = match format {
                    crate::export::Format::Epub => {
                        let entries = crate::epub::read_zip(&written.bytes).unwrap();
                        let opf = entries
                            .iter()
                            .find(|(name, _)| name == crate::epub::OPF_PATH)
                            .unwrap();
                        assert!(!String::from_utf8_lossy(&opf.1).contains("<itemref idref=\"nav\""));
                        assert!(!crate::epub::reading_order(&entries).iter().any(|(name, _)| name.ends_with("/nav.xhtml")));
                        let nav = entries
                            .iter()
                            .find(|(name, _)| {
                                name == &format!("{}/{}", crate::epub::OEBPS, crate::epub::NAV_HREF)
                            })
                            .unwrap();
                        let nav = String::from_utf8_lossy(&nav.1);
                        assert!(
                            nav.contains("Dedication") && nav.contains("Afterword"),
                            "{nav}"
                        );
                        assert!(!nav.contains(">Contents</h"), "{nav}");
                        assert!(
                            !nav.contains("Scene 1") && !nav.contains("Chapter 1"),
                            "{nav}"
                        );
                        assert!(entries.iter().any(|(name, bytes)| name.ends_with(".css")
                            && String::from_utf8_lossy(bytes).contains(".opening::first-letter")));
                        crate::epub::reading_order(&entries)
                            .into_iter()
                            .map(|(_, body)| body)
                            .collect::<String>()
                    }
                    crate::export::Format::Docx => {
                        let entries = crate::epub::read_zip(&written.bytes).unwrap();
                        String::from_utf8(
                            entries
                                .into_iter()
                                .find(|(name, _)| name == "word/document.xml")
                                .unwrap()
                                .1,
                        )
                        .unwrap()
                    }
                    _ => String::from_utf8(written.bytes).unwrap(),
                };
                if matches!(
                    format,
                    crate::export::Format::Epub | crate::export::Format::Pdf
                ) {
                    assert_eq!(text.matches("<p class=\"opening\"").count(), 1, "{text}");
                    assert!(!text.contains("<p class=\"ornament\""), "{text}");
                }
                if format == crate::export::Format::Pdf {
                    assert!(
                        text.contains(
                            "class=\"opening\" data-proof-running=\"Draft\">Story prose survives."
                        ),
                        "{text}"
                    );
                    assert!(text.contains("p.opening::first-letter"), "{text}");
                }
                assert!(text.contains("Story prose survives."));
                assert!(text.contains("For the reader."));
                assert!(text.contains("Dedication"));
                assert!(!text.contains("Scene 1"));
                assert!(!text.contains("Chapter 1"));
                assert!(!text.contains("Story 1"));
                assert!(!text.contains(">Contents</h"));
                assert!(!text.contains("## Contents"));
            }
        }
    }
}

#[cfg(test)]
#[path = "export/format_golden.rs"]
mod format_golden;

#[cfg(test)]
#[path = "export/publication_tests.rs"]
mod publication_tests;

#[cfg(test)]
#[path = "export/xml_metadata_tests.rs"]
mod xml_metadata_tests;
