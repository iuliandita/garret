use crate::store::{self, source_words::FlushAttribution};

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) fn is_canonical_uuid(value: &str) -> bool {
    uuid::Uuid::parse_str(value).is_ok_and(|id| id.to_string() == value)
}

/// Android app policy forbids hard links. Publish by an atomic no-replace
/// rename; a collision leaves both the existing book and stage untouched.
#[cfg(any(target_os = "android", target_os = "linux"))]
pub fn move_new(from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
    rustix::fs::renameat_with(
        rustix::fs::CWD,
        from,
        rustix::fs::CWD,
        to,
        rustix::fs::RenameFlags::NOREPLACE,
    )
    .map_err(Into::into)
}

/// A mobile save uses the same transaction and post-commit history rule as the
/// desktop host. A stale page is rejected before any store write.
pub fn flush(
    store: &store::Store,
    opened_generation: u64,
    claimed_generation: u64,
    entries: &[store::FlushEntry],
    attribution: &[FlushAttribution],
) -> Result<Vec<store::FlushAck>, String> {
    flush_edited(store, opened_generation, claimed_generation, entries, attribution, &store::FlushEdits::new())
}

pub fn flush_edited(
    store: &store::Store,
    opened_generation: u64,
    claimed_generation: u64,
    entries: &[store::FlushEntry],
    attribution: &[FlushAttribution],
    edits: &store::FlushEdits,
) -> Result<Vec<store::FlushAck>, String> {
    if opened_generation != claimed_generation {
        return Err("this request belongs to an older book session".into());
    }
    store.validate_reader_saves(entries).map_err(|error| error.to_string())?;
    // Read before the save, because afterwards the text it replaced is gone.
    let replaced = store.unkept_text(entries);
    let acks = store
        .flush_edited(entries, attribution, None, false, edits)
        .map_err(|error| error.to_string())?;
    if let Err(error) = replaced.and_then(|texts| store.keep_replaced(&texts)) {
        eprintln!("history: could not keep the replaced text: {error}");
    }
    if let Err(error) = store.record_versions(entries) {
        eprintln!("history: could not record a version: {error}");
    }
    Ok(acks)
}

/// Check raw metadata before any writable open or migration. Unknown layouts
/// must stay closed even when a newer desktop build treats them leniently.
pub fn supported(store: &store::Store) -> Result<(), String> {
    match store
        .get_meta("project.preset")
        .map_err(|error| error.to_string())?
        .as_deref()
    {
        None => Ok(()),
        Some(preset) if crate::core_constants::PROJECT_PRESETS.contains(&preset) => Ok(()),
        _ => Err("unsupported_project_preset".into()),
    }
}

pub fn open_supported(path: &std::path::Path) -> Result<store::Store, String> {
    let reader = store::Store::open_readonly(path).map_err(|error| match error {
        store::StoreError::NewerSchema { .. } => "unsupported_schema".to_string(),
        _ => "transfer_invalid".to_string(),
    })?;
    supported(&reader)?;
    Ok(reader)
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_first_save_of_an_imported_scene_keeps_the_imported_text() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store::Store::open(&dir.path().join("book.db")).unwrap();
        let text = |words: &str| format!(
            r#"{{"type":"doc","content":[{{"type":"paragraph","content":[{{"type":"text","text":"{words}"}}]}}]}}"#);
        let id = store.import_tree(&[(None, "scene", "One", Some(&text("imported")))]).unwrap().remove(0);
        let save = [crate::store::FlushEntry { item_id: id.clone(), body: text("new"), base_rev: 1, comments: None }];
        super::flush(&store, 1, 1, &save, &[]).unwrap();
        let versions = store.doc_versions(&id).unwrap();
        assert!(versions.iter().any(|v| store.version_body(v.id).unwrap() == text("imported")));
    }

    #[test]
    fn canonical_uuid_requires_lowercase_hyphenated_form() {
        for (value, expected) in [
            ("550e8400-e29b-41d4-a716-446655440000", true),
            ("550E8400-E29B-41D4-A716-446655440000", false),
            ("{550e8400-e29b-41d4-a716-446655440000}", false),
            ("550e8400e29b41d4a716446655440000", false),
            ("urn:uuid:550e8400-e29b-41d4-a716-446655440000", false),
        ] {
            assert_eq!(super::is_canonical_uuid(value), expected, "{value}");
        }
    }
}
