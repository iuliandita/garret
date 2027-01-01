//! Which notes are numbered together, for publication, the editor and the phone.
use crate::store::{self, BookWalk, Item};
use std::collections::{HashMap, HashSet};

pub fn story_ids(items: &[Item]) -> HashSet<String> {
    let mut story_depth = None;
    let mut ids = HashSet::new();
    for item in items {
        if story_depth.is_some_and(|depth| item.depth <= depth) {
            story_depth = None;
        }
        if story_depth.is_none() && item.item_type == "chapter" {
            story_depth = Some(item.depth);
            ids.insert(item.id.clone());
        }
    }
    ids
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Numbering {
    Book,
    Chapter,
    Story,
}

impl Numbering {
    pub(crate) fn parse(value: Option<&str>, collection: bool) -> Result<Self, String> {
        match value {
            None if collection => Ok(Self::Story),
            None | Some("book") => Ok(Self::Book),
            Some("chapter") => Ok(Self::Chapter),
            Some("story") => Ok(Self::Story),
            Some(_) => Err("unsupported note numbering".into()),
        }
    }
}

#[derive(Default)]
pub(crate) struct Scopes {
    pub(crate) by_item: HashMap<String, usize>,
    pub(crate) rows: Vec<Scope>,
}

pub(crate) struct Scope {
    pub(crate) label: String,
    /// The last item the notes belong to; they are printed after it.
    pub(crate) end: String,
    /// The chapter or story that owns the numbering, when one does.
    pub(crate) owner: Option<String>,
}

impl Scopes {
    pub(crate) fn of(walk: &BookWalk, numbering: Numbering, collection: bool) -> Self {
        let stories = if collection {
            story_ids(&walk.chapters)
        } else {
            Default::default()
        };
        let mut result = Self::default();
        let mut keys = HashMap::new();
        let book_end = walk
            .back
            .last()
            .or(walk.chapters.last())
            .or(walk.front.last())
            .map(|row| row.id.clone())
            .unwrap_or_default();
        for (run_index, run) in [&walk.front, &walk.chapters, &walk.back]
            .into_iter()
            .enumerate()
        {
            let mut ends = HashMap::new();
            let mut pending: Vec<&Item> = Vec::new();
            let mut previous = "";
            for item in run {
                while pending
                    .last()
                    .is_some_and(|parent| parent.depth >= item.depth)
                {
                    ends.insert(pending.pop().unwrap().id.as_str(), previous);
                }
                pending.push(item);
                previous = &item.id;
            }
            for parent in pending {
                ends.insert(parent.id.as_str(), previous);
            }
            let mut ancestors: Vec<&Item> = Vec::new();
            for item in run {
                while ancestors
                    .last()
                    .is_some_and(|parent| parent.depth >= item.depth)
                {
                    ancestors.pop();
                }
                ancestors.push(item);
                let story = ancestors
                    .iter()
                    .find(|parent| stories.contains(&parent.id))
                    .copied();
                let chapter = ancestors
                    .iter()
                    .rev()
                    .find(|parent| parent.item_type == "chapter" && !stories.contains(&parent.id))
                    .copied();
                let (key, label, end, owner) = if numbering == Numbering::Book {
                    ("book".to_string(), String::new(), book_end.clone(), None)
                } else if collection && run_index != 1 {
                    (
                        format!("matter-{run_index}"),
                        run.first().map(|row| row.title.clone()).unwrap_or_default(),
                        previous.to_string(),
                        None,
                    )
                } else {
                    let owner = if numbering == Numbering::Chapter {
                        chapter.or(story)
                    } else {
                        story
                    };
                    owner
                        .map(|row| {
                            (
                                format!("item-{}", row.id),
                                row.title.clone(),
                                ends[row.id.as_str()].to_string(),
                                Some(row.id.clone()),
                            )
                        })
                        .unwrap_or_else(|| ("book".into(), String::new(), book_end.clone(), None))
                };
                let next = result.rows.len();
                let scope = *keys.entry(key).or_insert_with(|| {
                    result.rows.push(Scope { label, end, owner });
                    next
                });
                result.by_item.insert(item.id.clone(), scope);
            }
        }
        result
    }
}

/// How many notes come before this item in the numbering it belongs to.
pub(crate) fn note_offset(store: &store::Store, words: &store::WordIndex, item_id: &str) -> Result<usize, String> {
    let walk = store::book_walk(store.items().map_err(|error| error.to_string())?);
    let collection = store.project_preset().map_err(|error| error.to_string())? == "collection";
    let mode = store.get_meta("notes.numbering").map_err(|error| error.to_string())?;
    let scopes = Scopes::of(&walk, Numbering::parse(mode.as_deref(), collection)?, collection);
    let Some(scope) = scopes.by_item.get(item_id) else { return Ok(0); };
    let mut offset = 0;
    for item in walk.front.iter().chain(&walk.chapters).chain(&walk.back) {
        if item.id == item_id { break; }
        if scopes.by_item.get(&item.id) != Some(scope) { continue; }
        offset += words.endnotes_in(&item.id)?;
    }
    Ok(offset)
}
