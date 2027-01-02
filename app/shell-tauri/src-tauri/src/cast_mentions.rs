//! Where the saved scenes name one member of the cast.
//!
//! What counts as a name is `cast-marks.ts`'s rule, so that the list and the
//! marks in the prose agree; `app/fixtures/cast-names.json` holds both to it.
use crate::find::{snippet, FieldLocator};
use crate::store::document_fields::Field;
use std::collections::HashMap;
use unicode_normalization::{char::is_combining_mark, UnicodeNormalization};

/// Shorter names are too likely to be ordinary words.
const MIN_NAME_CHARS: usize = 3;

/// One text to look for and everybody it could mean.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct Name {
    pub text: String,
    pub members: Vec<String>,
}

#[derive(Debug, serde::Serialize, PartialEq, Eq)]
pub struct Passage {
    /// As the prose has it.
    pub text: String,
    pub snippet: String,
    /// The name belongs to somebody else as well.
    pub shared: bool,
    pub locator: FieldLocator,
}

#[derive(Debug, serde::Serialize, PartialEq, Eq)]
pub struct Scene {
    pub item_id: String,
    pub title: String,
    pub passages: Vec<Passage>,
}

#[derive(Debug, serde::Serialize)]
pub struct Mentions {
    pub scenes: Vec<Scene>,
    /// Scenes that could not be read, which the list is therefore silent about.
    pub skipped: usize,
}

fn in_word(ch: char) -> bool { ch.is_alphabetic() || is_combining_mark(ch) }

/// Joins the letter before it when Unicode composes the two.
fn continues(ch: char) -> bool { is_combining_mark(ch) || matches!(ch, '\u{1161}'..='\u{1175}' | '\u{11A8}'..='\u{11C2}') }

fn plain(ch: char) -> char { if matches!(ch, '\u{2019}' | '\u{02BC}') { '\'' } else { ch } }

/// The one spelling everything that reads the same is compared in, and for each
/// character the byte range it came from.
fn spelled(text: &str) -> Vec<(char, usize, usize)> {
    let mut out = Vec::with_capacity(text.len());
    let mut chars = text.char_indices().peekable();
    while let Some((from, first)) = chars.next() {
        let mut to = from + first.len_utf8();
        if !chars.peek().is_some_and(|&(_, next)| continues(next)) {
            out.extend(std::iter::once(plain(first)).nfc().map(|ch| (ch, from, to)));
            continue;
        }
        while let Some((at, next)) = chars.next_if(|&(_, next)| continues(next)) { to = at + next.len_utf8(); }
        out.extend(text[from..to].chars().map(plain).nfc().map(|ch| (ch, from, to)));
    }
    out
}

/// The names by first character, longest first.
pub struct Names<'a>(HashMap<char, Vec<(Vec<char>, &'a [String])>>);

impl<'a> Names<'a> {
    pub fn new(names: &'a [Name]) -> Self {
        let mut by_first: HashMap<char, Vec<(Vec<char>, &[String])>> = HashMap::new();
        for name in names {
            let text: Vec<char> = spelled(&name.text).into_iter().map(|(ch, ..)| ch).collect();
            if text.len() >= MIN_NAME_CHARS { by_first.entry(text[0]).or_default().push((text, &name.members)); }
        }
        for same in by_first.values_mut() { same.sort_by_key(|(text, _)| std::cmp::Reverse(text.len())); }
        Self(by_first)
    }

    /// Byte ranges in reading order, none over another. Names of everybody are
    /// looked for, or "Kell" would be found inside somebody else's "Maestro Kell".
    fn find(&self, text: &str) -> Vec<(usize, usize, &'a [String])> {
        let letters = spelled(text);
        let (mut at, mut out) = (0, Vec::new());
        while at < letters.len() {
            let free = at == 0 || !in_word(letters[at - 1].0);
            let hit = self.0.get(&letters[at].0).filter(|_| free).and_then(|names| names.iter().find(|(name, _)| {
                let end = at + name.len();
                end <= letters.len()
                    && name.iter().zip(&letters[at..end]).all(|(wanted, (ch, ..))| wanted == ch)
                    && !letters.get(end).is_some_and(|(ch, ..)| in_word(*ch))
            }));
            let Some((name, members)) = hit else { at += 1; continue };
            out.push((letters[at].1, letters[at + name.len() - 1].2, *members));
            at += name.len();
        }
        out
    }
}

