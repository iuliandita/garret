use super::{Result, Store, StoreError, TIMELINE_TYPE};
use serde_json::{Map, Value};
use std::collections::HashSet;

#[cfg(test)]
mod tests;

/// Reserved document boundary, shared by the reader and registry migration.
pub const READ_SCHEMA_VERSION: i64 = 18;

pub const MAX_ATTRIBUTE_BYTES: usize = 64 * 1024;

fn invalid(reason: &str) -> StoreError {
    StoreError::InvalidDocument(reason.into())
}

fn object<'a>(value: &'a Value, keys: &[&str]) -> Result<&'a Map<String, Value>> {
    let object = value
        .as_object()
        .ok_or_else(|| invalid("expected document object"))?;
    if object.keys().any(|key| !keys.contains(&key.as_str())) {
        return Err(invalid("unknown document field"));
    }
    Ok(object)
}

fn uuid(value: &Value) -> Result<&str> {
    let text = value
        .as_str()
        .ok_or_else(|| invalid("invalid instance or asset ID"))?;
    let bytes = text.as_bytes();
    if bytes.len() != 36
        || !bytes.iter().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => *c == b'-',
            14 => (b'1'..=b'8').contains(c),
            19 => matches!(c, b'8' | b'9' | b'a' | b'b'),
            _ => c.is_ascii_digit() || (b'a'..=b'f').contains(c),
        })
    {
        return Err(invalid("invalid instance or asset ID"));
    }
    Ok(text)
}

fn bounded_text(value: &Value) -> Result<()> {
    let text = value
        .as_str()
        .ok_or_else(|| invalid("invalid attribute text"))?;
    if text.len() > MAX_ATTRIBUTE_BYTES {
        return Err(invalid("attribute text exceeds limit"));
    }
    Ok(())
}

pub fn validate(value: &Value, allow_new: bool, assets: &HashSet<String>) -> Result<()> {
    let root = object(value, &["type", "content"])?;
    if root.get("type").and_then(Value::as_str) != Some("doc") {
        return Err(invalid("expected doc root"));
    }
    let blocks = root
        .get("content")
        .and_then(Value::as_array)
        .ok_or_else(|| invalid("expected document content"))?;
    let mut ids = HashSet::new();
    for block in blocks {
        match block.get("type").and_then(Value::as_str) {
            Some("paragraph") => {
                let paragraph = object(block, &["type", "content"])?;
                if let Some(content) = paragraph.get("content") {
                    for node in content
                        .as_array()
                        .ok_or_else(|| invalid("invalid paragraph content"))?
                    {
                        match node.get("type").and_then(Value::as_str) {
                            Some("text") => {
                                let text = object(node, &["type", "text", "marks"])?;
                                if text
                                    .get("text")
                                    .and_then(Value::as_str)
                                    .is_none_or(str::is_empty)
                                {
                                    return Err(invalid("empty or invalid text node"));
                                }
                                if let Some(marks) = text.get("marks") {
                                    let mut seen = HashSet::new();
                                    for mark in
                                        marks.as_array().ok_or_else(|| invalid("invalid marks"))?
                                    {
                                        let mark = object(mark, &["type"])?;
                                        let name =
                                            mark.get("type").and_then(Value::as_str).unwrap_or("");
                                        if !["em", "strong", "underline"].contains(&name)
                                            || !seen.insert(name)
                                        {
                                            return Err(invalid("unknown or duplicate mark"));
                                        }
                                    }
                                }
                            }
                            Some("endnote") => {
                                if !allow_new {
                                    return Err(invalid("new document nodes are disabled"));
                                }
                                object(node, &["type", "attrs"])?;
                                let attrs = object(&node["attrs"], &["id", "fmt", "body"])?;
                                if !ids.insert(uuid(&node["attrs"]["id"])?) {
                                    return Err(invalid("duplicate instance ID"));
                                }
                                if attrs.get("fmt").and_then(Value::as_str) != Some("text") {
                                    return Err(invalid("unsupported endnote format"));
                                }
                                bounded_text(&node["attrs"]["body"])?;
                            }
                            _ => return Err(invalid("unsupported inline node")),
                        }
                    }
                }
            }
            Some("figure") => {
                if !allow_new {
                    return Err(invalid("new document nodes are disabled"));
                }
                object(block, &["type", "attrs"])?;
                object(
                    &block["attrs"],
                    &["id", "asset_id", "width", "caption", "alt", "align", "caption_align"],
                )?;
                if !ids.insert(uuid(&block["attrs"]["id"])?) {
                    return Err(invalid("duplicate instance ID"));
                }
                let asset = uuid(&block["attrs"]["asset_id"])?;
                if !assets.contains(asset) {
                    return Err(invalid("unregistered figure asset"));
                }
                if !matches!(
                    block["attrs"]["width"].as_str(),
                    Some("full" | "half" | "page")
                ) {
                    return Err(invalid("invalid figure width"));
                }
                // Centered is the absence of the field, so a book without other
                // alignments stays readable by versions that only center.
                for key in ["align", "caption_align"] {
                    if block["attrs"].get(key).is_some_and(|side| !matches!(side.as_str(), Some("left" | "right"))) {
                        return Err(invalid("invalid figure alignment"));
                    }
                }
                bounded_text(&block["attrs"]["caption"])?;
                bounded_text(&block["attrs"]["alt"])?;
            }
            Some("scene_break") => {
                if !allow_new {
                    return Err(invalid("new document nodes are disabled"));
                }
                object(block, &["type"])?;
            }
            _ => return Err(invalid("unsupported block node")),
        }
    }
    Ok(())
}

