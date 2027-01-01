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

/// Claim a new SQLite file before SQLite creates its journal and shared memory.
#[cfg(unix)]
pub(crate) fn prepare_database(path: &Path) -> std::io::Result<()> {
    match file_options().write(true).create_new(true).open(path) {
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(error),
    }
}