/// The passages of one scene that could mean `member`.
pub fn passages(item_id: &str, fields: &[Field], names: &Names<'_>, member: &str) -> Vec<Passage> {
    let mut out = Vec::new();
    for field in fields.iter().filter(|field| field.field == "prose") {
        let hits: Vec<_> = names.find(&field.text).into_iter().filter(|(.., members)| members.iter().any(|id| id == member)).collect();
        let places = field.places(&hits.iter().map(|&(from, to, _)| (from, to)).collect::<Vec<_>>());
        out.extend(hits.iter().zip(places).map(|(&(start, end, members), (from, to))| Passage {
            text: field.text[start..end].to_string(),
            snippet: snippet(&field.text, start, end),
            shared: members.len() > 1,
            locator: FieldLocator { item_id: item_id.into(), instance_id: None, field: "prose", from, to, snippet: None },
        }));
    }
    out
}

/// Reads the saved book through a connection of its own, off the writer's.
pub fn read(path: &std::path::Path, names: &[Name], member: &str) -> Result<Mentions, String> {
    let store = crate::store::Store::open_readonly(path).map_err(|e| e.to_string())?;
    let items = crate::store::manuscript_items(store.items().map_err(|e| e.to_string())?);
    let (fields, ..) = store.document_search_fields().map_err(|e| e.to_string())?;
    let names = Names::new(names);
    let mut out = Mentions { scenes: Vec::new(), skipped: 0 };
    for item in items.iter().filter(|item| item.item_type == "scene") {
        let Some(fields) = fields.get(&item.id) else { out.skipped += 1; continue };
        let passages = passages(&item.id, fields, &names, member);
        if !passages.is_empty() { out.scenes.push(Scene { item_id: item.id.clone(), title: item.title.clone(), passages }); }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn name(text: &str, members: &[&str]) -> Name {
        Name { text: text.into(), members: members.iter().map(|id| id.to_string()).collect() }
    }

    #[test]
    fn names_are_found_by_the_rule_the_marks_in_the_prose_use() {
        #[derive(serde::Deserialize)]
        struct Case { text: String, names: Vec<String>, found: Vec<String> }
        let cases: Vec<Case> = serde_json::from_str(include_str!("../../../fixtures/cast-names.json")).unwrap();
        for case in cases {
            let names: Vec<Name> = case.names.iter().map(|text| name(text, &["m"])).collect();
            let found: Vec<&str> = Names::new(&names).find(&case.text).into_iter().map(|(from, to, _)| &case.text[from..to]).collect();
            assert_eq!(found, case.found, "{}", case.text);
        }
    }

    #[test]
    fn the_list_follows_the_saved_book_and_marks_a_shared_name() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("book.db");
        let store = crate::store::Store::open(&path).unwrap();
        let scene = |title: &str, words: &str| {
            let item = store.item_create(None, "scene", title).unwrap();
            let body = serde_json::json!({"type": "doc", "content": words.split('|').map(|p|
                serde_json::json!({"type": "paragraph", "content": [{"type": "text", "text": p}]})).collect::<Vec<_>>()}).to_string();
            store.flush(&[crate::store::FlushEntry { item_id: item.id.clone(), body, base_rev: item.doc_rev.unwrap(), comments: None }]).unwrap();
            item
        };
        let one = scene("One", "Ines read.|Kell waited for Ines Varo.");
        scene("Two", "Maestro Kell slept.");
        scene("Three", "Nobody.");
        let names = [name("Ines Varo", &["ines"]), name("Ines", &["ines"]), name("Kell", &["ines", "kell"]), name("Maestro Kell", &["kell"])];
        let seen = |member: &str| -> Vec<(String, Vec<(String, bool)>)> {
            read(&path, &names, member).unwrap().scenes.into_iter()
                .map(|scene| (scene.title, scene.passages.into_iter().map(|p| (p.text, p.shared)).collect())).collect()
        };
        let own = |text: &str| (text.to_string(), false);
        let both = |text: &str| (text.to_string(), true);
        assert_eq!(seen("ines"), [("One".to_string(), vec![own("Ines"), both("Kell"), own("Ines Varo")])]);
        assert_eq!(seen("kell"), [("One".to_string(), vec![both("Kell")]), ("Two".to_string(), vec![own("Maestro Kell")])]);
        let first = &read(&path, &names, "ines").unwrap().scenes[0].passages;
        assert_eq!((first[0].locator.from, first[0].locator.to), (1, 5));
        assert_eq!(first[2].snippet, "Ines read. Kell waited for Ines Varo.");
        let bin = store.item_create(None, crate::store::TRASH_TYPE, "Trash").unwrap();
        let moved = store.item_move(&one.id, Some(&bin.id), None, one.rev).unwrap();
        assert!(seen("ines").is_empty());
        store.item_move(&one.id, None, None, moved.rev).unwrap();
        assert_eq!(seen("ines").len(), 1);
    }
}
