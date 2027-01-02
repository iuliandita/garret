//! The sample book: public-domain chapters with their planning filled in, so
//! a writer can look around before writing anything. It is an ordinary book in
//! the library folder, with a mark that lets it be found, left out of totals
//! and removed.
use crate::{locked, projects, DataHome, ExplicitProject, Library, StoreState};
use crate::store::{seed, Store};
use std::{fs, path::{Path, PathBuf}, sync::atomic::Ordering};
use tauri::State;

/// Holds the digest of the book as it was made.
const KEY: &str = "sample.contents";
const NAME: &str = "Alice's Adventures in Wonderland (sample)";
const SOURCE_NOTE: &str = "sc-000012";

macro_rules! fixture {
    ($name:literal) => { include_str!(concat!("../../../../fixtures/classics/alice/", $name)) };
}

/// The repository's own source note describes files an installed copy does not
/// have, so the sample says where its text comes from in its own words.
fn scenes() -> String {
    let note = serde_json::json!({ "id": SOURCE_NOTE, "blocks": [
        { "text": "The story is by Lewis Carroll, from Alice's Adventures in Wonderland (1865), and is in the public domain. This sample holds the first three chapters." },
        { "text": "The synopses, cast, notes, timeline, planned scene and revision tasks were added for garret. Change or delete anything you like; Remove the sample in the library menu deletes the whole book." },
    ] });
    let own = format!("{{\"id\":\"{SOURCE_NOTE}\"");
    let mut lines: Vec<&str> = fixture!("scenes.ndjson").lines().filter(|line| !line.starts_with(&own)).collect();
    let note = note.to_string();
    lines.push(&note);
    lines.join("\n")
}

fn fill(store: &Store) -> Result<(), String> {
    let text = |error: crate::store::StoreError| error.to_string();
    seed::seed_store(store, |name| match name {
        "project.json" => Some(fixture!("project.json").into()),
        "scenes.ndjson" => Some(scenes()),
        "cast.ndjson" => Some(fixture!("cast.ndjson").into()),
        "synopses.ndjson" => Some(fixture!("synopses.ndjson").into()),
        "appearances.ndjson" => Some(fixture!("appearances.ndjson").into()),
        "timelines.ndjson" => Some(fixture!("timelines.ndjson").into()),
        _ => None,
    }).map_err(text)?;

    let chapter = store.item_create(Some("sc-000000"), "chapter", "Chapter IV. The Rabbit Sends in a Little Bill").map_err(text)?;
    let planned = store.item_create(Some(&chapter.id), "scene", "The Rabbit Sends in a Little Bill").map_err(text)?;
    store.synopsis_set(&planned.id, "Not written yet. The Rabbit takes Alice for his housemaid and sends her to his house for gloves and a fan. She drinks from another bottle and grows until she fills the room.").map_err(text)?;

    let pass = store.revision_pass_create("Continuity read", Some("Sizes, objects and who is present, before the next chapter.")).map_err(text)?;
    for (task, scene) in [
        ("Follow the golden key: where is it each time Alice changes size?", "sc-000002"),
        ("The Rabbit drops his gloves and fan. Say where they end up before Chapter IV needs them.", "sc-000004"),
        ("Is every bird in the race already in the pool the chapter before?", "sc-000006"),
    ] {
        store.revision_task_create(task, Some(scene), Some(pass)).map_err(text)?;
    }
    store.set_meta(KEY, &contents(store)?).map_err(text)
}

/// What garret itself writes while a book is merely open.
fn housekeeping(table: &str, key: Option<&str>) -> bool {
    match key {
        None => table.starts_with("analytics_"),
        Some(key) => matches!(key, KEY | "book_id" | "book_identity_origin" | "day" | projects::DAY_BASELINE_KEY)
            || ["time_", "analytics_", "source_words"].iter().any(|prefix| key.starts_with(prefix)),
    }
}

/// A table or key this does not know counts, so a doubtful book is asked
/// about and never just deleted.
fn contents(store: &Store) -> Result<String, String> {
    store.contents_digest(housekeeping).map_err(|error| error.to_string())
}

/// Only a book garret keeps in its own library folder: once the writer moves
/// the sample to a folder of theirs, it is a book like any other.
pub(crate) fn is_sample(library: &Path, path: &Path, store: &Store) -> bool {
    projects::in_library(library, path) && matches!(store.get_meta(KEY), Ok(Some(_)))
}