pub fn validate_write(body: &str) -> Result<()> {
    let value = serde_json::from_str(body).map_err(|_| invalid("invalid document JSON"))?;
    validate(&value, true, &HashSet::new())
}

pub fn validate_import(rows: &[super::ImportRow<'_>]) -> Result<()> {
    validate_import_assets(rows, &HashSet::new())
}

pub(crate) fn validate_import_assets(rows: &[super::ImportRow<'_>], assets: &HashSet<String>) -> Result<()> {
    validate_rows(rows, true, assets)
}

fn validate_rows(rows: &[super::ImportRow<'_>], allow_new: bool, assets: &HashSet<String>) -> Result<()> {
    for (_, _, _, body) in rows {
        if let Some(body) = body {
            let value = serde_json::from_str(body).map_err(|_| invalid("invalid document JSON"))?;
            validate(&value, allow_new, assets)?;
        }
    }
    Ok(())
}

pub(crate) fn validate_timeline(value: &Value) -> Result<()> {
    if value.get("type").and_then(Value::as_str) == Some("doc") {
        return Err(invalid("a timeline cannot hold a prose document"));
    }
    Ok(())
}

/// A stored text that restore refuses: an item's current one, or an older
/// version of it.
struct Refused {
    item_id: String,
    version: Option<i64>,
    reason: StoreError,
}

/// What a restore leaves out because it cannot be read.
#[cfg(not(target_os = "android"))]
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize)]
pub struct LeftOut {
    /// Titles of the timelines that come back empty.
    pub timelines: Vec<String>,
    /// Items that lose older versions. Their current text is not touched.
    pub versions: Vec<LostVersions>,
}

#[cfg(not(target_os = "android"))]
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct LostVersions {
    pub title: String,
    pub count: usize,
}

#[cfg(not(target_os = "android"))]
impl LeftOut {
    pub fn is_empty(&self) -> bool {
        self.timelines.is_empty() && self.versions.is_empty()
    }
}

#[cfg(not(target_os = "android"))]
impl std::fmt::Display for LeftOut {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let timelines = self.timelines.iter().map(|title| format!("the contents of the timeline {title:?}"));
        let versions = self.versions.iter().map(|lost| {
            format!("{} older version{} of {:?}", lost.count, if lost.count == 1 { "" } else { "s" }, lost.title)
        });
        f.write_str(&timelines.chain(versions).collect::<Vec<_>>().join(", "))
    }
}

pub(crate) struct FormatContext {
    schema: i64,
    assets: HashSet<String>,
}

impl Store {
    pub(crate) fn format_context(&self) -> Result<FormatContext> {
        let schema = self.user_version()?;
        let assets = if schema >= READ_SCHEMA_VERSION {
            self.figure_assets()?.into_iter().map(|asset| asset.id).collect()
        } else { HashSet::new() };
        Ok(FormatContext { schema, assets })
    }

