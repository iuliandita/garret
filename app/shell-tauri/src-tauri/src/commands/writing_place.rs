//! Where the writer stopped in each book, for the next time it opens. Kept on
//! this device beside the settings, never in the book, and only as ids and
//! positions.
use crate::{locked, projects, DataHome, StoreState};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, fs, path::{Path, PathBuf}, sync::Mutex};
use tauri::State;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub(crate) struct WritingPlace {
    scene: String,
    from: u32,
    to: u32,
    /// The figure or note that was selected, rather than text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    atom: Option<String>,
    /// How far down the page the caret was, as a share of its height.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    height: Option<f64>,
}

static WRITING: Mutex<()> = Mutex::new(());

fn path(data_home: &Path) -> PathBuf {
    projects::settings_path(data_home).with_file_name("writing-places.json")
}

/// Each book on its own: one entry this build cannot read costs only itself.
fn read_all(data_home: &Path) -> BTreeMap<String, serde_json::Value> {
    fs::read(path(data_home)).ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn read(data_home: &Path, book_id: &str) -> Option<WritingPlace> {
    serde_json::from_value(read_all(data_home).remove(book_id)?).ok()
}

fn write(data_home: &Path, book_id: &str, place: &WritingPlace) -> Result<(), String> {
    let place = serde_json::to_value(place).map_err(|e| e.to_string())?;
    change(data_home, |places| { places.insert(book_id.into(), place); })
}

/// For a book that is gone.
pub(crate) fn forget(data_home: &Path, book_id: &str) -> Result<(), String> {
    if !read_all(data_home).contains_key(book_id) { return Ok(()); }
    change(data_home, |places| { places.remove(book_id); })
}

fn change(data_home: &Path, edit: impl FnOnce(&mut BTreeMap<String, serde_json::Value>)) -> Result<(), String> {
    let _one_at_a_time = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut places = read_all(data_home);
    edit(&mut places);
    let path = path(data_home);
    let failed = |e: std::io::Error| format!("cannot write {}: {e}", path.display());
    if let Some(dir) = path.parent() {
        crate::private_fs::create_dir_all(dir).map_err(failed)?;
    }
    // Not synced: losing the place to a power cut costs one scroll.
    let tmp = path.with_extension("json.tmp");
    let file = crate::private_fs::file_options().write(true).create(true).truncate(true).open(&tmp).map_err(failed)?;
    serde_json::to_writer(file, &places).map_err(|e| failed(e.into()))?;
    fs::rename(&tmp, &path).map_err(failed)
}

fn open_book(state: &State<'_, StoreState>, generation: u64) -> Option<String> {
    locked(state).as_ref().filter(|project| project.generation == generation).map(|project| project.book_id.clone())
}

#[command_boundary::command]
pub(crate) fn writing_place(state: State<'_, StoreState>, home: State<'_, DataHome>, generation: u64) -> Option<WritingPlace> {
    read(&home.0, &open_book(&state, generation)?)
}

#[command_boundary::command]
pub(crate) fn writing_place_set(
    state: State<'_, StoreState>,
    home: State<'_, DataHome>,
    generation: u64,
    place: WritingPlace,
) -> Result<(), String> {
    let book_id = open_book(&state, generation).ok_or("this place belongs to another book")?;
    write(&home.0, &book_id, &place)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_book_keeps_its_own_place_and_a_damaged_one_costs_only_itself() {
        let home = tempfile::tempdir().unwrap();
        let place = |scene: &str| WritingPlace { scene: scene.into(), from: 4, to: 9, atom: None, height: Some(0.25) };
        assert_eq!(read(home.path(), "a"), None);
        write(home.path(), "a", &place("one")).unwrap();
        write(home.path(), "b", &place("two")).unwrap();
        write(home.path(), "a", &place("three")).unwrap();
        assert_eq!(read(home.path(), "a"), Some(place("three")));
        assert_eq!(read(home.path(), "b"), Some(place("two")));
        write(home.path(), "c", &place("four")).unwrap();
        forget(home.path(), "c").unwrap();
        assert_eq!(read(home.path(), "c"), None);

        let mut all = read_all(home.path());
        all.insert("a".into(), serde_json::json!({ "scene": 7 }));
        fs::write(path(home.path()), serde_json::to_vec(&all).unwrap()).unwrap();
        assert_eq!(read(home.path(), "a"), None);
        assert_eq!(read(home.path(), "b"), Some(place("two")));

        fs::write(path(home.path()), "{").unwrap();
        assert_eq!(read(home.path(), "b"), None);
        write(home.path(), "b", &place("two")).unwrap();
        assert_eq!(read(home.path(), "b"), Some(place("two")));
    }
}
