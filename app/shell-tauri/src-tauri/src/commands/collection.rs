use crate::{
    collection, locked, mirrored_change, open_project, with_outline_generation, MirrorDirty, StoreState,
};
use tauri::State;

#[command_boundary::command]
pub(crate) fn story_get(
    state: State<'_, StoreState>,
    generation: u64,
    id: String,
) -> Result<collection::Story, String> {
    let guard = locked(&state);
    let project = open_project(&guard)?;
    if project.generation != generation {
        return Err("the open book changed".into());
    }
    collection::story(&project.store, &id)
}

#[command_boundary::command]
pub(crate) fn story_save(
    window: tauri::Window,
    state: State<'_, StoreState>,
    dirty: State<'_, MirrorDirty>,
    generation: u64,
    id: String,
    title: String,
    author: String,
    status: Option<String>,
    base_rev: i64,
) -> Result<(), String> {
    mirrored_change(&window, &state, &dirty, |project| {
        with_outline_generation(project, generation, |project| {
            collection::save(&project.store, &id, &title, &author, status.as_deref(), base_rev)
        })
    })
}