    pub(crate) fn validate_import_rows(&self, rows: &[super::ImportRow<'_>]) -> Result<()> {
        let context = self.format_context()?;
        validate_rows(rows, context.schema >= READ_SCHEMA_VERSION, &context.assets)
    }

    pub(crate) fn validate_body_write(&self, item_id: &str, body: &str) -> Result<()> {
        self.validate_body_write_in(item_id, body, &self.format_context()?)
    }

    pub(crate) fn validate_body_write_in(&self, item_id: &str, body: &str, context: &FormatContext) -> Result<()> {
        let value: Value = serde_json::from_str(body).map_err(|_| invalid("invalid document JSON"))?;
        if self.item_type(item_id)?.as_deref() == Some(TIMELINE_TYPE) {
            return validate_timeline(&value);
        }
        validate(&value, context.schema >= READ_SCHEMA_VERSION, &context.assets)
            .map_err(|error| match error {
                StoreError::InvalidDocument(reason) => invalid(&format!("{item_id}: {reason}")),
                other => other,
            })?;
        Ok(())
    }

    /// Clients without atom authoring must preserve payloads, order and count,
    /// independently of the desktop activation gate.
    pub(crate) fn validate_reader_saves(&self, entries: &[super::FlushEntry]) -> Result<()> {
        for entry in entries {
            let current = match self.load_doc(&entry.item_id) {
                Ok(doc) => atoms(&doc.body)?,
                Err(StoreError::NotFound { .. }) => Vec::new(),
                Err(error) => return Err(error),
            };
            if current != atoms(&entry.body)? {
                return Err(invalid(&format!("{}: document atoms are read-only on this client", entry.item_id)));
            }
        }
        Ok(())
    }

    pub(crate) fn validate_body_read(&self, item_id: &str, body: &str) -> Result<()> {
        self.validate_body_read_in(item_id, body, &self.format_context()?)
    }

    fn validate_body_read_in(&self, item_id: &str, body: &str, context: &FormatContext) -> Result<()> {
        if self.item_type(item_id)?.as_deref() == Some(TIMELINE_TYPE) {
            let value: Value = serde_json::from_str(body).map_err(|_| invalid("invalid timeline JSON"))?;
            return validate_timeline(&value);
        }
        let result = if context.schema >= READ_SCHEMA_VERSION {
            let value = super::document_fields::read(body).ok_or_else(|| invalid("unsupported retained document"))?;
            if atoms_in(&value).is_empty() { Ok(()) }
            else { validate(&value, true, &context.assets) }
        } else {
            let value = serde_json::from_str(body).map_err(|_| invalid("invalid document JSON"))?;
            validate(&value, false, &context.assets)
        };
        result.map_err(|error| match error {
            StoreError::InvalidDocument(reason) => invalid(&format!("{item_id}: {reason}")),
            other => other,
        })
    }

    pub(crate) fn validate_retained_formats(&self) -> Result<()> {
        self.each_refused_format(|refused| Err(refused.reason))
    }

    fn each_refused_format(&self, mut found: impl FnMut(Refused) -> Result<()>) -> Result<()> {
        let context = self.format_context()?;
        let check = |id: &str, body: &str| {
            if context.schema >= READ_SCHEMA_VERSION {
                self.validate_body_read_in(id, body, &context)
            } else { refuse_new_nodes(id, body) }
        };
        for (item_id, body) in self.documents()? {
            if let Err(reason) = check(&item_id, &body) {
                found(Refused { item_id, version: None, reason })?;
            }
        }
        if context.schema >= 2 {
            let mut stmt = self.conn.prepare(
                "SELECT v.id, v.item_id, b.body FROM doc_version v JOIN blob b ON b.key = v.blob_key",
            )?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))?;
            for row in rows {
                let (version, item_id, body) = row?;
                if let Err(reason) = check(&item_id, &body) {
                    found(Refused { item_id, version: Some(version), reason })?;
                }
            }
        }
        Ok(())
    }

    /// Every refused text, when a restore can do without all of them: timelines
    /// and older versions. The current text of anything else is the manuscript,
    /// so one of those refuses the book.
    #[cfg(not(target_os = "android"))]
    fn refused_parts(&self) -> Result<Vec<Refused>> {
        let mut parts = Vec::new();
        self.each_refused_format(|refused| {
            if !matches!(refused.reason, StoreError::InvalidDocument(_)) {
                return Err(refused.reason);
            }
            if refused.version.is_none() && self.item_type(&refused.item_id)?.as_deref() != Some(TIMELINE_TYPE) {
                return Err(refused.reason);
            }
            parts.push(refused);
            Ok(())
        })?;
        Ok(parts)
    }

    #[cfg(not(target_os = "android"))]
    fn name_parts(&self, parts: &[Refused]) -> Result<LeftOut> {
        let mut out = LeftOut::default();
        let mut older = std::collections::BTreeMap::<&str, usize>::new();
        let title = |id: &str| -> Result<String> {
            Ok(self.conn.query_row("SELECT title FROM item WHERE id = ?1", [id], |r| r.get(0))?)
        };
        for part in parts {
            if part.version.is_some() { *older.entry(&part.item_id).or_default() += 1; }
            else { out.timelines.push(title(&part.item_id)?); }
        }
        for (id, count) in older { out.versions.push(LostVersions { title: title(id)?, count }); }
        out.timelines.sort();
        out.versions.sort_by(|a, b| a.title.cmp(&b.title));
        Ok(out)
    }

    /// Whether a restore could take the book without its damaged parts.
    #[cfg(not(target_os = "android"))]
    pub(crate) fn check_restorable_without_damage(&self) -> std::result::Result<(), String> {
        self.refused_parts().map(|_| ()).map_err(|e| e.to_string())
    }

    /// Whether a restore takes the whole book. The page looks for "would have to
    /// leave out" to offer a restore without the named parts.
    #[cfg(not(target_os = "android"))]
    pub(crate) fn check_restorable(&self) -> std::result::Result<(), String> {
        let parts = self.refused_parts().map_err(|e| e.to_string())?;
        let Some(first) = parts.first() else { return Ok(()) };
        let named = self.name_parts(&parts).map_err(|e| e.to_string())?;
        Err(format!("restore would have to leave out {named} ({})", first.reason))
    }

    /// Empty the damaged timelines and drop the unreadable versions. Only for
    /// the private copy a restore is filling: nothing here can be undone.
    #[cfg(not(target_os = "android"))]
    pub(crate) fn leave_out_damaged_parts(&self) -> Result<LeftOut> {
        let parts = self.refused_parts()?;
        let named = self.name_parts(&parts)?;
        for part in &parts {
            match part.version {
                Some(id) => self.conn.execute("DELETE FROM doc_version WHERE id = ?1", [id])?,
                None => self.conn.execute(
                    "UPDATE doc SET body = ?2, rev = rev + 1 WHERE item_id = ?1",
                    [part.item_id.as_str(), super::EMPTY_TIMELINE_BODY],
                )?,
            };
        }
        if !named.versions.is_empty() {
            self.conn.execute_batch("DELETE FROM blob WHERE key NOT IN (SELECT blob_key FROM doc_version)")?;
        }
        self.validate_retained_formats()?;
        Ok(named)
    }
}

