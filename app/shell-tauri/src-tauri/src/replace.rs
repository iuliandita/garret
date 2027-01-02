// app/shell-tauri/src-tauri/src/replace.rs
// Rewriting a word across the whole manuscript.
//
// This was refused in as many words: an operation with no inverse, performed on
// the thing the application exists to protect. The inverse was built, and the
// spending of it is the whole of this module's safety argument -- the store
// method that calls this takes a NAMED SNAPSHOT of every document, in the same
// transaction, before a single body is written.
//
// PER TEXT NODE, AND THAT IS THE REFUSAL RULE RATHER THAN AN IMPLEMENTATION
// DETAIL. A match confined to one text node cannot cross a block boundary and
// cannot cross a mark boundary, because both of those ARE node boundaries in
// this schema. So a replacement written inside one node inherits exactly the
// emphasis the matched words already carried, and can never concatenate two
// paragraphs -- which is what `tr.replaceWith` over such a range does in the
// page, and what a naive projection-level rewrite would do here.
//
// The cost is real and is REPORTED rather than hidden: a match that spans a
// paragraph break or the edge of an italicised run is left alone and counted.
// Told "replaced 47" while a forty-eighth is still there, a writer has been
// misled and the reason is not something they could work out.
use crate::find;

#[derive(Debug, PartialEq, Eq)]
pub struct BodyReplacement {
    /// The rewritten body, or None when nothing in it matched. None is not an
    /// empty rewrite: the caller must not bump a document's revision, write a
    /// version or touch its row for a document it did not change.
    pub body: Option<String>,
    pub replaced: usize,
    /// Matches present in the document's PROJECTED text but not inside any one
    /// text node -- so, spanning a block or a mark. Left alone, on purpose.
    pub spanning: usize,
    /// Matches in the document's endnotes, captions and alt texts. Find lists
    /// them and this leaves them alone, so the report has to say so.
    pub outside: usize,
}

/// Replace every occurrence of `query` (already folded and trimmed by
/// `find::normalize_query`) inside one stored body.
///
/// Returns `None` for a body this build cannot read as a document, exactly as
/// the word count does: an unreadable body is skipped rather than rewritten,
/// because rewriting something we cannot parse is how a manuscript is
/// destroyed.
pub fn replace_in_body(body: &str, query: &str, replacement: &str) -> Option<BodyReplacement> {
    if query.is_empty() {
        return Some(BodyReplacement {
            body: None,
            replaced: 0,
            spanning: 0,
            outside: 0,
        });
    }
    let mut root = crate::store::document_fields::read(body)?;
    // Use the same prose runs and paragraph separators as field-aware find.
    let fields = crate::store::document_fields::fields(body)?;
    let mut total = 0;
    // Document positions of the matches find reports. A run of text may hold
    // others, overlapping one that crosses its edge, and those are not matches.
    let mut reported = std::collections::HashMap::new();
    for field in fields.iter().filter(|field| field.field == "prose") {
        let matches = matches_in(&field.text, query);
        total += matches.len();
        reported.extend(field.places(&matches));
    }

    let mut tally = Tally::default();
    let mut position = 0;
    rewrite_node(&mut root, &reported, replacement, &mut position, &mut tally);

    Some(BodyReplacement {
        // A match that already reads as the replacement changes nothing, and an
        // unchanged document must not be rewritten: a rewrite costs it its
        // comment positions and its pending review changes.
        body: if tally.changed > 0 {
            serde_json::to_string(&root).ok()
        } else {
            None
        },
        replaced: tally.changed,
        // saturating: only reported matches are rewritten, so this cannot go
        // negative, and a write transaction is no place to panic about it.
        spanning: total.saturating_sub(tally.matched),
        outside: fields
            .iter()
            .filter(|field| field.field != "prose")
            .map(|field| matches_in(&field.text, query).len())
            .sum(),
    })
}

