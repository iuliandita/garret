//! Shows the open book in the system's file manager. The page names no path.
use crate::{locked, open_project, StoreState};
use std::path::Path;
use tauri::State;

#[command_boundary::command]
pub(crate) async fn project_show_in_files(state: State<'_, StoreState>) -> Result<(), String> {
    let path = open_project(&locked(&state))?.path.clone();
    // Or a file manager that opens the folder anyway would seem to say the
    // book is in it.
    std::fs::metadata(&path).map_err(|error| format!("{}: {error}", path.display()))?;
    show(&path).map_err(|error| format!("{}: {error}", path.display()))
}

#[cfg(target_os = "linux")]
fn show(path: &Path) -> Result<(), String> {
    use gtk::{gio, glib};
    use gio::prelude::*;
    let uri = |path: &Path| gio::File::for_path(path).uri().to_string();
    // Selects the file. Not every desktop has the service.
    let selected = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE).and_then(|bus| {
        bus.call_sync(
            Some("org.freedesktop.FileManager1"), "/org/freedesktop/FileManager1", "org.freedesktop.FileManager1", "ShowItems",
            Some(&(vec![uri(path)], "").to_variant()), None, gio::DBusCallFlags::NONE, 3000, gio::Cancellable::NONE,
        )
    });
    if selected.is_ok() { return Ok(()); }
    let folder = path.parent().ok_or("the book has no folder")?;
    gio::AppInfo::launch_default_for_uri(&uri(folder), None::<&gio::AppLaunchContext>).map_err(|error: glib::Error| error.to_string())
}

#[cfg(target_os = "macos")]
fn show(path: &Path) -> Result<(), String> {
    let status = std::process::Command::new("/usr/bin/open").arg("-R").arg(path).status().map_err(|error| error.to_string())?;
    if status.success() { Ok(()) } else { Err("the folder could not be shown".into()) }
}

#[cfg(windows)]
fn show(path: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let windows = std::env::var_os("SystemRoot").ok_or("the Windows folder is not known")?;
    let mut select = std::ffi::OsString::from("/select,\"");
    select.push(path);
    select.push("\"");
    // Its exit code says nothing: it is 1 when the folder did open.
    std::process::Command::new(Path::new(&windows).join("explorer.exe")).raw_arg(select).spawn().map(drop).map_err(|error| error.to_string())
}