fn beside(path: &Path) -> [PathBuf; 2] {
    [crate::pictures::dir_for(path), crate::research::dir_for(path)]
}

fn edited(path: &Path, store: &Store) -> Result<bool, String> {
    let made = store.get_meta(KEY).map_err(|error| error.to_string())?;
    let added = beside(path).iter().any(|dir| fs::read_dir(dir).is_ok_and(|mut entries| entries.next().is_some()));
    Ok(added || made != Some(contents(store)?))
}

fn open_sample(library: &Path, path: &Path) -> Result<Store, String> {
    let failed = |error: &dyn std::fmt::Display| format!("{}: {error}", path.display());
    let store = Store::open_readonly(path).map_err(|error| failed(&error))?;
    if is_sample(library, path, &store) { Ok(store) } else { Err(failed(&"not the sample book")) }
}

/// The sample already in the library, or a new one.
fn find_or_make(library: &Path) -> Result<projects::ProjectSummary, String> {
    if let Some(path) = projects::databases(library).into_iter().find(|path| open_sample(library, path).is_ok()) {
        return Ok(projects::summarize(&path));
    }
    projects::create_filled(library, NAME, fill)
}

fn delete(path: &Path) -> Result<(), String> {
    let result = match fs::symlink_metadata(path) {
        Ok(found) if found.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(error) => Err(error),
    };
    match result {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(format!("{}: {error}", path.display())),
        _ => Ok(()),
    }
}

/// The closed sample and all garret kept for it. Exports, the readable folder
/// and archives are files the writer asked for, so they stay.
fn erase(data_home: &Path, path: &Path, book_id: Option<&str>) -> Result<(), String> {
    // First, so a file that cannot be deleted leaves the book whole.
    delete(path)?;
    let recovery = book_id.and_then(|id| {
        let settings = projects::read_settings(data_home);
        crate::protection::key_for(&settings, id, crate::protection::Surface::Recovery).ok()
    }).map(|key| projects::recovery_dir(data_home, &key));
    let mut left: Vec<PathBuf> = ["db-wal", "db-shm"].iter().map(|end| path.with_extension(end)).collect();
    left.extend(beside(path));
    if let Some(entries) = recovery.as_ref().and_then(|dir| fs::read_dir(dir).ok()) {
        left.extend(entries.flatten().filter(|entry| entry.file_name() != "archives").map(|entry| entry.path()));
    }
    let mut errors: Vec<String> = left.iter().filter_map(|path| delete(path).err()).collect();
    if let Some(dir) = recovery {
        // Only when empty: what is left in it is the writer's.
        let _ = fs::remove_dir(dir.join("archives"));
        let _ = fs::remove_dir(dir);
    }
    errors.extend(projects::drop_book(data_home, path, book_id).err());
    if let Some(id) = book_id {
        errors.extend(super::writing_place::forget(data_home, id).err());
    }
    if errors.is_empty() { Ok(()) } else { Err(errors.join("; ")) }
}

/// Makes the sample unless it is there, and leaves opening it to the page.
#[command_boundary::command]
pub(crate) fn sample_get(library: State<'_, Library>) -> Result<projects::ProjectSummary, String> {
    find_or_make(&library.0)
}

#[command_boundary::command]
pub(crate) fn sample_edited(library: State<'_, Library>, path: String) -> Result<bool, String> {
    let path = PathBuf::from(path);
    edited(&path, &open_sample(&library.0, &path)?)
}