/// Attribute replacement requires an explicit instance and field. The caller
/// still validates the resulting body against its write policy before saving.
#[cfg(test)]
pub fn replace_in_field(body: &str, instance_id: &str, field: &str, query: &str, replacement: &str) -> Option<BodyReplacement> {
    let mut root = crate::store::document_fields::read(body)?;
    let projected = crate::store::document_fields::fields(body)?;
    let target = projected.iter().find(|candidate| candidate.instance_id.as_deref() == Some(instance_id) && candidate.field == field)?;
    if query.is_empty() { return Some(BodyReplacement { body: None, replaced: 0, spanning: 0, outside: 0 }); }
    let (text, tally) = splice(&target.text, &matches_in(&target.text, query), replacement);
    let replaced = tally.changed;
    if replaced == 0 { return Some(BodyReplacement { body: None, replaced: 0, spanning: 0, outside: 0 }); }
    let key = match field { "note" => "body", "caption" => "caption", "alt" => "alt", _ => return None };
    for block in root["content"].as_array_mut()? {
        if block["attrs"]["id"].as_str() == Some(instance_id) {
            block["attrs"][key] = serde_json::Value::String(text.clone());
        }
        for node in block.get_mut("content").and_then(|value| value.as_array_mut()).into_iter().flatten() {
            if node["attrs"]["id"].as_str() == Some(instance_id) { node["attrs"][key] = serde_json::Value::String(text.clone()); }
        }
    }
    crate::store::document_fields::read(&root.to_string())?;
    Some(BodyReplacement { body: Some(root.to_string()), replaced, spanning: 0, outside: 0 })
}

/// The same projection `store::document_text` builds, restated here because
/// this module must not depend on the store and the store must not depend on
/// this. Text nodes concatenated with nothing; one separator before each
/// non-text node's content, none before the first.
#[cfg(test)]
fn projected_text(root: &serde_json::Value) -> String {
    let mut out = String::new();
    append(root, &mut out);
    out
}

#[cfg(test)]
fn append(node: &serde_json::Value, out: &mut String) {
    if node.get("type").and_then(|t| t.as_str()) == Some("text") {
        if let Some(text) = node.get("text").and_then(|t| t.as_str()) {
            out.push_str(text);
        }
        return;
    }
    if !out.is_empty() {
        out.push(' ');
    }
    if let Some(children) = node.get("content").and_then(|c| c.as_array()) {
        for child in children {
            append(child, out);
        }
    }
}

fn rewrite_node(
    node: &mut serde_json::Value,
    reported: &std::collections::HashMap<usize, usize>,
    replacement: &str,
    position: &mut usize,
    tally: &mut Tally,
) {
    if node.get("type").and_then(|t| t.as_str()) == Some("text") {
        let Some(text) = node.get("text").and_then(|t| t.as_str()) else {
            return;
        };
        let (mut at, mut inside, mut open) = (*position, Vec::new(), None);
        for (byte, ch) in text.char_indices() {
            if let Some((start, end)) = open {
                if at == end {
                    inside.push((start, byte));
                    open = None;
                }
            }
            if open.is_none() {
                open = reported.get(&at).map(|end| (byte, *end));
            }
            at += ch.len_utf16();
        }
        if let Some((start, end)) = open {
            if at == end {
                inside.push((start, text.len()));
            }
        }
        *position = at;
        let (next, n) = splice(text, &inside, replacement);
        tally.matched += n.matched;
        tally.changed += n.changed;
        if n.changed > 0 {
            if let Some(obj) = node.as_object_mut() {
                obj.insert("text".to_string(), serde_json::Value::String(next));
            }
        }
        return;
    }
    // The positions `document_fields::fields` counts: an atom is one, and a
    // paragraph is its content between an opening and a closing one.
    let paragraph = node.get("type").and_then(|t| t.as_str()) == Some("paragraph");
    let root = node.get("type").and_then(|t| t.as_str()) == Some("doc");
    if !root {
        *position += 1;
    }
    if let Some(children) = node.get_mut("content").and_then(|c| c.as_array_mut()) {
        for child in children.iter_mut() {
            rewrite_node(child, reported, replacement, position, tally);
        }
        normalize_children(children);
    }
    if paragraph {
        *position += 1;
    }
}

