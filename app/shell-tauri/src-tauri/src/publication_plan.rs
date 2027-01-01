//! Publication-only numbering and verified relative media, independent of writes.
use crate::store;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};

mod asset;
pub(crate) mod image_metadata;
mod scopes;

pub(crate) use asset::Asset;
pub(crate) use scopes::{note_offset, story_ids, Numbering, Scope, Scopes};

impl Scopes {
    pub(crate) fn book(book: &crate::export::Book) -> Self {
        let ids: Vec<_> = book
            .front
            .iter()
            .chain(book.chapters)
            .chain(book.back)
            .map(|row| row.0.clone())
            .collect();
        Self {
            rows: ids
                .last()
                .map(|end| {
                    vec![Scope {
                        label: String::new(),
                        end: end.clone(),
                        owner: None,
                    }]
                })
                .unwrap_or_default(),
            by_item: ids.into_iter().map(|id| (id, 0)).collect(),
        }
    }
}

pub(crate) struct Note {
    pub(crate) item: String,
    pub(crate) body: String,
    pub(crate) number: usize,
    pub(crate) scope: usize,
}

pub(crate) struct Plan {
    pub(crate) documents: HashMap<String, Value>,
    pub(crate) notes: Vec<Note>,
    pub(crate) references: HashMap<String, HashMap<String, usize>>,
    pub(crate) endnotes: HashMap<String, BTreeMap<usize, Vec<usize>>>,
    pub(crate) assets: BTreeMap<String, Asset>,
    pub(crate) scopes: Scopes,
    pub(crate) has_new: bool,
}

fn xml_text(text: &str, item: &str, field: &str) -> Result<(), String> {
    if let Some(invalid) = text.chars().find(|c| {
        !matches!(c,
        '\u{9}' | '\u{a}' | '\u{d}' | '\u{20}'..='\u{d7ff}'
        | '\u{e000}'..='\u{fffd}' | '\u{10000}'..='\u{10ffff}')
    }) {
        return Err(format!(
            "item {item}: {field} contains XML 1.0-forbidden character U+{:04X}",
            invalid as u32
        ));
    }
    Ok(())
}

impl Plan {
    pub(crate) fn build(
        book: &crate::export::Book,
        bodies: &HashMap<String, String>,
        scopes: Scopes,
        resolve: impl FnMut(&str) -> Result<Asset, String>,
    ) -> Result<Self, String> {
        Self::build_mode(book, bodies, scopes, resolve, true)
    }

