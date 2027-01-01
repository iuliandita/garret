use crate::store::knowledge;
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

const CHUNK_BYTES: usize = 64 * 1024;
pub const RESEARCH_SUFFIX: &str = ".research";

pub fn dir_for(project_db: &Path) -> PathBuf {
    let stem = project_db
        .file_stem()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "project".into());
    project_db
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(format!("{stem}{RESEARCH_SUFFIX}"))
}

fn hash_name(hash: &str) -> Result<&str, String> {
    if hash.len() != 64
        || !hash
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err("research hash is malformed".into());
    }
    Ok(hash)
}

pub fn path_for(project_db: &Path, hash: &str) -> Result<PathBuf, String> {
    Ok(dir_for(project_db).join(hash_name(hash)?))
}

pub fn private_dir(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if !meta.is_dir() || meta.file_type().is_symlink() {
                return Err("research directory is not a regular directory".into());
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::{MetadataExt, PermissionsExt};
                if meta.uid() != rustix::process::geteuid().as_raw()
                    || meta.permissions().mode() & 0o077 != 0
                {
                    return Err("research directory ownership or permissions are unsafe".into());
                }
            }
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            crate::private_fs::dir_builder().create(path).map_err(|e| e.to_string())?;
            Ok(())
        }
        Err(error) => Err(error.to_string()),
    }
}

fn regular_reader(path: &Path) -> Result<File, String> {
    crate::backup_bundle::open_regular_with_limit(path, knowledge::MAX_RESOURCE_BYTES)
        .map_err(|error| format!("research source {error}"))
}

fn digest_file(path: &Path, max: u64) -> Result<(u64, String), String> {
    let mut file = regular_reader(path)?;
    let mut digest = Sha256::new();
    let mut bytes = 0u64;
    let mut buffer = [0u8; CHUNK_BYTES];
    loop {
        let n = file.read(&mut buffer).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        bytes = bytes
            .checked_add(n as u64)
            .ok_or("research byte count overflow")?;
        if bytes > max {
            return Err("research file grew beyond its byte limit".into());
        }
        digest.update(&buffer[..n]);
    }
    Ok((bytes, crate::hex::encode(digest.finalize())))
}

pub fn verify_original(project_db: &Path, hash: &str, expected_bytes: u64) -> Result<(), String> {
    if expected_bytes > knowledge::MAX_RESOURCE_BYTES {
        return Err("research size exceeds its limit".into());
    }
    let path = path_for(project_db, hash)?;
    let (bytes, actual_hash) = digest_file(&path, knowledge::MAX_RESOURCE_BYTES)?;
    if bytes != expected_bytes || actual_hash != hash {
        return Err("research original is missing or differs from its inventory".into());
    }
    Ok(())
}

pub fn copy_checked(
    source: &Path,
    destination: &Path,
    expected: Option<(&str, u64)>,
) -> Result<u64, String> {
    let mut input = regular_reader(source)?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut output = options.open(destination).map_err(|e| e.to_string())?;
    let result = (|| {
        let mut digest = Sha256::new();
        let mut bytes = 0u64;
        let mut buffer = [0u8; CHUNK_BYTES];
        loop {
            let n = input.read(&mut buffer).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            bytes = bytes
                .checked_add(n as u64)
                .ok_or("research byte count overflow")?;
            if bytes > knowledge::MAX_RESOURCE_BYTES {
                return Err("research file grew beyond its byte limit".into());
            }
            output.write_all(&buffer[..n]).map_err(|e| e.to_string())?;
            digest.update(&buffer[..n]);
        }
        if let Some((hash, expected_bytes)) = expected {
            if bytes != expected_bytes || crate::hex::encode(digest.finalize()) != hash {
                return Err("research original differs from its recorded hash or size".into());
            }
        }
        output.sync_all().map_err(|e| e.to_string())?;
        Ok(bytes)
    })();
    drop(output);
    if result.is_err() {
        let _ = fs::remove_file(destination);
    }
    result
}