fn normalize_children(children: &mut Vec<serde_json::Value>) -> bool {
    fn legacy_text(node: &serde_json::Value) -> bool {
        let Some(object) = node.as_object() else { return false; };
        object.keys().all(|key| ["type", "text", "marks"].contains(&key.as_str()))
            && node.get("type").and_then(|v| v.as_str()) == Some("text")
            && node.get("text").is_some_and(|v| v.is_string())
            && node.get("marks").is_none_or(|value| value.as_array().is_some_and(|marks| {
                let mut seen = std::collections::HashSet::new();
                marks.iter().all(|mark| mark.as_object().is_some_and(|object| object.len() == 1)
                    && mark.get("type").and_then(|v| v.as_str()).is_some_and(|name|
                        ["em", "strong", "underline"].contains(&name) && seen.insert(name)))
            }))
    }
    let original_len = children.len();
    let mut normalized: Vec<serde_json::Value> = Vec::with_capacity(children.len());
    for child in std::mem::take(children) {
        if legacy_text(&child) {
            let text = child["text"].as_str().expect("legacy_text requires string text");
            if text.is_empty() {
                continue;
            }
            if let Some(previous) = normalized.last_mut() {
                if legacy_text(previous)
                    && previous.get("marks") == child.get("marks")
                {
                    let value = previous["text"].as_str().expect("legacy_text requires string text");
                    previous["text"] = serde_json::Value::String(format!("{value}{text}"));
                    continue;
                }
            }
        }
        normalized.push(child);
    }
    *children = normalized;
    children.len() != original_len
}

pub(crate) fn normalize_legacy_text(body: &str) -> String {
    fn normalize(node: &mut serde_json::Value) -> bool {
        let Some(children) = node.get_mut("content").and_then(|v| v.as_array_mut()) else {
            return false;
        };
        let mut changed = false;
        for child in children.iter_mut() {
            changed |= normalize(child);
        }
        normalize_children(children) || changed
    }
    let Ok(mut value) = serde_json::from_str::<serde_json::Value>(body) else {
        return body.to_owned();
    };
    if value.get("type").and_then(|v| v.as_str()) == Some("doc") && normalize(&mut value) {
        value.to_string()
    } else {
        body.to_owned()
    }
}

/// Matches found inside text nodes, and how many of them the replacement changed.
#[derive(Clone, Copy, Default)]
struct Tally {
    matched: usize,
    changed: usize,
}

/// Where `query` occurs in `text`, as byte ranges, left to right and never
/// overlapping.
///
/// FOLD-AWARE through `find::fold_with_offsets`, shared with the search rather
/// than restated: a replace folding differently from the search would rewrite
/// words the writer never saw highlighted.
fn matches_in(text: &str, query: &str) -> Vec<(usize, usize)> {
    let (folded, map) = find::fold_with_offsets(text);
    let mut ranges: Vec<(usize, usize)> = Vec::new();
    for (found, _) in folded.match_indices(query) {
        let from = map[found];
        // The same range find highlights, a character that folds into several
        // included whole.
        let to = find::match_end(&map, found + query.len());
        // Two matches can end and begin inside one such character. Only the
        // first may have it.
        if ranges.last().is_none_or(|(_, end)| from >= *end) {
            ranges.push((from, to));
        }
    }
    ranges
}