    fn build_mode(book: &crate::export::Book, bodies: &HashMap<String, String>, scopes: Scopes,
        mut resolve: impl FnMut(&str) -> Result<Asset, String>, publication: bool) -> Result<Self, String> {
        let xml_text = |text: &str, item: &str, field: &str| {
            if publication { xml_text(text, item, field) } else { Ok(()) }
        };
        let mut result = Self {
            documents: HashMap::new(),
            notes: Vec::new(),
            references: HashMap::new(),
            endnotes: HashMap::new(),
            assets: BTreeMap::new(),
            scopes,
            has_new: false,
        };
        let selected: std::collections::HashSet<_> = book
            .front
            .iter()
            .chain(book.chapters)
            .chain(book.back)
            .map(|row| row.0.as_str())
            .collect();
        let last = book
            .back
            .last()
            .or(book.chapters.last())
            .or(book.front.last());
        for scope in &mut result.scopes.rows {
            if !selected.contains(scope.end.as_str()) {
                scope.end = last.map(|row| row.0.clone()).unwrap_or_default();
            }
        }
        let mut counts = HashMap::new();
        for (id, _, _) in book.front.iter().chain(book.chapters).chain(book.back) {
            let Some(body) = bodies.get(id) else {
                continue;
            };
            if !crate::figure_salvage::has_new_nodes(body) {
                continue;
            }
            let document = store::document_fields::read(body)
                .ok_or_else(|| format!("item {id}: unsupported document content"))?;
            let scope = *result
                .scopes
                .by_item
                .get(id)
                .ok_or_else(|| format!("item {id}: missing note scope"))?;
            for block in document["content"].as_array().expect("validated blocks") {
                match block["type"].as_str() {
                    Some("paragraph") => {
                        for node in block
                            .get("content")
                            .and_then(Value::as_array)
                            .into_iter()
                            .flatten()
                        {
                            if node["type"] == "endnote" {
                                result.has_new = true;
                                xml_text(node["attrs"]["body"].as_str().unwrap(), id, "note body")?;
                                let number = counts.entry(scope).or_insert(0);
                                *number += 1;
                                let index = result.notes.len();
                                let instance = node["attrs"]["id"].as_str().unwrap();
                                result
                                    .references
                                    .entry(id.clone())
                                    .or_default()
                                    .insert(instance.into(), index);
                                result
                                    .endnotes
                                    .entry(result.scopes.rows[scope].end.clone())
                                    .or_default()
                                    .entry(scope)
                                    .or_default()
                                    .push(index);
                                result.notes.push(Note {
                                    item: id.clone(),
                                    body: node["attrs"]["body"].as_str().unwrap().into(),
                                    number: *number,
                                    scope,
                                });
                            }
                        }
                    }
                    Some("figure") => {
                        result.has_new = true;
                        xml_text(block["attrs"]["caption"].as_str().unwrap(), id, "caption")?;
                        xml_text(
                            block["attrs"]["alt"].as_str().unwrap(),
                            id,
                            "alternative text",
                        )?;
                        if publication && block["attrs"]["alt"].as_str().unwrap().trim().is_empty() {
                            return Err(format!("item {id}: figure needs alternative text"));
                        }
                        let asset = block["attrs"]["asset_id"].as_str().unwrap();
                        if !result.assets.contains_key(asset) {
                            result.assets.insert(asset.into(), resolve(asset)?);
                        }
                    }
                    Some("scene_break") => result.has_new = true,
                    _ => {}
                }
            }
            result.documents.insert(id.clone(), document);
        }
        Ok(result)
    }

    pub(crate) fn from_store(
        book: &crate::export::Book,
        bodies: &HashMap<String, String>,
        scopes: Scopes,
        store: &store::Store,
        db: &std::path::Path,
    ) -> Result<Self, String> {
        Self::from_store_mode(book, bodies, scopes, store, db, true)
    }

    pub(crate) fn for_copy(book: &crate::export::Book, bodies: &HashMap<String, String>, scopes: Scopes,
        store: &store::Store, db: &std::path::Path) -> Result<Self, String> {
        Self::from_store_mode(book, bodies, scopes, store, db, false)
    }

    fn from_store_mode(book: &crate::export::Book, bodies: &HashMap<String, String>, scopes: Scopes,
        store: &store::Store, db: &std::path::Path, publication: bool) -> Result<Self, String> {
        let records: HashMap<_, _> = store
            .figure_assets()
            .map_err(|e| e.to_string())?
            .into_iter()
            .map(|asset| (asset.id.clone(), asset))
            .collect();
        Self::build_mode(book, bodies, scopes, |id| {
            let record = records
                .get(id)
                .ok_or_else(|| format!("figure {id}: unregistered asset"))?;
            let dir = crate::pictures::dir_for(db);
            if !std::fs::symlink_metadata(&dir)
                .is_ok_and(|meta| meta.is_dir() && !meta.file_type().is_symlink())
            {
                return Err(format!("figure {id}: unsafe or missing original directory"));
            }
            let mut input = crate::backup_bundle::open_regular_with_limit(
                &dir.join(&record.stored_name),
                crate::pictures::MAX_PICTURE_BYTES,
            )
            .map_err(|error| format!("figure {id}: {error}"))?;
            let mut bytes = Vec::new();
            use std::io::Read;
            input
                .by_ref()
                .take(crate::pictures::MAX_PICTURE_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(|e| e.to_string())?;
            if publication { Asset::verified(record, bytes) } else { Asset::verified_original(record, bytes) }
        }, publication)
    }
}

#[cfg(test)]
mod tests;