/// One import publishes at a time, so a refused one cannot remove an original
/// that another import of the same file has just recorded.
static PUBLISHING: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn unreferenced(project_db: &Path, hash: &str) -> bool {
    crate::validation::readonly_conn(project_db).is_ok_and(|conn| {
        conn.query_row(
            "SELECT count(*) FROM research_resource WHERE sha256=?1", [hash], |row| row.get::<_, i64>(0),
        ).is_ok_and(|count| count == 0)
    })
}

/// Explicit import only. The source is opened for reading and never renamed,
/// truncated or written. A failed operation removes only its own staging file.
pub fn import_copy(
    project_db: &Path,
    source: &Path,
    commit: impl FnOnce(&str, u64, &str) -> Result<knowledge::Resource, String>,
) -> Result<knowledge::Resource, String> {
    let original_name = source
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("research source has no usable filename")?;
    crate::private_fs::refuse_held(source)?;
    let dir = dir_for(project_db);
    private_dir(&dir)?;
    let stage = dir.join(format!(".import-{}.partial", uuid::Uuid::now_v7()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut staged = options.open(&stage).map_err(|e| e.to_string())?;
    let result = (|| {
        let mut from = regular_reader(source)?;
        let mut digest = Sha256::new();
        let mut bytes = 0u64;
        let mut buffer = [0u8; CHUNK_BYTES];
        loop {
            let n = from.read(&mut buffer).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            bytes = bytes
                .checked_add(n as u64)
                .ok_or("research byte count overflow")?;
            if bytes > knowledge::MAX_RESOURCE_BYTES {
                return Err("research file grew beyond its byte limit".into());
            }
            staged.write_all(&buffer[..n]).map_err(|e| e.to_string())?;
            digest.update(&buffer[..n]);
        }
        if bytes == 0 {
            return Err("empty research files are not imported".into());
        }
        staged.sync_all().map_err(|e| e.to_string())?;
        let hash = crate::hex::encode(digest.finalize());
        let destination = path_for(project_db, &hash)?;
        let _publishing = PUBLISHING.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let created = match fs::hard_link(&stage, &destination) {
            Ok(()) => true,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                verify_original(project_db, &hash, bytes)?;
                false
            }
            Err(error) => return Err(format!("research original could not be published: {error}")),
        };
        let committed = crate::backup_bundle::sync_directory(&dir)
            .and_then(|()| commit(original_name, bytes, &hash));
        // A refused import leaves nothing behind. The book itself has to say
        // that no entry names the file: a failed answer can follow a write.
        if committed.is_err() && created && unreferenced(project_db, &hash) {
            fs::remove_file(&destination).map_err(|error|
                format!("research import was refused, and its copy could not be removed: {error}"))?;
        }
        committed
    })();
    drop(staged);
    match fs::remove_file(&stage) {
        Ok(()) => result,
        Err(error) => Err(match result {
            Ok(_) => format!("research imported, but staging cleanup failed: {error}"),
            Err(original) => format!("{original}; research staging cleanup failed: {error}"),
        }),
    }
}

pub fn save_copy(
    project_db: &Path,
    hash: &str,
    bytes: u64,
    destination: &Path,
    publish: impl FnOnce(&Path, &Path) -> Result<(), String>,
) -> Result<(), String> {
    verify_original(project_db, hash, bytes)?;
    if fs::symlink_metadata(destination).is_ok() {
        return Err("research copy destination already exists".into());
    }
    let parent = destination
        .parent()
        .ok_or("research copy destination has no parent")?;
    let stage = parent.join(format!(".research-copy-{}.partial", uuid::Uuid::now_v7()));
    let result = (|| {
        let mut input = regular_reader(&path_for(project_db, hash)?)?;
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut output = options.open(&stage).map_err(|e| e.to_string())?;
        let mut digest = Sha256::new();
        let mut copied = 0u64;
        let mut buffer = [0u8; CHUNK_BYTES];
        loop {
            let n = input.read(&mut buffer).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            copied = copied
                .checked_add(n as u64)
                .ok_or("research copy size overflow")?;
            if copied > bytes {
                return Err("research original changed during copy".into());
            }
            digest.update(&buffer[..n]);
            output.write_all(&buffer[..n]).map_err(|e| e.to_string())?;
        }
        if copied != bytes || crate::hex::encode(digest.finalize()) != hash {
            return Err("research original changed during copy".into());
        }
        output.sync_all().map_err(|e| e.to_string())?;
        publish(&stage, destination)?;
        crate::backup_bundle::sync_directory(parent)
    })();
    let cleanup = fs::remove_file(&stage);
    match (result, cleanup) {
        (Ok(()), Ok(())) => Ok(()),
        (Ok(()), Err(e)) => Err(format!(
            "research copy saved, but staging cleanup failed: {e}"
        )),
        (Err(e), Ok(())) => Err(e),
        (Err(e), Err(cleanup)) => Err(format!("{e}; staging cleanup failed: {cleanup}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn research_reader_refuses_special_files_without_copying_them() {
        let root = tempfile::tempdir().unwrap();
        let fifo = root.path().join("fifo");
        rustix::fs::mkfifoat(rustix::fs::CWD, &fifo, rustix::fs::Mode::RUSR | rustix::fs::Mode::WUSR).unwrap();
        let destination = root.path().join("copy");
        assert!(copy_checked(&fifo, &destination, None).unwrap_err().contains("not a regular file"));
        assert!(!destination.exists());
        let regular = root.path().join("regular");
        fs::write(&regular, b"original").unwrap();
        copy_checked(&regular, &destination, None).unwrap();
        assert_eq!(fs::read(&destination).unwrap(), b"original");
    }

    #[test]
    fn a_refused_import_leaves_no_copy_unless_the_book_names_it() {
        let root = tempfile::tempdir().unwrap();
        let db = root.path().join("book.db");
        let store = crate::store::Store::open(&db).unwrap();
        let source = root.path().join("notes.txt");
        fs::write(&source, b"field notes").unwrap();
        let add = |title: &str, name: &str, bytes: u64, hash: &str|
            store.research_resource_add(title, name, "text/plain", bytes, hash, "", "");
        let originals = || fs::read_dir(dir_for(&db)).unwrap().count();

        import_copy(&db, &source, |name, bytes, hash| add("", name, bytes, hash)).unwrap_err();
        assert_eq!(originals(), 0);
        // The write landed and only its answer was lost.
        import_copy(&db, &source, |name, bytes, hash| {
            add("Notes", name, bytes, hash)?;
            Err("could not be read back".into())
        }).unwrap_err();
        assert_eq!(originals(), 1);
        import_copy(&db, &source, |name, bytes, hash| add("", name, bytes, hash)).unwrap_err();
        assert_eq!(originals(), 1);
    }

    #[test]
    fn late_publication_refusal_keeps_destination_absent_and_cleans_stage() {
        let root = tempfile::tempdir().unwrap();
        let db = root.path().join("book.db");
        let original = b"field notes";
        let hash = crate::hex::encode(Sha256::digest(original));
        private_dir(&dir_for(&db)).unwrap();
        fs::write(path_for(&db, &hash).unwrap(), original).unwrap();
        let destination = root.path().join("exported.txt");
        let error = save_copy(
            &db,
            &hash,
            original.len() as u64,
            &destination,
            |stage, _| {
                assert!(stage.exists());
                Err("book switched before publication".into())
            },
        )
        .unwrap_err();
        assert!(error.contains("book switched"));
        assert!(!destination.exists());
        assert!(!fs::read_dir(root.path()).unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .contains(".partial")));
    }
}
