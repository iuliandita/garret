use std::fs::{DirBuilder, Metadata, OpenOptions};
use std::path::Path;

/// `FILE_FLAG_OPEN_REPARSE_POINT`: open a link itself, so its metadata can be refused.
#[cfg(windows)]
pub(crate) const OPEN_REPARSE_POINT: u32 = 0x0020_0000;

/// Whether this entry is a Windows reparse point: a symlink, a junction, or one
/// of the kinds `is_symlink` does not report. Always false elsewhere.
pub(crate) fn is_reparse_point(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x0000_0400 != 0
    }
    #[cfg(not(windows))]
    {
        let _ = meta;
        false
    }
}

pub(crate) fn dir_builder() -> DirBuilder {
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
}

/// Existing directories retain their permissions.
pub(crate) fn create_dir_all(path: &Path) -> std::io::Result<()> {
    dir_builder().recursive(true).create(path)
}

pub(crate) fn file_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

#[cfg(unix)]
pub(crate) fn id_of(metadata: &std::fs::Metadata) -> (u64, u64) {
    use std::os::unix::fs::MetadataExt;
    (metadata.dev(), metadata.ino())
}

/// Which file `path` names, without opening it. Nothing on Windows, where an
/// open database cannot be replaced.
pub(crate) fn file_id(path: &Path) -> Option<(u64, u64)> {
    #[cfg(unix)]
    return std::fs::metadata(path).ok().map(|metadata| id_of(&metadata));
    #[cfg(not(unix))]
    {
        let _ = path;
        None
    }
}

/// The databases this process has open, and how many times each.
static HELD: std::sync::Mutex<std::collections::BTreeMap<(u64, u64), usize>> =
    std::sync::Mutex::new(std::collections::BTreeMap::new());

/// One open database, for as long as it is open.
#[derive(Debug)]
pub(crate) struct Held((u64, u64));

impl Held {
    pub(crate) fn of(path: &Path) -> Option<Held> {
        let id = file_id(path)?;
        *HELD.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).entry(id).or_default() += 1;
        Some(Held(id))
    }

    pub(crate) fn id(&self) -> (u64, u64) {
        self.0
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        let mut held = HELD.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(count) = held.get_mut(&self.0) {
            *count -= 1;
            if *count == 0 {
                held.remove(&self.0);
            }
        }
    }
}

/// Refuse a file the writer picked when it is a database this process has open,
/// under whatever name, or one of its logs. Closing such a file after reading it
/// gives up every lock SQLite holds on it, and another program could then write
/// into the open book.
pub(crate) fn refuse_held(path: &Path) -> Result<(), String> {
    let is_held = |path: &Path| file_id(path)
        .is_some_and(|id| HELD.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).contains_key(&id));
    let mut database = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let base = database.file_name().and_then(|name| name.to_str())
        .and_then(|name| ["-wal", "-shm", "-journal"].iter().find_map(|log| name.strip_suffix(log)))
        .map(str::to_string);
    if let Some(base) = base {
        database.set_file_name(base);
    }
    // Its own name first: a book can be linked under one that looks like a log.
    if is_held(path) || is_held(&database) {
        return Err(format!("{}: this is the file of a book that is open; choose another file", path.display()));
    }
    Ok(())
}

/// Claim a new SQLite file before SQLite creates its journal and shared memory.
#[cfg(unix)]
pub(crate) fn prepare_database(path: &Path) -> std::io::Result<()> {
    match file_options().write(true).create_new(true).open(path) {
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(error),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::refuse_held;

    #[test]
    fn an_open_database_is_refused_under_every_name_until_it_closes() {
        let root = tempfile::tempdir().unwrap();
        let book = root.path().join("book.db");
        let store = crate::store::Store::open(&book).unwrap();
        store.item_create(None, "scene", "One").unwrap();
        let (hard, soft, other) = (root.path().join("hard.docx"), root.path().join("soft.png"), root.path().join("other.db"));
        std::fs::hard_link(&book, &hard).unwrap();
        std::fs::hard_link(&book, root.path().join("linked-journal")).unwrap();
        std::os::unix::fs::symlink(&book, &soft).unwrap();
        std::fs::copy(&book, &other).unwrap();
        let names = [book.clone(), hard.clone(), soft, root.path().join("linked-journal"), root.path().join("book.db-wal"), root.path().join("book.db-shm")];
        for name in &names { assert!(refuse_held(name).unwrap_err().contains("is open"), "{}", name.display()); }
        refuse_held(&other).unwrap();

        // Every way in refuses it before the file is opened.
        let commit = |_: &str, _: u64, _: &str| -> Result<crate::store::knowledge::Resource, String> { unreachable!() };
        assert!(crate::research::import_copy(&book, &hard, commit).unwrap_err().contains("is open"));
        assert!(crate::encrypted_archive::key_from_path(&hard).err().unwrap().contains("is open"));
        assert!(crate::pictures::attach(root.path(), &hard).is_err_and(|error| error.to_string().contains("is open")));

        let second = crate::store::Store::open_readonly(&book).unwrap();
        drop(store);
        assert!(refuse_held(&hard).is_err());
        drop(second);
        for name in &names { refuse_held(name).unwrap(); }
    }
}