/// `text` with every range replaced, and how many of them that changed.
///
/// The output is built by APPENDING rather than by editing in place, which
/// would shift every position after the edit.
fn splice(text: &str, ranges: &[(usize, usize)], replacement: &str) -> (String, Tally) {
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0usize;
    let mut n = Tally { matched: ranges.len(), changed: 0 };
    for &(from, to) in ranges {
        out.push_str(&text[cursor..from]);
        out.push_str(replacement);
        cursor = to;
        if &text[from..to] != replacement {
            n.changed += 1;
        }
    }
    out.push_str(&text[cursor..]);
    (out, n)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(paragraphs: &[&[(&str, bool)]]) -> String {
        let content: Vec<serde_json::Value> = paragraphs
            .iter()
            .map(|runs| {
                let nodes: Vec<serde_json::Value> = runs
                    .iter()
                    .map(|(text, em)| {
                        if *em {
                            serde_json::json!({"type":"text","text":text,"marks":[{"type":"em"}]})
                        } else {
                            serde_json::json!({"type":"text","text":text})
                        }
                    })
                    .collect();
                serde_json::json!({"type":"paragraph","content":nodes})
            })
            .collect();
        serde_json::json!({"type":"doc","content":content}).to_string()
    }

    fn text_of(body: &str) -> String {
        let root: serde_json::Value = serde_json::from_str(body).unwrap();
        projected_text(&root)
    }

    #[test]
    fn every_occurrence_in_a_paragraph_is_rewritten() {
        let body = doc(&[&[("the moon over the moonlit road", false)]]);
        let out = replace_in_body(&body, "moon", "sun").unwrap();
        assert_eq!(out.replaced, 2);
        assert_eq!(text_of(&out.body.unwrap()), "the sun over the sunlit road");
    }

    #[test]
    fn a_document_with_no_match_is_not_rewritten_at_all() {
        // None, not an identical rewrite: the caller must not bump a revision,
        // write a version or touch the row of a document it did not change.
        let body = doc(&[&[("nothing here", false)]]);
        let out = replace_in_body(&body, "moon", "sun").unwrap();
        assert_eq!(out.replaced, 0);
        assert_eq!(out.body, None);
    }

    #[test]
    fn matching_is_case_insensitive_and_the_replacement_is_verbatim() {
        let body = doc(&[&[("Moonlight and MOONS", false)]]);
        let out = replace_in_body(&body, "moon", "sun").unwrap();
        assert_eq!(out.replaced, 2);
        assert_eq!(text_of(&out.body.unwrap()), "sunlight and sunS");
    }

    #[test]
    fn a_match_overlapping_one_across_a_mark_edge_is_not_rewritten() {
        // Find reports "ana" once, from the italic run into the plain one. The
        // plain run's own "ana" shares its letters and was never shown.
        let body = doc(&[&[("ba", true), ("nana", false)], &[("ana \u{1F98A} ana", false)]]);
        let out = replace_in_body(&body, "ana", "x").unwrap();
        assert_eq!((out.replaced, out.spanning), (2, 1));
        assert_eq!(text_of(&out.body.unwrap()), "banana x \u{1F98A} x");
    }

    #[test]
    fn a_match_spanning_a_paragraph_break_is_LEFT_ALONE_and_counted() {
        // Rewriting it would concatenate the two paragraphs -- silently, in the
        // writer's manuscript.
        let body = doc(&[&[("the cat", false)], &[("sat down", false)]]);
        let out = replace_in_body(&body, "cat sat", "dog lay").unwrap();
        assert_eq!(out.replaced, 0);
        assert_eq!(out.spanning, 1);
        assert_eq!(out.body, None);
    }

    #[test]
    fn a_match_that_shares_a_letter_with_the_one_before_spans_nothing() {
        // Each of these capitals folds into an i and a dot above it.
        let body = serde_json::json!({"type": "doc", "content": [
            {"type": "paragraph", "content": [{"type": "text", "text": "\u{130}\u{130}\u{130}X"}]}
        ]}).to_string();
        let out = replace_in_body(&body, "\u{307}i", "").unwrap();
        assert_eq!((out.replaced, out.spanning), (1, 0));
    }

    #[test]
    fn a_match_spanning_an_emphasis_boundary_is_LEFT_ALONE_and_counted() {
        // "be" + italic "witched": the application cannot know which half of the
        // emphasis the writer meant the replacement to carry.
        let body = doc(&[&[("be", false), ("witched", true)]]);
        let out = replace_in_body(&body, "bewitched", "enchanted").unwrap();
        assert_eq!(out.replaced, 0);
        assert_eq!(out.spanning, 1);
    }

    #[test]
    fn a_replacement_inside_an_emphasised_run_keeps_the_emphasis() {
        let body = doc(&[&[("she was ", false), ("moonstruck", true)]]);
        let out = replace_in_body(&body, "moon", "sun").unwrap();
        let rewritten: serde_json::Value = serde_json::from_str(&out.body.unwrap()).unwrap();
        let run = &rewritten["content"][0]["content"][1];
        assert_eq!(run["text"], "sunstruck");
        assert_eq!(run["marks"][0]["type"], "em");
    }

    #[test]
    fn the_spanning_count_is_reported_alongside_the_replacements() {
        // Both in one document: one ordinary match and one across the break.
        let body = doc(&[&[("the cat and the cat", false)], &[("sat", false)]]);
        let out = replace_in_body(&body, "cat", "dog").unwrap();
        assert_eq!(out.replaced, 2);
        assert_eq!(out.spanning, 0, "a single word cannot span a break");
    }

    #[test]
    fn an_unreadable_body_is_skipped_rather_than_rewritten() {
        // Rewriting something we cannot parse is how a manuscript is destroyed.
        assert_eq!(replace_in_body("not json at all", "a", "b"), None);
        assert_eq!(replace_in_body(r#"{"type":"note"}"#, "a", "b"), None);
    }

    #[test]
    fn an_empty_query_rewrites_nothing_rather_than_everything() {
        let body = doc(&[&[("some prose", false)]]);
        let out = replace_in_body(&body, "", "X").unwrap();
        assert_eq!((out.replaced, out.spanning), (0, 0));
        assert_eq!(out.body, None);
    }

    #[test]
    fn overlapping_occurrences_are_counted_once_each_left_to_right() {
        let body = doc(&[&[("aaaa", false)]]);
        let out = replace_in_body(&body, "aa", "b").unwrap();
        assert_eq!(out.replaced, 2);
        assert_eq!(text_of(&out.body.unwrap()), "bb");
    }

    #[test]
    fn a_replacement_longer_than_the_match_does_not_shift_later_matches() {
        // The recorded left-to-right hazard, which is why the output is BUILT
        // rather than edited in place. Editing in place would land each later
        // replacement progressively further into the prose.
        let body = doc(&[&[("x cat y cat z cat", false)]]);
        let out = replace_in_body(&body, "cat", "elephant").unwrap();
        assert_eq!(out.replaced, 3);
        assert_eq!(
            text_of(&out.body.unwrap()),
            "x elephant y elephant z elephant"
        );
    }

    #[test]
    fn replace_folds_EXACTLY_as_the_search_does_including_where_that_misses() {
        // The recorded Greek cost, from the replace side: folding is per
        // CHARACTER, so capital sigma lowercases to medial σ while a word-final
        // ς is left as it is. "ΟΔΟΣ" and "οδος" therefore do NOT fold together.
        //
        // The claim is NOT that the miss is good. It is that find and replace
        // MISS IDENTICALLY, because they share `fold_with_offsets`. A replace
        // folding a whole string with `to_lowercase` would match BOTH spellings
        // and rewrite a word the writer never saw highlighted.
        let body = doc(&[&[("ΟΔΟΣ και οδος", false)]]);
        for query in ["οδος", "οδοσ"] {
            let out = replace_in_body(&body, query, "ΔΡΟΜΟΣ").unwrap();
            // count_matches does NO folding of its own -- it is the scan's
            // inner loop and the caller has always folded both sides. Passing
            // the raw text here made the comparison a comparison of two
            // different things, and it reported the replace as over-eager when
            // it was the test that was wrong.
            let (haystack, _) = find::fold_with_offsets(&text_of(&body));
            let found = find::count_matches(&haystack, query);
            assert_eq!(
                out.replaced + out.spanning,
                found,
                "query {query:?}: replace saw {} replaced + {} spanning, find saw {found}",
                out.replaced,
                out.spanning,
            );
            assert_eq!(
                out.replaced, 1,
                "query {query:?} matches exactly one spelling"
            );
        }
    }

    #[test]
    fn a_match_that_already_reads_as_the_replacement_changes_nothing() {
        let same = replace_in_body(&doc(&[&[("Alice waits", false)]]), "alice", "Alice").unwrap();
        assert_eq!((same.body, same.replaced, same.spanning), (None, 0, 0));
        let mixed = replace_in_body(&doc(&[&[("alice and Alice", false)]]), "alice", "Alice").unwrap();
        assert_eq!((mixed.replaced, mixed.spanning), (1, 0));
        assert_eq!(text_of(&mixed.body.unwrap()), "Alice and Alice");
    }

    #[test]
    fn a_match_ending_inside_an_expanded_letter_takes_the_whole_letter() {
        // U+0130 folds to two characters, and "mi" ends after the first.
        let out = replace_in_body(&doc(&[&[("M\u{130}t", false)]]), "mi", "X").unwrap();
        assert_eq!(out.replaced, 1);
        assert_eq!(text_of(&out.body.unwrap()), "Xt");
    }

    #[test]
    fn a_multibyte_match_maps_back_to_character_boundaries() {
        let body = doc(&[&[("café au café", false)]]);
        let out = replace_in_body(&body, "café", "tea").unwrap();
        assert_eq!(out.replaced, 2);
        assert_eq!(text_of(&out.body.unwrap()), "tea au tea");
    }
}