#[command_boundary::command]
pub(crate) fn sample_remove(
    app: tauri::AppHandle,
    library: State<'_, Library>,
    data_home: State<'_, DataHome>,
    state: State<'_, StoreState>,
    explicit: State<'_, ExplicitProject>,
    passing: State<'_, crate::MirrorPassing>,
    dirty: State<'_, crate::MirrorDirty>,
    strings: State<'_, crate::HostStrings>,
    path: String,
    discard_edits: bool,
) -> Result<(), String> {
    let path = PathBuf::from(path);
    if explicit.0.as_deref() == Some(&path) {
        return Err(format!("{}: this book was opened by path, so it is not removed here", path.display()));
    }
    let _mirror = passing.0.lock().map_err(|_| "the readable folder is busy")?;
    let _recovery = crate::recovery::PASSING.lock().map_err(|_| "recovery is busy")?;
    let mut guard = locked(&state);
    let store = open_sample(&library.0, &path)?;
    if !discard_edits && edited(&path, &store)? {
        return Err(format!("{}: the sample has changes", path.display()));
    }
    let book_id = store.book_id().map_err(|error| error.to_string())?;
    drop(store);
    if guard.as_ref().is_some_and(|open| open.path == path || projects::physical_same_file(&open.path, &path).unwrap_or(false)) {
        *guard = None;
        dirty.0.store(false, Ordering::Relaxed);
        dirty.1.store(false, Ordering::Relaxed);
        crate::set_window_title(&app, &strings.0.t("library"));
    }
    erase(&data_home.0, &path, book_id.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_sample_shows_what_a_planned_book_holds_and_is_made_once() {
        let home = tempfile::tempdir().unwrap();
        let library = projects::library_dir(home.path());
        let made = find_or_make(&library).unwrap();
        assert_eq!(made.name, NAME);
        assert_eq!(find_or_make(&library).unwrap().path, made.path);
        assert_eq!(projects::databases(&library).len(), 1);

        let path = PathBuf::from(&made.path);
        let store = open_sample(&library, &path).unwrap();
        let items = store.items().unwrap();
        let count = |kind: &str| items.iter().filter(|item| item.item_type == kind).count();
        assert_eq!((count("chapter"), count("scene"), count("note"), count("timeline")), (4, 4, 5, 1));
        let read = |sql: &str| store.read_view().unwrap().query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap();
        assert!(read("SELECT count(*) FROM cast_member") > 10);
        assert_eq!(read("SELECT count(*) FROM revision_task WHERE pass_id IS NOT NULL"), 3);
        assert_eq!(read("SELECT count(*) FROM doc WHERE body LIKE '%Gutenberg%' OR body LIKE '%source.txt%'"), 0);
    }

    #[test]
    fn only_a_changed_sample_counts_as_edited() {
        let home = tempfile::tempdir().unwrap();
        let library = projects::library_dir(home.path());
        let path = PathBuf::from(find_or_make(&library).unwrap().path);
        let writing = || projects::open_existing_for_writing(&path).unwrap();
        let store = writing();
        for key in ["day", "time_minutes", "source_words", "analytics_recording_enabled"] {
            store.set_meta(key, "1").unwrap();
        }
        store.ensure_starter_structure(&crate::strings::Strings::english()).unwrap();
        assert!(!edited(&path, &store).unwrap());

        store.synopsis_set("sc-000002", "Changed.").unwrap();
        assert!(edited(&path, &store).unwrap());
        drop(store);
        erase(home.path(), &path, None).unwrap();

        let path = PathBuf::from(find_or_make(&library).unwrap().path);
        let store = writing();
        assert!(!edited(&path, &store).unwrap());
        store.set_meta("a key from a later version", "1").unwrap();
        assert!(edited(&path, &store).unwrap());
    }

    #[test]
    fn removal_takes_the_sample_and_leaves_other_books_and_archives() {
        let home = tempfile::tempdir().unwrap();
        let library = projects::library_dir(home.path());
        let other = PathBuf::from(projects::create(&library, "Mine").unwrap().path);
        let path = PathBuf::from(find_or_make(&library).unwrap().path);
        let store = projects::open_existing_for_writing(&path).unwrap();
        let id = store.book_id().unwrap().unwrap();
        drop(store);
        projects::remember_open(home.path(), false, &other, 1);
        projects::remember_open(home.path(), false, &path, 2);
        let recovery = projects::recovery_dir(home.path(), &format!("by-id/{id}"));
        fs::create_dir_all(recovery.join("archives")).unwrap();
        fs::write(recovery.join("manifest.json"), "{}").unwrap();
        fs::write(recovery.join("archives/kept.zip"), "x").unwrap();
        fs::create_dir_all(crate::pictures::dir_for(&path)).unwrap();

        assert!(open_sample(&library, &other).is_err());
        erase(home.path(), &path, Some(&id)).unwrap();

        assert_eq!(projects::databases(&library), vec![other.clone()]);
        assert!(!crate::pictures::dir_for(&path).exists());
        assert!(!recovery.join("manifest.json").exists());
        assert!(recovery.join("archives/kept.zip").exists());
        let settings = projects::read_settings(home.path());
        assert_eq!(settings.last_project, None);
        assert_eq!(settings.recent.iter().map(|recent| PathBuf::from(&recent.path)).collect::<Vec<_>>(), vec![other]);
    }
}