fn refuse_new_nodes(item_id: &str, body: &str) -> Result<()> {
    fn contains_new(value: &Value) -> bool {
        match value {
            Value::Object(object) => {
                matches!(object.get("type").and_then(Value::as_str), Some("endnote" | "figure" | "scene_break"))
                    || object.values().any(contains_new)
            }
            Value::Array(values) => values.iter().any(contains_new),
            _ => false,
        }
    }
    if serde_json::from_str::<Value>(body).is_ok_and(|value| contains_new(&value)) {
        return Err(invalid(&format!("{item_id}: new document nodes are disabled")));
    }
    Ok(())
}

// Keep atom payloads, order and multiplicity; prose edits may move their positions.
fn atoms(body: &str) -> Result<Vec<String>> {
    let value: Value = serde_json::from_str(body).map_err(|_| invalid("invalid document JSON"))?;
    Ok(atoms_in(&value))
}

fn atoms_in(value: &Value) -> Vec<String> {
    fn walk(value: &Value, out: &mut Vec<String>) {
        if matches!(value["type"].as_str(), Some("endnote" | "figure" | "scene_break")) {
            out.push(value.to_string());
        }
        if let Some(children) = value["content"].as_array() {
            for child in children { walk(child, out); }
        }
    }
    let mut out = Vec::new();
    walk(value, &mut out);
    out
}
