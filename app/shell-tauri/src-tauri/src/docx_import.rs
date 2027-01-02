// app/shell-tauri/src-tauri/src/docx_import.rs
// DOCX -> outline, the import half of the export. Product spec section 12:
// "DOCX import/export for editor handoff, supported by round-trip fixtures
// and explicit loss reports".
//
// PURE, exactly as `import.rs` and `docx.rs` are: no I/O, no `Store`, no
// `Path`. Bytes in, a structure out.
//
// A MINIMAL XML WALKER OF ITS OWN, NO DEPENDENCY. `epub.rs` and `docx.rs`
// set the zero-dependency precedent for this crate; this module's own reason
// is the same one `epub::read_zip` gives for hand-rolling a zip reader
// rather than pulling one in for a few kilobytes of test fixture. The walker
// is a stack-based tree builder over `<tag attr="val">text</tag>` and
// nothing else: no DTD, no namespaces beyond matching an element by its
// LOCAL NAME after any colon (a writer's file may prefix `w:` differently,
// or not at all), no CDATA (Word never writes it; met as text if it ever
// is), comments and the XML declaration skipped outright.
//
// HEADINGS ARE RESOLVED THROUGH `styles.xml`, NEVER THROUGH THE STYLE ID
// ALONE. Word LOCALIZES style ids -- German Word writes `Überschrift1` for
// what English Word calls `Heading1` -- so only the style's own `w:name`
// (English, lowercased, spaces collapsed) or an explicit `w:outlineLvl`
// says what a paragraph is. `docx.rs`'s own `Heading1..5` resolve the same
// way, which is what makes the round trip in decision 10 work at all.
//
// THE BOOK'S NAME, AND WHY IT IS NOT JUST "THE FIRST HEADING'S LEVEL MINUS
// ONE". `docx.rs` always writes a `Title`-styled paragraph, so this
// module's own exports resolve unambiguously. A FOREIGN file need not carry
// one: pandoc writes a Markdown `#` title as a plain `Heading1` paragraph
// (no `Title` style exists in a pandoc-generated `styles.xml` at all), so
// treating `heading N` as depth `N-1` unconditionally would make that title
// a PART and shift every real heading down one level. The rule, amended
// into the plan after reading a real pandoc file: a `Title`-styled
// paragraph wins outright; failing that, when the FIRST heading in the
// document is a `heading 1` and it is the ONLY `heading 1` in the whole
// file, that heading names the book and every OTHER heading's level is
// reduced by one before the depth rule runs; failing that, the name is the
// caller's `stem` and levels are taken as they are. This is `import.rs`'s
// own "does the file name itself" question, answered for a format that can
// also just SAY so through a style.
//
// `other_styles` was deliberately omitted from the loss kinds. It was in the
// plan's first draft and was cut after reading a real pandoc file: pandoc
// styles every prose paragraph `BodyText`, `FirstParagraph` or `Compact`,
// so counting non-heading styles would report roughly eighty "losses" on a
// perfectly ordinary manuscript. A paragraph that is not a heading is prose
// whatever its style is called; the style name is not a loss, because
// nothing about the writer's words depended on it.
use crate::import;
use serde_json::json;
use std::collections::HashMap;

/// What this build could not carry from a DOCX, by kind, every field a
/// `u64` so a huge foreign file cannot overflow it into a wrapped count that
/// reads as small. Reaches the writer through `main::ImportOutcome`, and is
/// kept on the new book under `core_constants::IMPORT_LOSSES_KEY` so the loss report can be read again.
/// Every field defaults, so a row written by another build still reads.
#[derive(Debug, Default, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub struct Losses {
    /// `w:tbl`: the subtree is skipped whole and counted ONCE per table,
    /// however many rows or nested tables it holds. Its text is LOST rather
    /// than flattened into prose -- a table read as a run of paragraphs
    /// would invent a manuscript nobody wrote.
    pub tables: u64,
    /// `w:drawing` / `w:pict`.
    pub pictures: u64,
    /// Legacy dropped-note count; supported references now retain owned bodies.
    pub notes: u64,
    /// Notes whose run formatting or rich structures became plain text.
    pub note_formatting: u64,
    /// References with no matching note body; retained as empty owned notes.
    pub missing_note_bodies: u64,
    /// Notes containing drawings that could not be retained.
    pub note_drawings: u64,
    /// `w:ruby`: the base text is kept, the reading printed above it is lost.
    pub phonetic_guides: u64,
    /// `w:sym` whose character is known only to its font: a placeholder stands
    /// in the text.
    pub symbols: u64,
    /// `m:oMath`: the equation stands in the text on one line, as in `(a+b)/2`.
    pub equations: u64,
    /// `w:altChunk`, `w:subDoc` and `w:object`: content that is another file
    /// inside the package or beside it, and is left out.
    pub embedded: u64,
    /// `w:commentRangeStart`: the anchor is dropped. Word comments becoming
    /// this application's comments is its own slice.
    pub comments: u64,
    /// `w:hyperlink`: the text is KEPT (it is a transparent wrapper around
    /// ordinary runs); the target is lost.
    pub links: u64,
    /// `w:fldSimple` / `w:instrText`: the cached result text is kept, the
    /// field itself is lost.
    pub fields: u64,
    /// `w:numPr`: a list paragraph. The text is kept as an ordinary
    /// paragraph; the numbering is lost.
    pub lists: u64,
    /// Tracked edit wrappers and property changes in `word/document.xml`.
    /// Imported prose reflects the current text, without review history.
    pub revisions: u64,
    /// Author lines an export printed below a title.
    pub bylines: u64,
}

/// What `parse` answers: the same shape `import::parse` produces, plus the
/// loss report DOCX alone can carry. Both parsers report derived contents.
#[derive(Debug, PartialEq, Eq)]
pub struct DocxImported {
    pub imported: import::Imported,
    pub losses: Losses,
}

// -------------------------------------------------------------- the walker

/// One node of the tree the walker builds: an element (its LOCAL name, its
/// attributes by local name, its children) or a run of decoded text.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Node {
    Element {
        name: String,
        attrs: Vec<(String, String)>,
        children: Vec<Node>,
    },
    Text(String),
}

/// The local name of a possibly-prefixed tag or attribute: everything after
/// the first colon, or the whole string when there is none. Matching by
/// local name is what lets a writer's file prefix `w:` differently, or not
/// at all, and still be read.
fn local_name(name: &str) -> &str {
    match name.find(':') {
        Some(i) => &name[i + 1..],
        None => name,
    }
}

/// No named or numeric entity this function recognises is anywhere near
/// this long, and capping the `;` search here keeps a run of ampersands
/// with no terminator (`&&&&&&...`) linear rather than quadratic: without
/// it, every `&` re-scans the rest of the string looking for a `;` that
/// never comes.
const MAX_ENTITY_LOOKAHEAD: usize = 12;

/// The five predefined XML entities and a numeric character reference
/// (`&#123;` or `&#x7B;`), decoded. An entity this function does not
/// recognise is left as the literal `&...;` text it was written as, which
/// is the safe fallback for a byte stream this build does not fully own.
fn decode_entities(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            let window_end = (i + MAX_ENTITY_LOOKAHEAD).min(bytes.len());
            if let Some(rel_semi) = bytes[i..window_end].iter().position(|byte| *byte == b';') {
                let entity = &s[i + 1..i + rel_semi];
                let replaced = match entity {
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" => Some('\''),
                    _ if entity.starts_with('#') => {
                        let digits = &entity[1..];
                        if let Some(hex) = digits.strip_prefix('x').or_else(|| digits.strip_prefix('X')) {
                            u32::from_str_radix(hex, 16).ok().and_then(char::from_u32)
                        } else {
                            digits.parse::<u32>().ok().and_then(char::from_u32)
                        }
                    }
                    _ => None,
                };
                if let Some(c) = replaced {
                    out.push(c);
                    i += rel_semi + 1;
                    continue;
                }
            }
        }
        let ch = s[i..].chars().next().unwrap_or('\u{fffd}');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// One tag's attributes, `name="value"` pairs with local names and decoded
/// values. Malformed pairs (a name with no `=`) are skipped rather than
/// aborting the whole parse -- a foreign file's oddity in one attribute must
/// not take the rest of the document out with it.
fn parse_attrs(s: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let name_start = i;
        while i < bytes.len() && bytes[i] != b'=' && !bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let name = local_name(&s[name_start..i]).to_string();
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let quote = bytes[i];
        if quote != b'"' && quote != b'\'' {
            continue;
        }
        i += 1;
        let val_start = i;
        while i < bytes.len() && bytes[i] != quote {
            i += 1;
        }
        let val = decode_entities(&s[val_start..i.min(bytes.len())]);
        i = (i + 1).min(bytes.len());
        if !name.is_empty() {
            out.push((name, val));
        }
    }
    out
}

/// Deeper than any real DOCX ever nests (Word's own deepest structural
/// nesting -- tables inside table cells inside a body -- runs to a handful
/// of levels). A hostile file that nests past this is refused with an Err
/// naming the depth rather than recursing the rest of this module's walkers
/// (`collect_styles`, `walk_body`, `walk_para_content`) into a stack
/// overflow.
const MAX_XML_DEPTH: usize = 256;
/// An estimate of the tree's allocation, not a node count: a part made of
/// minimal tags costs about a hundred bytes of tree per four bytes of XML, so
/// counting nodes alone does not bound memory. Word spends roughly 25 bytes of
/// XML per node, which keeps a long novel far below this.
const MAX_TREE_BYTES: usize = 512 * 1024 * 1024;
/// Per-node overhead charged on top of its name, attribute and text bytes.
const NODE_COST: usize = std::mem::size_of::<Node>() + 32;

/// The whole tree under the (implicit) document root: a stack-based build
/// over a flat scan of `<tag>`, `</tag>` and text between them. The XML
/// declaration and comments are skipped outright; a CDATA section's text is
/// read out and kept.
fn build_tree(xml: &str) -> Result<Vec<Node>, String> {
    build_tree_bounded(xml, MAX_TREE_BYTES)
}

fn build_tree_bounded(xml: &str, budget: usize) -> Result<Vec<Node>, String> {
    let mut root: Vec<Node> = Vec::new();
    let mut stack: Vec<(String, Vec<(String, String)>, Vec<Node>)> = Vec::new();
    let mut i = 0usize;
    let mut spent = 0usize;
    let mut charge = |bytes: usize| -> Result<(), String> {
        spent = spent.saturating_add(NODE_COST).saturating_add(bytes);
        if spent > budget {
            return Err(format!("XML tree exceeds {budget} bytes; refusing to parse further"));
        }
        Ok(())
    };
    let bytes = xml.as_bytes();

    let push_node = |stack: &mut Vec<(String, Vec<(String, String)>, Vec<Node>)>,
                      root: &mut Vec<Node>,
                      node: Node| {
        match stack.last_mut() {
            Some((_, _, children)) => children.push(node),
            None => root.push(node),
        }
    };

    while i < bytes.len() {
        if bytes[i] == b'<' {
            if xml[i..].starts_with("<!--") {
                i = xml[i..].find("-->").map(|e| i + e + 3).unwrap_or(bytes.len());
                continue;
            }
            if xml[i..].starts_with("<?") {
                i = xml[i..].find("?>").map(|e| i + e + 2).unwrap_or(bytes.len());
                continue;
            }
            if let Some(rest) = xml[i..].strip_prefix("<![CDATA[") {
                let (text, advance) = match rest.find("]]>") {
                    Some(e) => (&rest[..e], "<![CDATA[".len() + e + "]]>".len()),
                    None => (rest, "<![CDATA[".len() + rest.len()),
                };
                if !text.is_empty() {
                    charge(text.len())?;
                    push_node(&mut stack, &mut root, Node::Text(text.to_string()));
                }
                i += advance;
                continue;
            }
            let Some(end) = xml[i..].find('>').map(|e| i + e) else {
                break;
            };
            let inner = &xml[i + 1..end];
            i = end + 1;
            if let Some(name) = inner.strip_prefix('/') {
                let closing = local_name(name.trim()).to_string();
                if let Some(pos) = stack.iter().rposition(|(n, _, _)| *n == closing) {
                    while stack.len() > pos + 1 {
                        // An unbalanced foreign file: close whatever is
                        // still open above the match so the tree stays
                        // well-formed rather than losing everything below
                        // the true close tag.
                        let (n, a, c) = stack.pop().unwrap();
                        push_node(&mut stack, &mut root, Node::Element { name: n, attrs: a, children: c });
                    }
                    let (n, a, c) = stack.pop().unwrap();
                    push_node(&mut stack, &mut root, Node::Element { name: n, attrs: a, children: c });
                }
                continue;
            }
            let self_close = inner.trim_end().ends_with('/');
            let body = if self_close {
                inner.trim_end().trim_end_matches('/')
            } else {
                inner
            };
            let body = body.trim_start();
            let (name_part, rest) = match body.find(|c: char| c.is_whitespace()) {
                Some(p) => (&body[..p], &body[p..]),
                None => (body, ""),
            };
            // The raw attribute text bounds what `parse_attrs` allocates.
            charge(name_part.len() + rest.len())?;
            let name = local_name(name_part).to_string();
            let attrs = parse_attrs(rest);
            if self_close {
                push_node(&mut stack, &mut root, Node::Element { name, attrs, children: Vec::new() });
            } else {
                if stack.len() >= MAX_XML_DEPTH {
                    return Err(format!("XML nesting exceeds {MAX_XML_DEPTH} levels; refusing to parse further"));
                }
                stack.push((name, attrs, Vec::new()));
            }
        } else {
            let end = xml[i..].find('<').map(|p| i + p).unwrap_or(bytes.len());
            if end > i {
                charge(end - i)?;
            }
            let text = decode_entities(&xml[i..end]);
            if !text.is_empty() {
                push_node(&mut stack, &mut root, Node::Text(text));
            }
            i = end;
        }
    }
    // Anything still open at end of input closes here, defensively, on the
    // same reasoning as the mismatched-close-tag branch above.
    while let Some((n, a, c)) = stack.pop() {
        push_node(&mut stack, &mut root, Node::Element { name: n, attrs: a, children: c });
    }
    Ok(root)
}

fn attr_val<'a>(attrs: &'a [(String, String)], name: &str) -> Option<&'a str> {
    attrs.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
}

/// `w:outlineLvl`'s own OOXML range is 0..=9, but 9 means "body text, no
/// outline level" (ECMA-376's own reserved value for it) rather than a
/// tenth heading depth -- so it must not resolve to a heading at all, on
/// either the style or the paragraph.
fn parse_outline_lvl(v: &str) -> Option<u32> {
    v.parse::<u32>().ok().filter(|n| (0..=8).contains(n))
}

/// `<w:b/>` (no `w:val` at all) is true. ST_OnOff spells false as `"0"`,
/// `"false"` or `"off"`, and true as `"1"`, `"true"` or `"on"` -- an
/// unrecognised value is read as true, on the same not-off default. The two
/// boolean run properties (`w:b`, `w:i`) share this reading.
fn bool_prop(attrs: &[(String, String)]) -> bool {
    match attr_val(attrs, "val") {
        None => true,
        Some(v) => !matches!(v, "0" | "false" | "off"),
    }
}

/// OOXML allows UTF-8 and UTF-16, and a UTF-16 part need not carry a byte
/// order mark: its first character is always `<`, which gives the order away.
/// Anything else is refused, because replacing unreadable bytes loses text
/// without saying so.
fn decode_part(name: &str, bytes: &[u8]) -> Result<String, String> {
    let units = |read: fn([u8; 2]) -> u16| {
        let pairs = bytes.chunks_exact(2);
        if !pairs.remainder().is_empty() {
            return None;
        }
        String::from_utf16(&pairs.map(|pair| read([pair[0], pair[1]])).collect::<Vec<_>>()).ok()
    };
    let text = match bytes {
        [0xff, 0xfe, ..] | [b'<', 0, ..] => units(u16::from_le_bytes),
        [0xfe, 0xff, ..] | [0, b'<', ..] => units(u16::from_be_bytes),
        _ => std::str::from_utf8(bytes).ok().map(str::to_string),
    };
    text.ok_or_else(|| format!("{name}: the text encoding is not UTF-8 or UTF-16"))
}

/// Content the prose walk or its loss counters can act on. A paragraph or a run
/// is not on the list: it may hold only what this module cannot read.
const READABLE: [&str; 11] = [
    "t", "tbl", "sym", "br", "cr", "tab", "noBreakHyphen", "drawing", "pict",
    "footnoteReference", "endnoteReference",
];

fn readable(nodes: &[Node]) -> bool {
    nodes.iter().any(|node| match node {
        Node::Element { name, children, .. } => {
            READABLE.contains(&name.as_str()) || readable(children)
        }
        Node::Text(_) => false,
    })
}

/// `mc:AlternateContent` holds one piece of content written several ways.
/// Exactly one is kept, here, so that no later walk can count or read it
/// twice: the first `mc:Choice` this module can read, otherwise the
/// `mc:Fallback`. Word writes many emoji as a choice only newer readers know,
/// with the character itself in the fallback.
fn resolve_alternates(nodes: Vec<Node>) -> Vec<Node> {
    let mut out = Vec::with_capacity(nodes.len());
    for node in nodes {
        match node {
            Node::Element { name, children, .. } if name == "AlternateContent" => {
                let mut picked = Vec::new();
                for option in children {
                    let Node::Element { name, children, .. } = option else { continue; };
                    if (name == "Choice" && readable(&children)) || name == "Fallback" {
                        picked = children;
                        break;
                    }
                }
                out.extend(resolve_alternates(picked));
            }
            Node::Element { name, attrs, children } => {
                out.push(Node::Element { name, attrs, children: resolve_alternates(children) });
            }
            text => out.push(text),
        }
    }
    out
}

fn read_part(name: &str, bytes: &[u8]) -> Result<Vec<Node>, String> {
    Ok(resolve_alternates(build_tree(&decode_part(name, bytes)?)?))
}

// ------------------------------------------------------------- styles.xml

/// One paragraph style: its human name (for the `heading N` / `title`
/// match) and its own `w:outlineLvl`, when the style carries one rather
/// than every paragraph using it repeating it.
#[derive(Debug, Default, Clone)]
struct StyleInfo {
    name: String,
    outline_lvl: Option<u32>,
    based_on: Option<String>,
    numbering: Option<bool>,
}

type StyleMap = HashMap<String, StyleInfo>;

fn parse_styles(tree: &[Node]) -> StyleMap {
    let mut out = StyleMap::new();
    collect_styles(tree, &mut out);
    out
}

fn collect_styles(nodes: &[Node], out: &mut StyleMap) {
    for node in nodes {
        let Node::Element { name, attrs, children } = node else {
            continue;
        };
        if name == "style" {
            if let Some(id) = attr_val(attrs, "styleId") {
                let mut info = StyleInfo::default();
                for child in children {
                    let Node::Element { name: n2, attrs: a2, children: c2 } = child else {
                        continue;
                    };
                    match n2.as_str() {
                        "name" => {
                            if let Some(v) = attr_val(a2, "val") {
                                info.name = v.to_string();
                            }
                        }
                        "basedOn" => info.based_on = attr_val(a2, "val").map(str::to_string),
                        "pPr" => {
                            for pc in c2 {
                                if let Node::Element { name: n3, attrs: a3, children: c3 } = pc {
                                    match n3.as_str() {
                                        "outlineLvl" => info.outline_lvl = attr_val(a3, "val").and_then(parse_outline_lvl),
                                        "numPr" => info.numbering = numbering_in(c3),
                                        _ => {}
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
                out.insert(id.to_string(), info);
            }
        }
        collect_styles(children, out);
    }
}

/// Whether a `w:numPr` names a list. `0` takes numbering off again, and a level
/// alone leaves the list to the style below.
fn numbering_in(num_pr: &[Node]) -> Option<bool> {
    num_pr.iter().find_map(|node| match node {
        Node::Element { name, attrs, .. } if name == "numId" => attr_val(attrs, "val").map(|id| id != "0"),
        _ => None,
    })
}

/// The numbering a style gives its paragraphs, its own or inherited.
fn style_numbering(style_id: Option<&str>, styles: &StyleMap) -> bool {
    let mut style = style_id.and_then(|id| styles.get(id));
    // A damaged file can name styles in a circle.
    for _ in 0..styles.len() {
        let Some(info) = style else { return false; };
        if let Some(numbered) = info.numbering { return numbered; }
        style = info.based_on.as_deref().and_then(|id| styles.get(id));
    }
    false
}

/// A style's `w:name`, lowercased and with runs of whitespace collapsed to
/// one space -- so `"Heading  1"` and `"heading 1"` resolve identically,
/// which is the form both Word's own English styles and pandoc's use.
fn normalize_style_name(s: &str) -> String {
    s.to_lowercase().split_whitespace().collect::<Vec<_>>().join(" ")
}

fn heading_n_from_name(name: &str) -> Option<usize> {
    let rest = name.strip_prefix("heading ")?;
    rest.parse::<usize>().ok().filter(|n| (1..=9).contains(n))
}

/// What a paragraph's own style, plus its own `w:outlineLvl`, resolve to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HeadingKind {
    Title,
    Level(usize),
}

/// Decision 3's resolution order: the style's NAME first (`title` or
/// `heading N`), the style's own `outlineLvl` next, the paragraph's own
/// `outlineLvl` last. The id itself never decides -- it is what Word
/// localizes.
fn resolve_heading(style_id: Option<&str>, own_outline: Option<u32>, styles: &StyleMap) -> Option<HeadingKind> {
    if let Some(id) = style_id {
        if let Some(info) = styles.get(id) {
            let name = normalize_style_name(&info.name);
            if name == "title" {
                return Some(HeadingKind::Title);
            }
            if let Some(n) = heading_n_from_name(&name) {
                return Some(HeadingKind::Level(n));
            }
            if let Some(lvl) = info.outline_lvl {
                return Some(HeadingKind::Level(lvl as usize + 1));
            }
        }
    }
    own_outline.map(|lvl| HeadingKind::Level(lvl as usize + 1))
}

// ------------------------------------------------------------- run content

/// Word stores this as an element of its own rather than as text.
const NO_BREAK_HYPHEN: char = '\u{2011}';

/// A page or column break, until `settle_page_breaks` decides what it was. XML
/// cannot carry this character, so no prose can hold one.
const PAGE_BREAK: char = '\u{c}';

/// Text and manual line breaks share the editor's supported text-node shape.
/// A break carries its run's marks just like the surrounding text.
#[derive(Debug, Clone, PartialEq, Eq)]
struct RunOut {
    note: Option<String>,
    text: String,
    strong: bool,
    em: bool,
    underline: bool,
}

struct NoteBody {
    body: String,
    formatted: bool,
    guides: u64,
    drawings: bool,
    symbols: u64,
    equations: u64,
    paragraphs: usize,
    /// The last paragraph's end is a tracked deletion, so the next one goes on
    /// in the same line.
    joins: bool,
    revisions: u64,
}

type NoteBodies = HashMap<(String, String), NoteBody>;

fn flatten_note(nodes: &[Node], result: &mut NoteBody) {
    for node in nodes {
        let Node::Element { name, attrs, children } = node else { continue; };
        match name.as_str() {
            "del" | "moveFrom" | "footnoteRef" | "endnoteRef" => {},
            "ruby" => {
                result.guides += 1;
                for child in children {
                    if matches!(child, Node::Element { name, .. } if name == "rubyBase") {
                        flatten_note(std::slice::from_ref(child), result);
                    }
                }
            },
            "drawing" | "pict" | "object" => result.drawings = true,
            "oMath" => {
                let text = equation(children);
                result.equations += u64::from(!text.is_empty());
                result.body.push_str(&text);
            },
            "t" => result.body.extend(children.iter().filter_map(text_of)),
            "br" | "cr" => result.body.push('\n'),
            "noBreakHyphen" => result.body.push(NO_BREAK_HYPHEN),
            "sym" | "symEx" => result.body.push(symbol(attrs).unwrap_or_else(|| {
                result.symbols += 1;
                char::REPLACEMENT_CHARACTER
            })),
            "tab" | "ptab" if !result.body.is_empty() => result.body.push(' '),
            "tab" | "ptab" => {},
            "p" => {
                if result.paragraphs > 0 && !result.joins { result.body.push('\n'); }
                result.paragraphs += 1;
                result.joins = end_deleted(children);
                flatten_note(children, result);
            },
            "r" if children.iter().any(|node| matches!(node, Node::Element { name, .. } if matches!(name.as_str(), "footnoteRef" | "endnoteRef"))) => {
                for child in children {
                    if !matches!(child, Node::Element { name, .. } if name == "rPr") {
                        flatten_note(std::slice::from_ref(child), result);
                    }
                }
            },
            "rPr" | "pPr" => {
                result.formatted |= children.iter().any(|node| matches!(node, Node::Element { name, .. } if !matches!(name.as_str(), "pStyle")));
            },
            "footnoteReference" | "endnoteReference" => result.formatted = true,
            _ => {
                result.formatted |= matches!(name.as_str(), "hyperlink" | "fldSimple" | "instrText" | "tbl");
                flatten_note(children, result);
            },
        }
    }
}

/// An ID is a number, and `01` is the same one as `1`.
fn note_id(raw: &str) -> String {
    raw.trim().parse::<i64>().map_or_else(|_| raw.to_string(), |id| id.to_string())
}

fn note_bodies(entries: &[(String, Vec<u8>)]) -> Result<NoteBodies, String> {
    let mut result = HashMap::new();
    for (part, element, reference) in [
        ("word/footnotes.xml", "footnote", "footnoteReference"),
        ("word/endnotes.xml", "endnote", "endnoteReference"),
    ] {
        let Some((_, bytes)) = entries.iter().find(|(name, _)| name == part) else { continue; };
        let tree = read_part(part, bytes)?;
        let Some(Node::Element { children, .. }) = tree.iter().find(|node| matches!(node, Node::Element { name, .. } if name == &format!("{element}s"))) else { return Err(format!("{part}: missing note root")); };
        for node in children {
            let Node::Element { name, attrs, children } = node else { continue; };
            if name != element { continue; }
            match attr_val(attrs, "type") {
                Some("separator" | "continuationSeparator" | "continuationNotice") => continue,
                None | Some("normal") => {},
                Some(_) => return Err(format!("{part}: unsupported note type")),
            }
            let Some(id) = attr_val(attrs, "id") else { return Err(format!("{part}: note without ID")); };
            let mut note = NoteBody { body: String::new(), formatted: false, guides: 0, drawings: false, symbols: 0, equations: 0, paragraphs: 0, joins: false, revisions: count_revisions(children) };
            flatten_note(children, &mut note);
            if note.body.len() > crate::store::document_format::MAX_ATTRIBUTE_BYTES {
                return Err(format!("{part}: note {id} exceeds the plain-text note limit"));
            }
            if result.insert((reference.to_string(), note_id(id)), note).is_some() { return Err(format!("{part}: duplicate note ID {id}")); }
        }
    }
    Ok(result)
}

fn check_note_expansion(tree: &[Node], notes: &NoteBodies) -> Result<(), String> {
    fn visit(nodes: &[Node], notes: &NoteBodies, total: &mut usize) -> Result<(), String> {
        for node in nodes {
            if let Node::Element { name, attrs, children } = node {
                if matches!(name.as_str(), "footnoteReference" | "endnoteReference") {
                    let key = (name.clone(), note_id(attr_val(attrs, "id").unwrap_or("")));
                    if let Some(note) = notes.get(&key) {
                        *total = total.checked_add(note.body.len()).ok_or("note body expansion exceeds limit")?;
                        if *total > MAX_PACKAGE_EXPANDED_BYTES {
                            return Err(format!("note body expansion exceeds {MAX_PACKAGE_EXPANDED_BYTES} bytes; refusing to import"));
                        }
                    }
                }
                visit(children, notes, total)?;
            }
        }
        Ok(())
    }
    visit(tree, notes, &mut 0)
}

/// A run's marks, from its own `w:rPr` (`w:b`, `w:i`, `w:u`), each read
/// independently: an `<w:rPr>` with no `w:b` at all leaves bold false,
/// exactly as a plain run's absent `<w:rPr>` does in `docx.rs`'s own
/// output.
fn run_marks(children: &[Node]) -> (bool, bool, bool) {
    let mut strong = false;
    let mut em = false;
    let mut underline = false;
    for c in children {
        let Node::Element { name, children: rpr, .. } = c else {
            continue;
        };
        if name != "rPr" {
            continue;
        }
        for rc in rpr {
            if let Node::Element { name: n2, attrs, .. } = rc {
                match n2.as_str() {
                    "b" => strong = bool_prop(attrs),
                    "i" => em = bool_prop(attrs),
                    "u" => underline = attr_val(attrs, "val").map(|v| v != "none").unwrap_or(true),
                    _ => {}
                }
            }
        }
    }
    (strong, em, underline)
}

/// The Symbol font's characters from 0x20 and from 0xA0, as Adobe published
/// them. A space stands where the font has a piece of a larger sign.
const SYMBOL_LOW: &str = " !∀#∃%&∋()∗+,−./0123456789:;<=>?≅ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ[∴]⊥_ αβχδεφγηιϕκλμνοπθρστυϖωξψζ{|}∼";
const SYMBOL_HIGH: &str = "€ϒ′≤⁄∞ƒ♣♦♥♠↔←↑→↓°±″≥×∝∂•÷≠≡≈…  ↵ℵℑℜ℘⊗⊕∅∩∪⊃⊇⊄⊂⊆∈∉∠∇®©™∏√⋅¬∧∨⇔⇐⇑⇒⇓◊〈®©™∑           〉∫";

/// The character of a `w:sym` or `w16se:symEx`, or None when only its font
/// knows. A font without Unicode names keeps its signs at U+F020 to U+F0FF. Of
/// Wingdings this reads the signs Word itself puts in for `-->` and `:)`.
fn symbol(attrs: &[(String, String)]) -> Option<char> {
    let code = u32::from_str_radix(attr_val(attrs, "char")?.trim(), 16).ok()?;
    let c = char::from_u32(code)?;
    if c.is_control() || c.is_whitespace() { return None; }
    let font = attr_val(attrs, "font").unwrap_or_default().trim().to_ascii_lowercase();
    let own = matches!(font.as_str(), "symbol" | "webdings" | "wingdings" | "wingdings 2" | "wingdings 3");
    let at = match code {
        0xF020..=0xF0FF => code - 0xF000,
        0xE000..=0xF8FF | 0xF0000.. => return None,
        0x20..=0xFF if own => code,
        _ => return Some(c),
    };
    match (font.as_str(), at) {
        ("symbol", 0x20..=0x7E) => SYMBOL_LOW.chars().nth(at as usize - 0x20),
        ("symbol", 0xA0..) => SYMBOL_HIGH.chars().nth(at as usize - 0xA0),
        ("wingdings", 0x4A) => Some('☺'),
        ("wingdings", 0x4B) => Some('\u{1f610}'),
        ("wingdings", 0x4C) => Some('☹'),
        ("wingdings", 0xDF) => Some('←'),
        ("wingdings", 0xE0) => Some('→'),
        ("wingdings", 0xE7) => Some('⇐'),
        ("wingdings", 0xE8) => Some('⇒'),
        ("wingdings", 0xF3) => Some('⇔'),
        _ => None,
    }.filter(|c| *c != ' ')
}

fn text_of(node: &Node) -> Option<&str> {
    match node {
        Node::Text(t) => Some(t.as_str()),
        _ => None,
    }
}

/// An equation on one line, the way one is typed: `(a+b)/2`, `x^2`, `√(x+1)`.
/// Everything that stands above, below or around something else is written with
/// signs, because without them the words of it say something different.
fn equation(nodes: &[Node]) -> String {
    /// One sign or one number stands alone; anything longer needs parentheses.
    fn group(text: String) -> String {
        let alone = text.chars().count() == 1 || text.chars().all(|c| c.is_ascii_digit());
        let mut depth = 0;
        let mut closed = 0;
        for c in text.chars() {
            depth += i32::from(c == '(') - i32::from(c == ')');
            closed += i32::from(depth == 0);
        }
        // Nothing but the last sign closes the parenthesis it opens with.
        if alone || text.starts_with('(') && closed == 1 { text } else { format!("({text})") }
    }
    fn script(sign: char, text: String) -> String {
        if text.is_empty() { text } else { format!("{sign}{}", group(text)) }
    }
    /// Whatever this does not name is a wrapper, and its content stands beside
    /// its neighbors.
    fn pieces<'a>(nodes: &'a [Node], out: &mut Vec<&'a Node>) {
        for node in nodes {
            let Node::Element { name, children, .. } = node else { continue; };
            match name.as_str() {
                "r" | "f" | "sSup" | "sSub" | "sSubSup" | "sPre" | "limLow" | "limUpp" | "rad" | "nary" | "func" | "acc" | "d" | "m"
                    | "bar" | "groupChr" | "eqArr" => out.push(node),
                "del" | "moveFrom" => {}
                _ if name.ends_with("Pr") => {}
                _ => pieces(children, out),
            }
        }
    }
    let mut out = String::new();
    // Where a fraction at the end of `out` starts, or another construct that
    // ends in a number.
    let mut fraction: Option<usize> = None;
    let mut number: Option<usize> = None;
    let mut content = Vec::new();
    pieces(nodes, &mut content);
    // What is typed in one go can lie in several runs, `.` in one and `5` in
    // the next.
    let mut said: Vec<(&str, String)> = Vec::new();
    for node in content {
        let Node::Element { name, children, .. } = node else { continue; };
        let parts = |wanted: &str| children.iter().filter_map(|child| match child {
            Node::Element { name, children, .. } if name == wanted => Some(children.as_slice()),
            _ => None,
        }).collect::<Vec<_>>();
        let part = |wanted: &str| parts(wanted).first().map(|nodes| equation(nodes)).unwrap_or_default();
        // A property of this construct, such as the sign of a sum.
        let property = |wanted: &str| parts(&format!("{name}Pr")).into_iter().flatten().find_map(|child| match child {
            Node::Element { name, attrs, .. } if name == wanted => Some(attr_val(attrs, "val").unwrap_or_default().to_string()),
            _ => None,
        });
        let rows = |wanted: &str| parts(wanted).into_iter().map(equation).collect::<Vec<_>>();
        let text = match name.as_str() {
            "r" => children.iter().filter_map(|child| match child {
                Node::Element { name, children, .. } if name == "t" => Some(children.iter().filter_map(text_of).collect::<String>()),
                Node::Element { name, .. } if name == "br" => Some(" ".to_string()),
                _ => None,
            }).collect(),
            "f" => {
                let bar = if property("type").as_deref() == Some("noBar") { '¦' } else { '/' };
                format!("{}{bar}{}", group(part("num")), group(part("den")))
            }
            "sSup" => format!("{}{}", group(part("e")), script('^', part("sup"))),
            "sSub" => format!("{}{}", group(part("e")), script('_', part("sub"))),
            "sSubSup" => format!("{}{}{}", group(part("e")), script('_', part("sub")), script('^', part("sup"))),
            "sPre" => format!("{}{}{}", script('_', part("sub")), script('^', part("sup")), group(part("e"))),
            "limLow" => format!("{}{}", part("e"), script('_', part("lim"))),
            "limUpp" => format!("{}{}", part("e"), script('^', part("lim"))),
            "rad" => match part("deg") {
                degree if degree.is_empty() => format!("√{}", group(part("e"))),
                degree => format!("{}^(1/{})", group(part("e")), group(degree)),
            },
            "nary" => format!("{}{}{} {}", property("chr").unwrap_or_else(|| "∫".into()),
                script('_', part("sub")), script('^', part("sup")), part("e")),
            "func" => format!("{} {}", part("fName"), part("e")),
            "acc" => format!("{}{}", group(part("e")), property("chr").unwrap_or_else(|| "\u{302}".into())),
            "d" => format!("{}{}{}", property("begChr").unwrap_or_else(|| "(".into()),
                rows("e").join(&property("sepChr").unwrap_or_else(|| "|".into())),
                property("endChr").unwrap_or_else(|| ")".into())),
            "m" => parts("mr").into_iter().map(|row| row.iter().filter_map(|cell| match cell {
                // An empty cell still has its place.
                Node::Element { name, children, .. } if name == "e" => Some(equation(children)),
                _ => None,
            }).collect::<Vec<_>>().join(", ")).collect::<Vec<_>>().join("; "),
            "bar" => {
                let line = if property("pos").as_deref() == Some("top") { '\u{305}' } else { '\u{332}' };
                part("e").chars().flat_map(|c| [c, line]).collect()
            }
            "groupChr" => format!("{}{}", property("chr").unwrap_or_else(|| "\u{23df}".into()), group(part("e"))),
            _ => rows("e").join("; "),
        };
        if text.is_empty() { continue; }
        match said.last_mut() {
            Some((last, before)) if *last == "r" && name == "r" => before.push_str(&text),
            _ => said.push((name, text)),
        }
    }
    for (name, text) in said {
        // `1/2` and then `x` would read as `1/(2x)`.
        let adjoins = |c: char| c.is_alphanumeric() || matches!(c, '(' | '√');
        // `x^2` and then `3` would read as `x^23`.
        let digit = |c: char| c.is_numeric();
        // `.5` goes on with a number as `5` does.
        let goes_on = text.strip_prefix(['.', ',', '٫']).unwrap_or(&text).starts_with(digit);
        if let Some(start) = fraction.filter(|_| goes_on || text.starts_with(adjoins)).or(number.filter(|_| goes_on)) {
            out.insert(start, '(');
            out.push(')');
        }
        let after = out.ends_with(|c: char| c.is_alphanumeric() || c == ')');
        // So would `2` and then `10^3`, and `x` takes the signs before a letter for its own.
        let joins = name != "r" && out.ends_with(digit) && text.starts_with(digit) || name == "sPre" && after;
        fraction = None;
        number = None;
        if name == "f" && after || joins {
            out.push_str(&format!("({text})"));
        } else {
            if name == "f" { fraction = Some(out.len()); }
            else if name != "r" && text.ends_with(digit) { number = Some(out.len()); }
            out.push_str(&text);
        }
    }
    out
}

/// A whole paragraph's content, walked once: runs (their marks and their
/// `w:t`/`w:br`/`w:cr`/`w:tab`/`w:noBreakHyphen`), transparent wrappers (`w:hyperlink`,
/// `w:fldSimple`, `w:ins`, and anything this walker does not name, on
/// decision 2's rule), and the LOSS elements, counted where they are
/// actually met -- `w:drawing`/`w:pict`/`w:footnoteReference`/
/// `w:endnoteReference`/`w:instrText` inside a run, `w:hyperlink`/
/// `w:fldSimple` beside one. `w:pPr` is skipped
/// outright: it is metadata the caller has already read, never content.
/// `w:del` and `w:moveFrom` are skipped WHOLE: deleted text stays absent,
/// and moved text is kept only at its `w:moveTo` destination.
/// `resolve_alternates` has already reduced each `mc:AlternateContent` to one
/// version.
fn walk_para_content(nodes: &[Node], out: &mut Vec<RunOut>, losses: &mut Losses, notes: Option<&NoteBodies>) {
    for node in nodes {
        let Node::Element { name, children, .. } = node else {
            continue;
        };
        match name.as_str() {
            "pPr" => {}
            "r" => {
                let (strong, em, underline) = run_marks(children);
                let mut custom_mark = false;
                for c in children {
                    let Node::Element { name: n2, attrs, children: cc } = c else {
                        continue;
                    };
                    match n2.as_str() {
                        "rPr" => {}
                        "t" | "sym" | "symEx" if custom_mark => { custom_mark = false; }
                        "t" => {
                            let text: String = cc.iter().filter_map(text_of).collect();
                            if !text.is_empty() {
                                out.push(RunOut { note: None, text, strong, em, underline });
                            }
                        }
                        "sym" | "symEx" => out.push(RunOut {
                            note: None,
                            text: symbol(attrs).unwrap_or_else(|| {
                                losses.symbols += 1;
                                char::REPLACEMENT_CHARACTER
                            }).to_string(),
                            strong,
                            em,
                            underline,
                        }),
                        "noBreakHyphen" => out.push(RunOut {
                            note: None,
                            text: NO_BREAK_HYPHEN.to_string(),
                            strong,
                            em,
                            underline,
                        }),
                        "br" | "cr" => out.push(RunOut {
                            note: None,
                            text: match attr_val(attrs, "type") {
                                Some("page" | "column") => PAGE_BREAK.to_string(),
                                _ => "\n".to_string(),
                            },
                            strong,
                            em,
                            underline,
                        }),
                        "tab" | "ptab" => out.push(RunOut {
                            note: None,
                            text: " ".to_string(),
                            strong,
                            em,
                            underline,
                        }),
                        "drawing" | "pict" => losses.pictures += 1,
                        "object" => losses.embedded += 1,
                        "footnoteReference" | "endnoteReference" => {
                            let Some(notes) = notes else {
                                losses.notes += 1;
                                continue;
                            };
                            custom_mark = attr_val(attrs, "customMarkFollows").is_some_and(|value| matches!(value, "1" | "true" | "on"));
                            let key = (n2.clone(), note_id(attr_val(attrs, "id").unwrap_or("")));
                            let body = if let Some(note) = notes.get(&key) {
                                losses.note_formatting += u64::from(note.formatted);
                                losses.phonetic_guides += note.guides;
                                losses.note_drawings += u64::from(note.drawings);
                                losses.symbols += note.symbols;
                                losses.equations += note.equations;
                                note.body.clone()
                            } else {
                                losses.missing_note_bodies += 1;
                                String::new()
                            };
                            out.push(RunOut { note: Some(body), text: String::new(), strong: false, em: false, underline: false });
                        },
                        "instrText" => losses.fields += 1,
                        "ruby" => {
                            losses.phonetic_guides += 1;
                            for base in cc {
                                if matches!(base, Node::Element { name, .. } if name == "rubyBase") {
                                    walk_para_content(std::slice::from_ref(base), out, losses, notes);
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            "hyperlink" => {
                losses.links += 1;
                walk_para_content(children, out, losses, notes);
            }
            "fldSimple" => {
                losses.fields += 1;
                walk_para_content(children, out, losses, notes);
            }
            "subDoc" => losses.embedded += 1,
            "oMath" => {
                let text = equation(children);
                if !text.is_empty() {
                    losses.equations += 1;
                    out.push(RunOut { note: None, text, strong: false, em: false, underline: false });
                }
            }
            "ins" => walk_para_content(children, out, losses, notes),
            "del" | "moveFrom" => {}
            _ => walk_para_content(children, out, losses, notes),
        }
    }
}

/// A page break at either end of a paragraph only says where the next page
/// starts, and every chapter Word opens on a fresh page would otherwise begin
/// with an empty line. One between words still separates them.
fn settle_page_breaks(runs: &mut Vec<RunOut>) {
    fn drop_edge<'a>(runs: impl Iterator<Item = &'a mut RunOut>) {
        for run in runs {
            if run.note.is_some() || !run.text.chars().all(|c| c == PAGE_BREAK) { return; }
            run.text.clear();
        }
    }
    drop_edge(runs.iter_mut());
    drop_edge(runs.iter_mut().rev());
    runs.retain(|run| run.note.is_some() || !run.text.is_empty());
    for run in runs { run.text = run.text.replace(PAGE_BREAK, "\n"); }
}

/// Adjacent runs with identical marks, including manual breaks, merge into
/// one text node, matching the editor's canonical representation.
fn merge_runs(runs: Vec<RunOut>) -> Vec<RunOut> {
    let mut out: Vec<RunOut> = Vec::new();
    for r in runs {
        if let Some(previous) = out.last_mut() {
            if previous.note.is_none() && r.note.is_none() && previous.strong == r.strong && previous.em == r.em && previous.underline == r.underline {
                previous.text.push_str(&r.text);
                continue;
            }
        }
        out.push(r);
    }
    out
}

/// A run list as one ProseMirror paragraph node, in the fixed mark order
/// `strong`, `em`, `underline`. Manual breaks count as content even when
/// the paragraph contains no other text.
fn build_pm_paragraph(merged: &[RunOut]) -> Option<serde_json::Value> {
    let mut content = Vec::new();
    let mut has_content = false;
    for RunOut { note, text, strong, em, underline } in merged {
        if let Some(body) = note {
            content.push(json!({"type":"endnote","attrs":{"id":uuid::Uuid::now_v7().to_string(),"fmt":"text","body":body}}));
            has_content = true;
            continue;
        }
        if text.is_empty() {
            continue;
        }
        if !text.trim().is_empty() || text.contains('\n') {
            has_content = true;
        }
        let mut marks = Vec::new();
        if *strong {
            marks.push(json!({"type": "strong"}));
        }
        if *em {
            marks.push(json!({"type": "em"}));
        }
        if *underline {
            marks.push(json!({"type": "underline"}));
        }
        let mut node = json!({"type": "text", "text": text});
        if !marks.is_empty() {
            node["marks"] = json!(marks);
        }
        content.push(node);
    }
    (has_content && !content.is_empty()).then(|| json!({"type": "paragraph", "content": content}))
}

/// Headings are plain strings, with manual breaks represented as spaces.
fn plain_text(runs: &[RunOut]) -> String {
    runs.iter().map(|r| r.text.replace('\n', " ")).collect()
}

// -------------------------------------------------------------- paragraphs

/// One `w:p`, classified: its heading kind if it has one, its own text (for
/// a heading) or its ProseMirror paragraph node (for prose).
struct ParaClass {
    kind: Option<HeadingKind>,
    heading_text: Option<String>,
    prose: Option<serde_json::Value>,
    /// `w:numPr` was on the paragraph, and its text: what
    /// `drop_generated_contents` needs to recognise a table of contents this
    /// application (or pandoc, from this application's Markdown) generated.
    /// None when the paragraph holds a note, which no generated list does.
    list_text: Option<String>,
    /// The paragraph's text when its style says it is a line of a generated
    /// contents page. None when it holds a note.
    contents_entry: Option<String>,
    /// Whether the style says this is the author's line of an export.
    byline: bool,
}

/// The style `docx::publication` gives an explicit scene break, by name: the
/// id is what Word localizes.
fn is_scene_break(style_id: Option<&str>, styles: &StyleMap, text: &str) -> bool {
    text.trim() == crate::docx::SCENE_BREAK_TEXT && has_style(style_id, styles, crate::docx::SCENE_BREAK_STYLE_NAME)
}

fn has_style(style_id: Option<&str>, styles: &StyleMap, name: &str) -> bool {
    style_id.and_then(|id| styles.get(id))
        .is_some_and(|info| normalize_style_name(&info.name) == normalize_style_name(name))
}

/// `joined` is the content of the paragraphs before this one whose end was
/// deleted: their words belong to this paragraph, which keeps its own style.
fn parse_p(joined: &[&[Node]], children: &[Node], styles: &StyleMap, losses: &mut Losses, notes: Option<&NoteBodies>) -> ParaClass {
    let mut style_id: Option<String> = None;
    let mut own_outline: Option<u32> = None;
    let mut numbered: Option<bool> = None;
    for c in children {
        let Node::Element { name, children: pc, .. } = c else {
            continue;
        };
        if name != "pPr" {
            continue;
        }
        for p in pc {
            if let Node::Element { name: n2, attrs, children: list } = p {
                match n2.as_str() {
                    "pStyle" => style_id = attr_val(attrs, "val").map(str::to_string),
                    "outlineLvl" => own_outline = attr_val(attrs, "val").and_then(parse_outline_lvl),
                    "numPr" => numbered = numbering_in(list),
                    _ => {}
                }
            }
        }
    }
    let kind = resolve_heading(style_id.as_deref(), own_outline, styles);
    // Heading styles often name a list that prints nothing, so only a heading's
    // own numbering counts.
    let is_list = numbered.unwrap_or_else(|| kind.is_none() && style_numbering(style_id.as_deref(), styles));
    if is_list {
        losses.lists += 1;
    }
    let mut runs = Vec::new();
    for part in joined { walk_para_content(part, &mut runs, losses, notes); }
    walk_para_content(children, &mut runs, losses, notes);
    settle_page_breaks(&mut runs);
    let merged = merge_runs(runs);
    let plain = merged.iter().all(|run| run.note.is_none()).then(|| plain_text(&merged));
    // The break is a node only a document with owned notes can hold; the older
    // policy keeps the asterisks.
    if notes.is_some() && plain.as_deref().is_some_and(|text| is_scene_break(style_id.as_deref(), styles, text)) {
        return ParaClass { kind: None, heading_text: None, prose: Some(json!({"type": "scene_break"})), list_text: None, contents_entry: None, byline: false };
    }
    match kind {
        Some(_) => ParaClass {
            kind,
            // Trimmed exactly as `import::title_text` reads a Markdown
            // heading back: a run of leading/trailing spaces a writer left
            // around a heading's text is not part of the title.
            heading_text: Some(plain_text(&merged).trim().to_string()),
            prose: notes.and_then(|_| build_pm_paragraph(&merged.iter().filter(|run| run.note.is_some()).cloned().collect::<Vec<_>>())),
            list_text: None,
            contents_entry: None,
            byline: false,
        },
        None => ParaClass {
            kind: None,
            heading_text: None,
            prose: build_pm_paragraph(&merged),
            // A generated contents page is numbered line by line. Lines a style
            // numbers are the writer's own, even when they match the headings.
            list_text: plain.clone().filter(|_| numbered == Some(true)),
            contents_entry: plain.filter(|_| has_style(style_id.as_deref(), styles, crate::docx::CONTENTS_ENTRY_STYLE_NAME)),
            byline: has_style(style_id.as_deref(), styles, crate::docx::BYLINE_STYLE_NAME),
        },
    }
}

/// Whether the end of the paragraph is itself a tracked deletion, which joins
/// it to the next one. A moved paragraph's end goes the same way.
fn end_deleted(children: &[Node]) -> bool {
    let has = |nodes: &[Node], wanted: &[&str]| nodes.iter().any(|node|
        matches!(node, Node::Element { name, .. } if wanted.contains(&name.as_str())));
    children.iter().any(|node| matches!(node, Node::Element { name, children, .. } if name == "pPr"
        && children.iter().any(|node| matches!(node, Node::Element { name, children, .. }
            if name == "rPr" && has(children, &["del", "moveFrom"])))))
}

fn paragraphs(tree: &[Node], styles: &StyleMap, losses: &mut Losses, notes: Option<&NoteBodies>) -> Vec<ParaClass> {
    let mut out = Vec::new();
    let mut joined = Vec::new();
    walk_body(tree, styles, losses, &mut out, &mut joined, notes);
    end_joined(&mut joined, styles, losses, &mut out, notes);
    out
}

/// Nothing follows for these paragraphs to join, so they end here.
fn end_joined(joined: &mut Vec<&[Node]>, styles: &StyleMap, losses: &mut Losses, out: &mut Vec<ParaClass>, notes: Option<&NoteBodies>) {
    if let Some(last) = joined.pop() {
        out.push(parse_p(joined, last, styles, losses, notes));
        joined.clear();
    }
}

/// The document body's paragraphs, in order. `w:tbl` at body level is
/// skipped WHOLE and counted once (decision 6); `w:moveFrom` is skipped so
/// moved paragraphs are kept only at their destination. Every other wrapper --
/// `w:body` itself, `w:sdt`, `w:sectPr`'s siblings -- is walked through, on
/// decision 2's rule.
fn walk_body<'a>(nodes: &'a [Node], styles: &StyleMap, losses: &mut Losses, out: &mut Vec<ParaClass>, joined: &mut Vec<&'a [Node]>, notes: Option<&NoteBodies>) {
    for node in nodes {
        let Node::Element { name, children, .. } = node else {
            continue;
        };
        match name.as_str() {
            "p" if end_deleted(children) => joined.push(children),
            "p" => {
                out.push(parse_p(joined, children, styles, losses, notes));
                joined.clear();
            }
            "tbl" => {
                end_joined(joined, styles, losses, out, notes);
                losses.tables += 1;
            }
            "altChunk" => {
                end_joined(joined, styles, losses, out, notes);
                losses.embedded += 1;
            }
            // Word keeps an equation inside a paragraph; the format also allows
            // one beside them.
            "oMath" | "oMathPara" => {
                out.push(parse_p(joined, std::slice::from_ref(node), styles, losses, notes));
                joined.clear();
            }
            "sectPr" => {}
            "moveFrom" => {}
            _ => walk_body(children, styles, losses, out, joined, notes),
        }
    }
}

/// Count review markup independently of the prose walk. That walk skips
/// deleted text, move sources and tables, but their revision markers still need disclosure.
fn count_revisions(nodes: &[Node]) -> u64 {
    nodes.iter().map(|node| match node {
        Node::Element { name, children, .. } => {
            let here = matches!(name.as_str(),
                "ins" | "del" | "moveFrom" | "moveTo" |
                "pPrChange" | "rPrChange" | "sectPrChange" |
                "tblPrChange" | "tblPrExChange" | "trPrChange" |
                "tcPrChange" | "tblGridChange" | "numberingChange" |
                "cellIns" | "cellDel" | "cellMerge" |
                "customXmlIns" | "customXmlDel" |
                "customXmlMoveFrom" | "customXmlMoveTo") as u64;
            here.saturating_add(count_revisions(children))
        }
        Node::Text(_) => 0,
    }).fold(0u64, u64::saturating_add)
}

/// Each comment once. One placed at a point has a reference and no range.
fn count_comments(tree: &[Node]) -> u64 {
    fn visit<'a>(nodes: &'a [Node], ids: &mut std::collections::HashSet<Option<&'a str>>) {
        for node in nodes {
            let Node::Element { name, attrs, children } = node else { continue; };
            if matches!(name.as_str(), "commentRangeStart" | "commentReference") { ids.insert(attr_val(attrs, "id")); }
            visit(children, ids);
        }
    }
    let mut ids = Default::default();
    visit(tree, &mut ids);
    ids.len() as u64
}

// ---------------------------------------------------------------- sections

/// Paragraphs grouped the way `import.rs::sections` groups Markdown lines:
/// one section per heading (or the preamble, `kind: None`, always first),
/// carrying every prose paragraph that followed it up to the next heading.
struct DocxSection {
    kind: Option<HeadingKind>,
    heading_text: Option<String>,
    paragraphs: Vec<serde_json::Value>,
    /// The texts of the section's list paragraphs, when EVERY prose
    /// paragraph in it is one. None as soon as one ordinary paragraph is in
    /// the section -- a contents section holds a list and nothing else.
    list_entries: Option<Vec<String>>,
    /// The same for the marked lines of a collection's contents page.
    marked_entries: Option<Vec<String>>,
    /// The author an export printed below the heading. It is not prose.
    byline: Option<String>,
    /// Nothing has followed the heading yet. Its own notes do not count.
    bare: bool,
}

fn group_sections(paras: Vec<ParaClass>) -> Vec<DocxSection> {
    let mut out = vec![DocxSection {
        kind: None,
        heading_text: None,
        paragraphs: Vec::new(),
        list_entries: Some(Vec::new()),
        marked_entries: Some(Vec::new()),
        byline: None,
        bare: true,
    }];
    for p in paras {
        match p.kind {
            Some(kind) => out.push(DocxSection {
                kind: Some(kind),
                heading_text: p.heading_text,
                // A heading's own prose is its notes: written, not generated.
                list_entries: p.prose.is_none().then(Vec::new),
                marked_entries: p.prose.is_none().then(Vec::new),
                paragraphs: p.prose.into_iter().collect(),
                byline: None,
                bare: true,
            }),
            None => {
                let last = out.last_mut().expect("sections starts with the preamble");
                // Only directly below the title: Word carries a style on to
                // whatever is typed after it.
                if p.byline && last.byline.is_none() && last.bare {
                    if let Some(node) = &p.prose {
                        last.byline = Some(words_of(node));
                        // A note an editor put on the name was written, not
                        // generated.
                        if let Some(notes) = notes_of(node) {
                            last.paragraphs.push(notes);
                            last.list_entries = None;
                            last.marked_entries = None;
                        }
                        continue;
                    }
                }
                if let Some(node) = p.prose {
                    last.bare = false;
                    last.paragraphs.push(node);
                    match (&mut last.list_entries, p.list_text) {
                        (Some(entries), Some(text)) => entries.push(text),
                        (entries, _) => *entries = None,
                    }
                    match (&mut last.marked_entries, p.contents_entry) {
                        (Some(entries), Some(text)) => entries.push(text),
                        (entries, _) => *entries = None,
                    }
                }
            }
        }
    }
    out
}

/// Drop the table of contents this application GENERATES, so that the DOCX
/// trip stays stable the way `import::drop_generated_contents` keeps the
/// Markdown one stable -- and so a pandoc DOCX made from this application's
/// Markdown (which turns the generated bullet list into `w:numPr` paragraphs
/// under a "Contents" heading) does not come back with a chapter nobody
/// wrote and forty list losses. The rule is the Markdown one restated,
/// self-verifying: a heading section whose paragraphs are ALL list
/// paragraphs, whose entries are in order and in full the titles of every
/// heading after it, with at most one heading before it (the file's title).
/// The list paragraphs it drops were counted as list losses; they are not
/// losses, so the count is given back.
///
/// A collection's page lists only some of the headings, so it is known by the
/// style of its lines and checked by `import::lists_a_collection` instead.
fn drop_generated_contents(sections: &mut Vec<DocxSection>, losses: &mut Losses) -> Option<String> {
    let collection = (1..sections.len().min(3)).find(|&at| {
        sections[at].marked_entries.as_deref().is_some_and(|entries| {
            import::lists_a_collection(entries, sections[at + 1..].iter().filter_map(|s| {
                Some((s.heading_text.clone()?, s.byline.clone().or_else(|| s.paragraphs.first().map(words_of)).unwrap_or_default()))
            }))
        })
    });
    if let Some(at) = collection {
        return sections.remove(at).heading_text;
    }
    let Some(at) = sections.iter().enumerate().position(|(i, s)| {
        i > 0 && s.kind.is_some() && s.list_entries.as_ref().is_some_and(|e| !e.is_empty())
    }) else {
        return None;
    };
    if sections[1..at].len() > 1 {
        return None;
    }
    let following: Vec<&str> = sections[at + 1..]
        .iter()
        .filter_map(|s| s.heading_text.as_deref())
        .collect();
    let entries = sections[at].list_entries.as_deref().unwrap_or(&[]);
    if entries.len() != following.len() || entries.iter().zip(&following).any(|(e, f)| e != f) {
        return None;
    }
    losses.lists = losses.lists.saturating_sub(entries.len() as u64);
    sections.remove(at).heading_text
}

fn words_of(paragraph: &serde_json::Value) -> String {
    paragraph["content"].as_array().into_iter().flatten().filter_map(|node| node["text"].as_str()).collect()
}

/// The paragraph's endnotes alone, as a paragraph.
fn notes_of(paragraph: &serde_json::Value) -> Option<serde_json::Value> {
    let notes: Vec<_> = paragraph["content"].as_array()?.iter().filter(|node| node["type"] == "endnote").collect();
    (!notes.is_empty()).then(|| json!({"type": "paragraph", "content": notes}))
}

fn body_of(paragraphs: &[serde_json::Value]) -> Option<String> {
    if paragraphs.is_empty() {
        return None;
    }
    serde_json::to_string(&json!({"type": "doc", "content": paragraphs})).ok()
}

/// Whether, and how, the document names itself -- decision 3, amended.
enum Naming {
    /// A `Title`-styled paragraph won outright; its own text.
    Title,
    /// No `Title`, but the first heading is the file's only `heading 1`;
    /// the section index that heading sits at in `sections`.
    Promoted(usize),
    /// Neither: the name is the caller's `stem`, and levels are taken as
    /// they are.
    None,
}

fn determine_naming(sections: &[DocxSection]) -> Naming {
    if sections.iter().any(|s| s.kind == Some(HeadingKind::Title)) {
        return Naming::Title;
    }
    let headings: Vec<(usize, usize)> = sections
        .iter()
        .enumerate()
        .filter_map(|(i, s)| match s.kind {
            Some(HeadingKind::Level(n)) => Some((i, n)),
            _ => None,
        })
        .collect();
    // Mirrors `import.rs`'s own `preamble_blank`: the promotion names the
    // WHOLE book after its first heading, which is only right when nothing
    // came before that heading. Prose ahead of it is the writer's own
    // opening, not overflow from a title the format happens to omit.
    let preamble_blank = sections[0].paragraphs.is_empty();
    if let Some(&(first_i, first_n)) = headings.first() {
        let level1s = headings.iter().filter(|&&(_, n)| n == 1).count();
        if preamble_blank && first_n == 1 && level1s == 1 {
            return Naming::Promoted(first_i);
        }
    }
    Naming::None
}

/// The structural pass: `sections[0]` is always the preamble (prose before
/// any heading, `import.rs`'s own rule, mirrored exactly); every section
/// after it is a heading, closed back to its nearest strictly shallower
/// open ancestor -- the same stack `import.rs::parse` keeps, fed the DEPTH
/// this format computes directly (decision 4) rather than a relative
/// nesting level, since DOCX headings name their own absolute level.
fn build_items(sections: Vec<DocxSection>, stem: &str) -> (String, Vec<import::ImportedItem>) {
    let naming = determine_naming(&sections);
    let named = !matches!(naming, Naming::None);
    let mut name: Option<String> = None;
    let mut items: Vec<import::ImportedItem> = Vec::new();
    let mut stack: Vec<(usize, usize)> = Vec::new();

    if let Some(body) = body_of(&sections[0].paragraphs) {
        items.push(import::ImportedItem {
            parent: None,
            item_type: "scene",
            title: if named { String::new() } else { stem.to_string() },
            body: Some(body),
        });
    }

    for (i, s) in sections.into_iter().enumerate().skip(1) {
        match s.kind {
            Some(HeadingKind::Title) => {
                // Mirrors `import.rs`'s own names-itself branch (its own
                // heading that names the book still gets its prose back as
                // a scene): a `Title`-styled paragraph's OWN section can
                // carry prose too -- the writer's opening lines before the
                // first real heading, or a second `Title` paragraph's own
                // words -- and losing it would silently drop text that was
                // never inside any chapter to begin with.
                let title_text = s.heading_text.unwrap_or_default();
                let names_book = name.is_none() && !title_text.trim().is_empty();
                if names_book {
                    name = Some(title_text.clone());
                }
                let body = body_of(&s.paragraphs);
                // A later title, often a subtitle, has nowhere else to go.
                if body.is_some() || (!names_book && !title_text.is_empty()) {
                    items.push(import::ImportedItem {
                        parent: None,
                        item_type: import::type_for(body.is_some(), 0),
                        title: title_text,
                        body,
                    });
                    // A later heading belongs after this one, not back under
                    // an ancestor from before it.
                    stack.clear();
                }
            }
            Some(HeadingKind::Level(n)) => {
                if matches!(naming, Naming::Promoted(pi) if pi == i) {
                    name = Some(s.heading_text.unwrap_or_default().clone());
                    if let Some(body) = body_of(&s.paragraphs) {
                        items.push(import::ImportedItem {
                            parent: None,
                            item_type: "scene",
                            title: name.clone().unwrap_or_default(),
                            body: Some(body),
                        });
                    }
                    continue;
                }
                let level = if matches!(naming, Naming::Promoted(_)) {
                    n.saturating_sub(1).max(1)
                } else {
                    n
                };
                let depth = level.saturating_sub(1).min(4);
                while stack.last().is_some_and(|&(open, _)| open >= depth) {
                    stack.pop();
                }
                let parent = stack.last().map(|&(_, at)| at);
                let body = body_of(&s.paragraphs);
                let has_prose = body.is_some();
                items.push(import::ImportedItem {
                    parent,
                    item_type: import::type_for(has_prose, depth),
                    title: s.heading_text.unwrap_or_default(),
                    body,
                });
                stack.push((depth, items.len() - 1));
            }
            None => unreachable!("only index 0 is the preamble"),
        }
    }

    (name.filter(|name| !name.trim().is_empty()).unwrap_or_else(|| stem.to_string()), items)
}

// -------------------------------------------------------------------- parse

// Match the review import's package budget; generated previews use their own reader.
const MAX_PACKAGE_ENTRIES: usize = 128;
const MAX_PACKAGE_EXPANDED_BYTES: usize = 128 * 1024 * 1024;

/// Parse a DOCX package into a project, plus what it could not carry.
/// `stem` is the file's own name without its extension, used exactly as
/// `import::parse`'s is: when the document does not name itself.
pub fn parse(bytes: &[u8], stem: &str) -> Result<DocxImported, String> {
    parse_with_policy(bytes, stem, true)
}

fn parse_with_policy(bytes: &[u8], stem: &str, allow_new: bool) -> Result<DocxImported, String> {
    let entries = crate::package_format::read_zip_bounded(bytes, MAX_PACKAGE_ENTRIES, MAX_PACKAGE_EXPANDED_BYTES)?;
    let document = entries
        .iter()
        .find(|(name, _)| name == "word/document.xml")
        .ok_or_else(|| "word/document.xml is missing from this package".to_string())?;
    let styles = entries
        .iter()
        .find(|(name, _)| name == "word/styles.xml")
        .map(|(_, bytes)| read_part("word/styles.xml", bytes).map(|tree| parse_styles(&tree)))
        .transpose()?
        .unwrap_or_default();

    let tree = read_part("word/document.xml", &document.1)?;
    let has_body = tree.iter().any(|node| matches!(node, Node::Element { name, children, .. }
        if name == "document" && children.iter().any(|child| matches!(child, Node::Element { name, .. } if name == "body"))));
    if !has_body {
        return Err("word/document.xml has no document body".into());
    }
    let notes = if allow_new { Some(note_bodies(&entries)?) } else { None };
    if let Some(notes) = &notes { check_note_expansion(&tree, notes)?; }
    let mut losses = Losses::default();
    losses.revisions = notes.iter().flat_map(|notes| notes.values()).map(|note| note.revisions)
        .fold(count_revisions(&tree), u64::saturating_add);
    losses.comments = count_comments(&tree);
    let paras = paragraphs(&tree, &styles, &mut losses, notes.as_ref());

    let mut sections = group_sections(paras);
    let derived_contents = drop_generated_contents(&mut sections, &mut losses);
    losses.bylines = sections.iter().filter(|section| section.byline.is_some()).count() as u64;
    let (name, items) = build_items(sections, stem);

    Ok(DocxImported {
        imported: import::Imported { name, items, derived_contents, bylines: losses.bylines },
        losses,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap as StdHashMap;

    fn owned_notes(parsed: &DocxImported) -> Vec<serde_json::Value> {
        parsed.imported.items.iter().filter_map(|item| item.body.as_deref())
            .flat_map(|body| {
                let body: serde_json::Value = serde_json::from_str(body).unwrap();
                crate::store::document_format::validate(&body, true, &Default::default()).unwrap();
                body["content"].as_array().unwrap().iter().flat_map(|block| {
                    block["content"].as_array().into_iter().flatten().filter(|node| node["type"] == "endnote").cloned()
                }).collect::<Vec<_>>()
            }).collect()
    }

    #[test]
    fn repeated_large_note_exceeds_expansion_budget() {
        let reference = r#"<w:footnoteReference w:id="1"/>"#;
        let document = doc(&format!("<w:p><w:r>{}</w:r></w:p>", reference.repeat(2050)));
        let footnotes = format!(r#"<w:footnotes xmlns:w="{W_NS}"><w:footnote w:id="1"><w:p><w:r><w:t>{}</w:t></w:r></w:p></w:footnote></w:footnotes>"#, "x".repeat(64 * 1024));
        let bytes = crate::epub::zip(&[
            crate::epub::Entry::text("word/document.xml", &document),
            crate::epub::Entry::text("word/footnotes.xml", &footnotes),
        ]);
        assert!(parse(&bytes, "notes").err().unwrap().contains("note body expansion exceeds"));
    }

    #[test]
    fn xml_tree_budget_charges_every_node_and_refuses_excess() {
        // Each `<x>t</x>` charges an element and a text node, one byte each
        // on top of the per-node cost; exactly the budget still parses.
        let xml = "<x>t</x>".repeat(50);
        let exact = 100 * (NODE_COST + 1);
        assert_eq!(build_tree_bounded(&xml, exact).unwrap().len(), 50);
        assert!(build_tree_bounded(&xml, exact - 1).err().unwrap().contains("XML tree exceeds"));
        // Attribute text is charged too, so wide attributes cannot hide.
        let wide = format!(r#"<x a="{}"/>"#, "v".repeat(1000));
        assert!(build_tree_bounded(&wide, NODE_COST + 100).is_err());
    }

    #[test]
    fn owned_notes_remint_repeated_references_and_count_losses_separately() {
        let document = doc(r#"<w:p><w:r><w:t>Before</w:t><w:footnoteReference w:id="1"/><w:endnoteReference w:id="1" w:customMarkFollows="1"/><w:t>1</w:t><w:footnoteReference w:id="1"/><w:endnoteReference w:id="99"/></w:r></w:p>"#);
        let footnotes = format!(r#"<w:footnotes xmlns:w="{W_NS}"><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:t>skip separator</w:t></w:r></w:p></w:footnote><w:footnote w:type="continuationSeparator" w:id="0"><w:p/></w:footnote><w:footnote w:id="1"><w:p><w:r><w:rPr><w:b/><w:i/></w:rPr><w:t>Rich footnote</w:t></w:r></w:p><w:p><w:r><w:t>Second line</w:t></w:r></w:p></w:footnote></w:footnotes>"#);
        let endnotes = format!(r#"<w:endnotes xmlns:w="{W_NS}"><w:endnote w:id="1"><w:p><w:r><w:endnoteRef/><w:t>Plain endnote</w:t><w:drawing/><w:drawing/></w:r></w:p></w:endnote></w:endnotes>"#);
        let bytes = crate::epub::zip(&[
            crate::epub::Entry::text("word/document.xml", &document),
            crate::epub::Entry::text("word/footnotes.xml", &footnotes),
            crate::epub::Entry::text("word/endnotes.xml", &endnotes),
        ]);
        let parsed = parse_with_policy(&bytes, "notes", true).unwrap();
        let notes = owned_notes(&parsed);
        assert_eq!(notes.iter().map(|note| note["attrs"]["body"].as_str().unwrap()).collect::<Vec<_>>(), ["Rich footnote\nSecond line", "Plain endnote", "Rich footnote\nSecond line", ""]);
        let ids: std::collections::HashSet<_> = notes.iter().map(|note| note["attrs"]["id"].as_str().unwrap()).collect();
        assert_eq!(ids.len(), 4);
        let again = owned_notes(&parse_with_policy(&bytes, "notes", true).unwrap());
        assert!(again.iter().all(|note| !ids.contains(note["attrs"]["id"].as_str().unwrap())));
        assert_eq!(parsed.losses.note_formatting, 2);
        assert_eq!(parsed.losses.missing_note_bodies, 1);
        assert_eq!(parsed.losses.note_drawings, 1);
        assert_eq!(parsed.losses.notes, 0);
        assert_eq!(serde_json::to_value(&parsed.losses).unwrap()["notes"], 0);
        let legacy = parse_with_policy(&bytes, "notes", false).unwrap();
        assert_eq!(legacy.losses.notes, 4);
        assert!(owned_notes(&legacy).is_empty());
    }

    #[test]
    fn closed_gate_imports_prose_and_counts_notes_and_pictures_without_reading_note_parts() {
        let document = doc(r#"<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>Scene</w:t><w:footnoteReference w:id="1"/></w:r></w:p><w:p><w:r><w:t>Before</w:t><w:footnoteReference w:id="1"/><w:t> after</w:t><w:endnoteReference w:id="2"/><w:drawing/><w:pict/></w:r></w:p>"#);
        for notes in ["", "<broken", "<w:wrong/>"] {
            let bytes = crate::epub::zip(&[
                crate::epub::Entry::text("word/document.xml", &document),
                crate::epub::Entry::text("word/footnotes.xml", notes),
                crate::epub::Entry::text("word/endnotes.xml", notes),
                crate::epub::Entry::text("word/media/unused.png", "unused"),
            ]);
            let parsed = parse_with_policy(&bytes, "book", false).unwrap();
            assert_eq!(parsed.losses, Losses { notes: 3, pictures: 2, ..Losses::default() });
            assert_eq!(parsed.imported.items.len(), 1);
            assert_eq!(parsed.imported.items[0].title, "Scene");
            assert_eq!(parsed.imported.items[0].body.as_deref(), Some(r#"{"content":[{"content":[{"text":"Before after","type":"text"}],"type":"paragraph"}],"type":"doc"}"#));
            assert!(owned_notes(&parsed).is_empty());
        }
        let document = doc("<w:p><w:r><w:t>Ordinary manuscript</w:t></w:r></w:p>");
        let separators = format!(r#"<w:endnotes xmlns:w="{W_NS}"><w:endnote w:type="separator" w:id="-1"><w:p/></w:endnote><w:endnote w:type="continuationSeparator" w:id="0"><w:p/></w:endnote></w:endnotes>"#);
        let bytes = crate::epub::zip(&[
            crate::epub::Entry::text("word/document.xml", &document),
            crate::epub::Entry::text("word/endnotes.xml", &separators),
        ]);
        assert_eq!(parse_with_policy(&bytes, "book", false).unwrap().losses, Losses::default());
    }

    #[test]
    fn libreoffice_note_fixture_preserves_plain_bodies_and_discloses_losses() {
        let bytes = include_bytes!("docx/fixtures/notes.docx");
        let parsed = parse_with_policy(bytes, "notes", true).unwrap();
        let notes = owned_notes(&parsed);
        assert_eq!(notes.iter().map(|note| note["attrs"]["body"].as_str().unwrap()).collect::<Vec<_>>(), ["Foot italic body.\nSecond paragraph.", "End bold body.", "Plain note body."]);
        assert_eq!(parsed.losses.note_formatting, 3);
        assert_eq!(parsed.losses.note_drawings, 1);
        assert_eq!(parsed.losses.missing_note_bodies, 0);
        assert_eq!(notes.len(), 3);
        let legacy = parse_with_policy(bytes, "notes", false).unwrap();
        assert_eq!(legacy.losses, Losses { notes: 3, ..Losses::default() });
        assert!(owned_notes(&legacy).is_empty());
    }

    #[test]
    fn native_scoped_note_round_trip_keeps_exact_body_whitespace_and_no_literal_marks() {
        let chapters = [("a".into(), "One".into(), 0), ("b".into(), "Two".into(), 0)];
        let book = crate::export::Book { publication: None, single_scene: false, name: "Notes", contents_title: "Contents", front: &[], chapters: &chapters, back: &[] };
        let bodies = HashMap::from_iter(chapters.iter().map(|(id, _, _)| (id.clone(), json!({"type":"doc","content":[{"type":"paragraph","content":[
            {"type":"text","text":"Prose"},
            {"type":"endnote","attrs":{"id":"0199ed16-8c00-7000-8000-000000000001","fmt":"text","body":"\n leading & <text>\ntrailing \n"}}
        ]}]}).to_string())));
        let scopes = crate::publication_plan::Scopes {
            by_item: HashMap::from([("a".into(), 0), ("b".into(), 1)]),
            rows: vec![crate::publication_plan::Scope { label: "One".into(), end: "a".into(), owner: None }, crate::publication_plan::Scope { label: "Two".into(), end: "b".into(), owner: None }],
        };
        let plan = crate::publication_plan::Plan::build(&book, &bodies, scopes, |_| unreachable!()).unwrap();
        let bytes = crate::docx::render_planned(&book, &bodies, "en", Some(&plan)).unwrap().bytes;
        let imported = parse_with_policy(&bytes, "notes", true).unwrap();
        let notes = owned_notes(&imported);
        assert_eq!(notes.len(), 2);
        assert!(notes.iter().all(|note| note["attrs"]["body"] == "\n leading & <text>\ntrailing \n"));
        for item in &imported.imported.items {
            if let Some(body) = &item.body {
                assert_eq!(crate::store::document_text(body).as_deref(), Some("Prose"));
            }
        }
    }

    #[test]
    fn an_explicit_scene_break_survives_word_and_typed_asterisks_stay_text() {
        let chapters = [("a".into(), "One".into(), 0)];
        let book = crate::export::Book { publication: None, single_scene: false, name: "Breaks", contents_title: "Contents", front: &[], chapters: &chapters, back: &[] };
        let text = |text: &str| json!({"type": "paragraph", "content": [{"type": "text", "text": text}]});
        let content = json!([text("Before."), {"type": "scene_break"}, text("* * *"), text("After.")]);
        let bodies = HashMap::from([("a".to_string(), json!({"type": "doc", "content": content}).to_string())]);
        let scopes = crate::publication_plan::Scopes {
            by_item: HashMap::from([("a".into(), 0)]),
            rows: vec![crate::publication_plan::Scope { label: "One".into(), end: "a".into(), owner: None }],
        };
        let plan = crate::publication_plan::Plan::build(&book, &bodies, scopes, |_| unreachable!()).unwrap();
        let bytes = crate::docx::render_planned(&book, &bodies, "en", Some(&plan)).unwrap().bytes;
        let read = |notes: bool| -> serde_json::Value {
            serde_json::from_str(parse_with_policy(&bytes, "book", notes).unwrap().imported.items[0].body.as_ref().unwrap()).unwrap()
        };
        assert_eq!(read(true)["content"], content);
        assert_eq!(read(false)["content"][1], text("* * *"));
    }

    #[test]
    fn base_text_under_a_phonetic_guide_and_a_positional_tab_are_kept() {
        let out = parse(&package(&doc(r#"<w:p><w:r><w:t xml:space="preserve">To </w:t></w:r><w:r><w:ruby><w:rubyPr/>
            <w:rt><w:r><w:t>toukyou</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>Tokyo</w:t></w:r></w:rubyBase></w:ruby></w:r><w:r><w:t>!</w:t></w:r></w:p>
            <w:p><w:r><w:t>one</w:t><w:ptab w:relativeTo="margin" w:alignment="right" w:leader="none"/><w:t>two</w:t></w:r></w:p>"#), None), "stem").unwrap();
        assert_eq!(crate::store::document_text(out.imported.items[0].body.as_ref().unwrap()).as_deref(), Some("To Tokyo! one two"));
        assert_eq!(out.losses, Losses { phonetic_guides: 1, ..Losses::default() });
    }

    #[test]
    fn a_phonetic_guide_in_a_note_is_counted_as_one() {
        let footnotes = format!(r#"<w:footnotes xmlns:w="{W_NS}"><w:footnote w:id="1"><w:p><w:r><w:ruby><w:rt><w:r><w:t>toukyou</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>Tokyo</w:t></w:r></w:rubyBase></w:ruby></w:r></w:p></w:footnote></w:footnotes>"#);
        let bytes = crate::epub::zip(&[
            crate::epub::Entry::text("word/document.xml", &doc(r#"<w:p><w:r><w:t>See</w:t><w:footnoteReference w:id="1"/></w:r></w:p>"#)),
            crate::epub::Entry::text("word/footnotes.xml", &footnotes),
        ]);
        let out = parse(&bytes, "stem").unwrap();
        assert_eq!(owned_notes(&out)[0]["attrs"]["body"], "Tokyo");
        assert_eq!(out.losses, Losses { phonetic_guides: 1, ..Losses::default() });
    }

    #[test]
    fn a_collections_contents_is_dropped_only_when_marked_and_still_a_listing() {
        let heading = |text: &str| format!(r#"<w:p><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:r><w:t>{text}</w:t></w:r></w:p>"#);
        let read = |style: &str, lines: &[&str]| {
            let lines: String = lines.iter().map(|line| format!(r#"<w:p><w:pPr><w:pStyle w:val="{style}"/></w:pPr><w:r><w:t>{line}</w:t></w:r></w:p>"#)).collect();
            let body = format!("{}{lines}{}<w:p><w:r><w:t>Ada</w:t></w:r></w:p>{}<w:p><w:r><w:t>Drink.</w:t></w:r></w:p>", heading("Contents"), heading("Water"), heading("Salt"));
            let styles = styles_xml(&[("Entry9", crate::docx::CONTENTS_ENTRY_STYLE_NAME, None)]);
            let out = parse(&package(&doc(&body), Some(&styles)), "stem").unwrap().imported;
            assert_eq!(out.items.len(), if out.derived_contents.is_some() { 2 } else { 3 });
            out.derived_contents.is_some()
        };
        assert!(read("Entry9", &["Water (Ada)", "Salt"]));
        assert!(!read("Entry9", &["Water (revised 2026)", "Salt"]));
        // The writer's own scene, which lists the scenes after it.
        assert!(!read("Normal", &["Water", "Salt"]));
        // A line added to the generated page in Word takes the same style.
        assert!(!read("Entry9", &["Water", "Salt", "Ask about the third one."]));
    }

    #[test]
    fn a_note_on_a_story_heading_leaves_the_author_and_the_contents_recognized() {
        let heading = |text: &str, note: &str| format!(r#"<w:p><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:r><w:t>{text}</w:t></w:r>{note}</w:p>"#);
        let styled = |style: &str, text: &str| format!(r#"<w:p><w:pPr><w:pStyle w:val="{style}"/></w:pPr><w:r><w:t>{text}</w:t></w:r></w:p>"#);
        let body = [heading("Contents", ""), styled("Entry9", "Arrival (Ada)"), styled("Entry9", "Salt"),
            heading("Arrival", r#"<w:r><w:footnoteReference w:id="1"/></w:r>"#), styled("By9", "Ada"), styled("By9", "We landed."), heading("Salt", "")].concat();
        let styles = styles_xml(&[("Entry9", crate::docx::CONTENTS_ENTRY_STYLE_NAME, None), ("By9", crate::docx::BYLINE_STYLE_NAME, None)]);
        let footnotes = format!(r#"<w:footnotes xmlns:w="{W_NS}"><w:footnote w:id="1"><w:p><w:r><w:t>An irreplaceable clue.</w:t></w:r></w:p></w:footnote></w:footnotes>"#);
        let out = parse(&crate::epub::zip(&[
            crate::epub::Entry::text("word/document.xml", &doc(&body)),
            crate::epub::Entry::text("word/styles.xml", &styles),
            crate::epub::Entry::text("word/footnotes.xml", &footnotes),
        ]), "stem").unwrap();
        assert_eq!(out.imported.derived_contents.as_deref(), Some("Contents"));
        assert_eq!(out.losses.bylines, 1);
        assert_eq!(owned_notes(&out)[0]["attrs"]["body"], "An irreplaceable clue.");
        let text: String = out.imported.items.iter().filter_map(|item| item.body.as_deref()).collect();
        assert!(text.contains("We landed.") && !text.contains("Ada"), "{text}");
    }

    fn prose(document: &str) -> (String, Losses) {
        let parsed = parse(&package(document, None), "x").unwrap();
        let body: serde_json::Value = serde_json::from_str(parsed.imported.items[0].body.as_deref().unwrap()).unwrap();
        (body["content"].as_array().unwrap().iter().map(words_of).collect::<Vec<_>>().join("|"), parsed.losses)
    }

    #[test]
    fn an_equation_keeps_its_meaning_on_one_line() {
        let r = |text: &str| format!("<m:r><m:t>{text}</m:t></m:r>");
        let (x, two) = (r("x"), r("2"));
        let f = |num: &str, den: &str| format!("<m:f><m:num>{num}</m:num><m:den>{den}</m:den></m:f>");
        let sup = |base: &str, sup: &str| format!("<m:sSup><m:e>{base}</m:e><m:sup>{sup}</m:sup></m:sSup>");
        let round = |inner: &str| format!("<m:d><m:e>{inner}</m:e></m:d>");
        for (math, expected) in [
            (format!("{}{}", r("x="), f(&r("1"), &two)), "x=1/2"),
            (f(&r("a+b"), &r("12")), "(a+b)/12"),
            (format!("{}{x}", f(&r("1"), &two)), "(1/2)x"),
            (format!("{x}{}", f(&r("1"), &two)), "x(1/2)"),
            (sup(&x, &two), "x^2"),
            (format!("{}{}", sup(&x, &two), r("3")), "(x^2)3"),
            (format!("{two}{}", sup(&r("10"), &r("3"))), "2(10^3)"),
            (format!("{}{}", sup(&x, &two), r(".5")), "(x^2).5"),
            (format!("{}{}{}", sup(&x, &two), r("."), r("5")), "(x^2).5"),
            (format!("{}{}{}", sup(&x, &two), r(" "), r("5")), "x^2 5"),
            (format!("{}{}", f(&x, &two), r(".5")), "(x/2).5"),
            (format!("{}{}", sup(&x, &two), r("٣")), "(x^2)٣"),
            (format!("{}{}", sup(&x, &two), r(". So")), "x^2. So"),
            (format!("{}{x}", sup(&x, &two)), "x^2x"),
            (format!("<m:box><m:boxPr/><m:e>{}</m:e></m:box>{}", sup(&x, &two), r("3")), "(x^2)3"),
            (format!("<m:box><m:e>{}</m:e></m:box>{x}", f(&r("1"), &two)), "(1/2)x"),
            (format!("{x}<m:sPre><m:sub/><m:sup>{two}</m:sup><m:e>{x}</m:e></m:sPre>"), "x(^2x)"),
            (sup(&round(&r("a+b")), &two), "(a+b)^2"),
            (sup(&format!("{}{}", round(&r("a")), round(&r("b"))), &two), "((a)(b))^2"),
            (sup(&x, &r("n+1")), "x^(n+1)"),
            (format!("<m:sSubSup><m:e>{x}</m:e><m:sub>{}</m:sub><m:sup>{two}</m:sup></m:sSubSup>", r("i")), "x_i^2"),
            (format!("<m:rad><m:radPr><m:degHide m:val=\"1\"/></m:radPr><m:deg/><m:e>{}</m:e></m:rad>", r("x+1")), "√(x+1)"),
            (format!("<m:rad><m:deg>{}</m:deg><m:e>{x}</m:e></m:rad>", r("3")), "x^(1/3)"),
            (format!("<m:nary><m:naryPr><m:chr m:val=\"∑\"/></m:naryPr><m:sub>{}</m:sub><m:sup>{}</m:sup><m:e>{x}</m:e></m:nary>", r("i=1"), r("n")), "∑_(i=1)^n x"),
            (format!("<m:d><m:dPr><m:begChr m:val=\"[\"/><m:endChr m:val=\"]\"/></m:dPr><m:e><m:m><m:mr><m:e>{x}</m:e><m:e>{two}</m:e></m:mr><m:mr><m:e>{two}</m:e><m:e>{x}</m:e></m:mr></m:m></m:e></m:d>"), "[x, 2; 2, x]"),
            (format!("<m:m><m:mr><m:e>{two}</m:e><m:e/></m:mr><m:mr><m:e/><m:e>{two}</m:e></m:mr></m:m>"), "2, ; , 2"),
            (format!("<m:bar><m:barPr><m:pos m:val=\"top\"/></m:barPr><m:e>{}</m:e></m:bar>", r("xy")), "x\u{305}y\u{305}"),
            (format!("<m:bar><m:e>{x}</m:e></m:bar>"), "x\u{332}"),
            (format!("<m:groupChr><m:e>{}</m:e></m:groupChr>", r("a+b")), "\u{23df}(a+b)"),
            (format!("<m:acc><m:e>{}</m:e></m:acc>", r("AB")), "(AB)\u{302}"),
        ] {
            let (text, losses) = prose(&doc(&format!("<w:p><w:r><w:t>so </w:t></w:r><m:oMath>{math}</m:oMath><w:r><w:t>.</w:t></w:r></w:p>")));
            assert_eq!((text.as_str(), losses), (format!("so {expected}.").as_str(), Losses { equations: 1, ..Losses::default() }));
            let (text, _) = prose(&doc(&format!("<w:p><w:r><w:t>a</w:t></w:r></w:p><m:oMathPara><m:oMath>{math}</m:oMath></m:oMathPara>")));
            assert_eq!(text, format!("a|{expected}"));
        }
    }

    #[test]
    fn content_kept_in_another_file_is_counted() {
        let (text, losses) = prose(&doc("<w:p><w:r><w:t>a</w:t><w:object/></w:r><w:subDoc/></w:p><w:altChunk/><w:p><w:r><w:t>b</w:t></w:r></w:p>"));
        assert_eq!((text.as_str(), losses), ("a|b", Losses { embedded: 3, ..Losses::default() }));
    }

    #[test]
    fn a_note_is_found_by_its_number_and_keeps_an_equation() {
        let document = doc(r#"<w:p><w:r><w:t>a</w:t><w:footnoteReference w:id="1"/></w:r></w:p>"#);
        let note = |ids: &[&str]| format!(r#"<w:footnotes xmlns:w="{W_NS}">{}</w:footnotes>"#, ids.iter().map(|id| format!(r#"<w:footnote w:id="{id}"><w:p><w:r><w:t>is </w:t></w:r><m:oMath><m:f><m:num><m:r><m:t>1</m:t></m:r></m:num><m:den><m:r><m:t>2</m:t></m:r></m:den></m:f></m:oMath></w:p></w:footnote>"#)).collect::<String>());
        let zipped = |ids: &[&str]| crate::epub::zip(&[
            crate::epub::Entry::text("word/document.xml", &document),
            crate::epub::Entry::text("word/footnotes.xml", &note(ids)),
        ]);
        let parsed = parse(&zipped(&["01"]), "x").unwrap();
        assert_eq!(owned_notes(&parsed)[0]["attrs"]["body"], "is 1/2");
        assert_eq!(parsed.losses, Losses { equations: 1, ..Losses::default() });
        assert!(parse(&zipped(&["01", "1"]), "x").err().unwrap().contains("duplicate"));
    }

    #[test]
    fn a_page_break_adds_a_line_only_between_words() {
        let page = r#"<w:r><w:br w:type="page"/></w:r>"#;
        let words = |text: &str| format!("<w:r><w:t>{text}</w:t></w:r>");
        for (runs, expected) in [
            (format!("{page}{}", words("It began.")), "It began."),
            (format!("{}{page}{page}", words("It ended.")), "It ended."),
            (format!("{}{page}{}", words("one"), words("two")), "one\ntwo"),
            // Shift+Enter is the writer's own line, wherever it stands.
            (format!("<w:r><w:br/></w:r>{}", words("late")), "\nlate"),
        ] {
            let out = parse(&package(&doc(&format!("<w:p>{runs}</w:p>")), None), "stem").unwrap();
            let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_ref().unwrap()).unwrap();
            let text: String = body["content"][0]["content"].as_array().unwrap().iter().map(|node| node["text"].as_str().unwrap()).collect();
            assert_eq!(text, expected);
        }
    }

    #[test]
    fn invalid_note_parts_refuse_without_truncating_or_guessing_bodies() {
        for (notes, reason) in [
            (String::new(), "missing note root"),
            ("<w:wrong/>".into(), "missing note root"),
            ("<w:endnotes><w:endnote w:id=\"1\" w:type=\"unknown\"/></w:endnotes>".into(), "unsupported note type"),
            ("<w:endnotes><w:endnote><w:p/></w:endnote></w:endnotes>".into(), "note without ID"),
            ("<w:endnotes><w:endnote w:id=\"1\"/><w:endnote w:id=\"1\"/></w:endnotes>".into(), "duplicate note ID"),
            (format!("<w:endnotes><w:endnote w:id=\"1\"><w:p><w:r><w:t>{}</w:t></w:r></w:p></w:endnote></w:endnotes>", "x".repeat(crate::store::document_format::MAX_ATTRIBUTE_BYTES + 1)), "exceeds the plain-text note limit"),
        ] {
            let bytes = crate::epub::zip(&[
                crate::epub::Entry::text("word/document.xml", &doc("<w:p><w:r><w:endnoteReference w:id=\"1\"/></w:r></w:p>")),
                crate::epub::Entry::text("word/endnotes.xml", &notes),
            ]);
            assert!(parse_with_policy(&bytes, "notes", true).unwrap_err().contains(reason));
        }
    }

    /// One-entry `[Content_Types].xml` and `_rels` are not needed to make a
    /// package `read_zip` accepts and this module reads: only the two named
    /// parts matter here.
    fn package(document_xml: &str, styles_xml: Option<&str>) -> Vec<u8> {
        let mut entries = vec![crate::epub::Entry::text("word/document.xml", document_xml)];
        if let Some(styles) = styles_xml {
            entries.push(crate::epub::Entry::text("word/styles.xml", styles));
        }
        crate::epub::zip(&entries)
    }

    const W_NS: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

    fn doc(body: &str) -> String {
        format!("<?xml version=\"1.0\"?><w:document xmlns:w=\"{W_NS}\"><w:body>{body}</w:body></w:document>")
    }

    #[test]
    fn tracked_edits_are_reported_without_changing_imported_final_text() {
        let bytes = package(&doc(r#"
            <w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>Scene</w:t></w:r></w:p>
            <w:p><w:r><w:t>Before </w:t></w:r>
              <w:ins w:author="Editor"><w:r><w:t>new</w:t></w:r></w:ins>
              <w:del w:author="Editor"><w:r><w:delText>old</w:delText></w:r></w:del>
              <w:r><w:t> after</w:t></w:r></w:p>
            <w:tbl><w:tr><w:tc><w:p><w:ins><w:r><w:t>table edit</w:t></w:r></w:ins></w:p></w:tc></w:tr></w:tbl>
            <mc:AlternateContent><mc:Choice><w:p><w:r><w:rPr><w:rPrChange/></w:rPr></w:r></w:p></mc:Choice>
              <mc:Fallback><w:p><w:r><w:rPr><w:rPrChange/></w:rPr></w:r></w:p></mc:Fallback></mc:AlternateContent>
        "#), None);
        let out = parse(&bytes, "stem").unwrap();
        assert_eq!(out.losses.revisions, 4);
        let body = out.imported.items[0].body.as_deref().unwrap();
        assert!(body.contains("Before new after"), "{body}");
        assert!(!body.contains("old"), "{body}");
        assert!(!body.contains("table edit"), "{body}");
    }

    #[test]
    fn tracked_moves_import_the_destination_once_and_report_revision_loss() {
        for (moved_content, paragraphs) in [
            (r#"<w:p><w:r><w:t>Before </w:t></w:r>
                <w:moveFrom w:id="1"><w:r><w:t>moved text</w:t></w:r></w:moveFrom>
                <w:r><w:t>after </w:t></w:r>
                <w:moveTo w:id="2"><w:r><w:t>moved text</w:t></w:r></w:moveTo></w:p>"#,
             json!([{"type":"paragraph","content":[
                {"type":"text","text":"Before after moved text"}
             ]}])),
            (r#"<w:moveFrom w:id="1"><w:p><w:r><w:t>moved text</w:t></w:r></w:p></w:moveFrom>
                <w:p><w:r><w:t>Before after</w:t></w:r></w:p>
                <w:moveTo w:id="2"><w:p><w:r><w:t>moved text</w:t></w:r></w:p></w:moveTo>"#,
             json!([
                {"type":"paragraph","content":[{"type":"text","text":"Before after"}]},
                {"type":"paragraph","content":[{"type":"text","text":"moved text"}]}
             ])),
        ] {
            let bytes = package(&doc(moved_content), None);
            let out = parse(&bytes, "stem").unwrap();
            assert_eq!(out.losses.revisions, 2);
            assert_eq!(out.imported.items.len(), 1);
            let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
            assert_eq!(body, json!({"type":"doc","content": paragraphs}));
        }
    }

    #[test]
    fn an_untracked_document_has_no_revision_loss() {
        let bytes = package(&doc("<w:p><w:r><w:t>Plain prose</w:t></w:r></w:p>"), None);
        assert_eq!(parse(&bytes, "stem").unwrap().losses.revisions, 0);
    }

    /// A `styles.xml` naming one style, with an optional `outlineLvl`.
    fn styles_xml(entries: &[(&str, &str, Option<u32>)]) -> String {
        let mut out = format!("<?xml version=\"1.0\"?><w:styles xmlns:w=\"{W_NS}\">");
        for (id, name, outline) in entries {
            out.push_str(&format!(
                "<w:style w:type=\"paragraph\" w:styleId=\"{id}\"><w:name w:val=\"{name}\"/>"
            ));
            if let Some(lvl) = outline {
                out.push_str(&format!("<w:pPr><w:outlineLvl w:val=\"{lvl}\"/></w:pPr>"));
            }
            out.push_str("</w:style>");
        }
        out.push_str("</w:styles>");
        out
    }

    fn titles(imported: &import::Imported) -> Vec<(&str, Option<usize>, &str)> {
        imported.items.iter().map(|i| (i.title.as_str(), i.parent, i.item_type)).collect()
    }

    /// LOCALIZED STYLE IDS RESOLVE THROUGH THE NAME. `berschrift1` is
    /// German Word's own id for `Heading1`; only its `w:name` says what it
    /// is.
    #[test]
    fn a_localized_style_id_with_name_heading_1_resolves() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:pStyle w:val="Titel"/></w:pPr><w:r><w:t>Buch</w:t></w:r></w:p>
                   <w:p><w:pPr><w:pStyle w:val="berschrift1"/></w:pPr><w:r><w:t>Eins</w:t></w:r></w:p>
                   <w:p><w:r><w:t>Prosa.</w:t></w:r></w:p>"#,
            ),
            Some(&styles_xml(&[("Titel", "Title", None), ("berschrift1", "heading 1", None)])),
        );
        let out = parse(&bytes, "stem").unwrap();
        assert_eq!(out.imported.name, "Buch");
        assert_eq!(titles(&out.imported), vec![("Eins", None, "scene")]);
    }

    /// AN `outlineLvl` ALONE RESOLVES A HEADING, with no style name at all.
    #[test]
    fn outline_lvl_alone_resolves_a_heading() {
        let bytes = package(
            &doc(r#"<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>A</w:t></w:r></w:p>
                    <w:p><w:r><w:t>text</w:t></w:r></w:p>"#),
            None,
        );
        let out = parse(&bytes, "stem").unwrap();
        assert_eq!(titles(&out.imported), vec![("A", None, "scene")]);
    }

    /// `w:b w:val="0"` IS NOT BOLD.
    #[test]
    fn w_b_val_0_is_not_bold() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>A</w:t></w:r></w:p>
                   <w:p><w:r><w:rPr><w:b w:val="0"/></w:rPr><w:t>plain</w:t></w:r></w:p>"#,
            ),
            None,
        );
        let out = parse(&bytes, "stem").unwrap();
        let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
        let node = &body["content"][0]["content"][0];
        assert_eq!(node["text"], "plain");
        assert!(node.get("marks").is_none(), "{node}");
    }

    /// `w:u w:val="none"` IS NOT UNDERLINE.
    #[test]
    fn w_u_val_none_is_not_underline() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>A</w:t></w:r></w:p>
                   <w:p><w:r><w:rPr><w:u w:val="none"/></w:rPr><w:t>plain</w:t></w:r></w:p>"#,
            ),
            None,
        );
        let out = parse(&bytes, "stem").unwrap();
        let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
        assert!(body["content"][0]["content"][0].get("marks").is_none());
    }

    /// ADJACENT RUNS WITH IDENTICAL MARKS MERGE into one text node.
    #[test]
    fn adjacent_identical_runs_merge() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>A</w:t></w:r></w:p>
                   <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>lou</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>d</w:t></w:r></w:p>"#,
            ),
            None,
        );
        let out = parse(&bytes, "stem").unwrap();
        let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
        let content = body["content"][0]["content"].as_array().unwrap();
        assert_eq!(content.len(), 1, "{content:?}");
        assert_eq!(content[0]["text"], "loud");
    }

    #[test]
    fn manual_breaks_are_supported_marked_text_and_survive_docx_export() {
        let bytes = package(&doc(r#"
            <w:p><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:r><w:t>Scene</w:t></w:r></w:p>
            <w:p><w:r><w:br/><w:t>plain</w:t></w:r>
              <w:r><w:rPr><w:b/><w:i/><w:u/></w:rPr><w:br/><w:br/><w:t>styled</w:t><w:br/></w:r>
              <w:r><w:t>tail</w:t><w:br/></w:r></w:p>
            <w:p><w:r><w:rPr><w:u/></w:rPr><w:br/><w:br/></w:r></w:p>
        "#), None);
        let imported = parse(&bytes, "stem").unwrap();
        assert_eq!(imported.losses, Losses::default());
        let body = imported.imported.items[0].body.as_ref().unwrap();
        let expected = json!({"type":"doc","content":[
            {"type":"paragraph","content":[
                {"type":"text","text":"\nplain"},
                {"type":"text","text":"\n\nstyled\n","marks":[
                    {"type":"strong"},{"type":"em"},{"type":"underline"}
                ]},
                {"type":"text","text":"tail\n"}
            ]},
            {"type":"paragraph","content":[
                {"type":"text","text":"\n\n","marks":[{"type":"underline"}]}
            ]}
        ]});
        assert_eq!(serde_json::from_str::<serde_json::Value>(body).unwrap(), expected);

        let chapters = [("scene".to_string(), "Scene".to_string(), 0)];
        let book = crate::export::Book {
            publication: None,
            single_scene: false,
            name: "Book", contents_title: "Contents", front: &[], chapters: &chapters, back: &[],
        };
        let bodies = StdHashMap::from([("scene".to_string(), body.clone())]);
        let exported = crate::docx::render(&book, &bodies, "en");
        let reimported = parse(&exported.bytes, "stem").unwrap();
        assert_eq!(reimported.losses, Losses::default());
        assert_eq!(reimported.imported.items[0].body.as_ref().unwrap(), body);
    }

    /// A TABLE IS COUNTED AND ITS TEXT IS ABSENT -- not flattened into
    /// prose nobody wrote.
    #[test]
    fn a_table_is_counted_and_its_text_is_absent() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>A</w:t></w:r></w:p>
                   <w:tbl><w:tr><w:tc><w:p><w:r><w:t>cell text</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
                   <w:p><w:r><w:t>real prose</w:t></w:r></w:p>"#,
            ),
            None,
        );
        let out = parse(&bytes, "stem").unwrap();
        assert_eq!(out.losses.tables, 1);
        let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
        assert!(!body.to_string().contains("cell text"), "{body}");
        assert!(body.to_string().contains("real prose"));
    }

    /// A HYPERLINK KEEPS ITS TEXT AND COUNTS A LINK.
    #[test]
    fn a_hyperlink_keeps_its_text_and_counts_a_link() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>A</w:t></w:r></w:p>
                   <w:p><w:hyperlink r:id="rId1"><w:r><w:t>the site</w:t></w:r></w:hyperlink></w:p>"#,
            ),
            None,
        );
        let out = parse(&bytes, "stem").unwrap();
        assert_eq!(out.losses.links, 1);
        let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
        assert!(body.to_string().contains("the site"), "{body}");
    }

    /// A NUMBERED PARAGRAPH KEEPS ITS TEXT AND COUNTS A LIST.
    #[test]
    fn a_numbered_paragraph_keeps_text_and_counts_a_list() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>A</w:t></w:r></w:p>
                   <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
                   <w:r><w:t>first item</w:t></w:r></w:p>"#,
            ),
            None,
        );
        let out = parse(&bytes, "stem").unwrap();
        assert_eq!(out.losses.lists, 1);
        let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
        assert!(body.to_string().contains("first item"), "{body}");
    }

    /// THE GENERATED CONTENTS IS DROPPED, as `import.rs` drops it from
    /// Markdown: pandoc turns this application's own "## Contents" bullet
    /// list into `w:numPr` paragraphs under a heading, and without this rule
    /// the pandoc round trip came back with 41 items for 40 and forty list
    /// losses. Self-verifying: the entries must be, in order and in full,
    /// the headings that follow.
    #[test]
    fn a_generated_contents_section_is_dropped_and_its_lists_are_not_losses() {
        let list = |t: &str| {
            format!(
                r#"<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>{t}</w:t></w:r></w:p>"#
            )
        };
        let h = |lvl: u32, t: &str| {
            format!(r#"<w:p><w:pPr><w:outlineLvl w:val="{lvl}"/></w:pPr><w:r><w:t>{t}</w:t></w:r></w:p>"#)
        };
        let body = format!(
            "{}{}{}{}{}{}{}",
            h(0, "The Book"),
            h(1, "Contents"),
            list("One"),
            list("Two"),
            h(1, "One"),
            "<w:p><w:r><w:t>prose</w:t></w:r></w:p>",
            h(1, "Two"),
        );
        let out = parse(&package(&doc(&body), None), "stem").unwrap();
        let titles: Vec<&str> = out.imported.items.iter().map(|i| i.title.as_str()).collect();
        assert_eq!(out.imported.name, "The Book");
        assert_eq!(out.imported.derived_contents.as_deref(), Some("Contents"));
        assert_eq!(titles, vec!["One", "Two"]);
        assert_eq!(out.losses.lists, 0);
    }

    #[test]
    fn a_note_on_an_author_line_is_kept() {
        let footnotes = format!(r#"<w:footnotes xmlns:w="{W_NS}"><w:footnote w:id="1"><w:p><w:r><w:t>An irreplaceable clue.</w:t></w:r></w:p></w:footnote></w:footnotes>"#);
        let styles = format!(r#"<w:styles xmlns:w="{W_NS}"><w:style w:type="paragraph" w:styleId="StoryByline"><w:name w:val="story byline"/></w:style></w:styles>"#);
        let document = doc(
            r#"<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>Arrival</w:t></w:r></w:p>
            <w:p><w:pPr><w:pStyle w:val="StoryByline"/></w:pPr><w:r><w:t>Ada</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>
            <w:p><w:r><w:t>We landed.</w:t></w:r></w:p>"#,
        );
        let out = parse(&crate::epub::zip(&[
            crate::epub::Entry::text("word/document.xml", &document),
            crate::epub::Entry::text("word/styles.xml", &styles),
            crate::epub::Entry::text("word/footnotes.xml", &footnotes),
        ]), "stem").unwrap();
        assert_eq!(out.losses.bylines, 1);
        assert_eq!(owned_notes(&out)[0]["attrs"]["body"], "An irreplaceable clue.");
        let text: String = out.imported.items.iter().filter_map(|item| item.body.as_deref()).collect();
        assert!(text.contains("We landed.") && !text.contains("Ada"), "{text}");
    }

    /// The same shape with a note on it was written by somebody: the note has
    /// no other copy, whether it sits on an entry or on the heading.
    #[test]
    fn a_contents_section_that_holds_a_note_is_kept_with_the_note() {
        let note = r#"<w:r><w:footnoteReference w:id="1"/></w:r>"#;
        let footnotes = format!(r#"<w:footnotes xmlns:w="{W_NS}"><w:footnote w:id="1"><w:p><w:r><w:t>An irreplaceable clue.</w:t></w:r></w:p></w:footnote></w:footnotes>"#);
        for (on_heading, on_entry) in [("", note), (note, "")] {
            let document = doc(&format!(
                r#"<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>Contents</w:t></w:r>{on_heading}</w:p>
                <w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Arrival</w:t></w:r>{on_entry}</w:p>
                <w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>Arrival</w:t></w:r></w:p>
                <w:p><w:r><w:t>We landed.</w:t></w:r></w:p>"#
            ));
            let bytes = crate::epub::zip(&[
                crate::epub::Entry::text("word/document.xml", &document),
                crate::epub::Entry::text("word/footnotes.xml", &footnotes),
            ]);
            let out = parse(&bytes, "stem").unwrap();
            assert_eq!(out.imported.derived_contents, None);
            assert_eq!(out.imported.items[0].title, "Contents");
            assert_eq!(owned_notes(&out)[0]["attrs"]["body"], "An irreplaceable clue.");
            assert_eq!(out.losses.lists, 1);
        }
    }

    #[test]
    fn a_part_is_read_in_utf_16_and_refused_when_it_cannot_be_read() {
        let document = doc("<w:p><w:r><w:t>The sea was still. \u{1f30a}</w:t></w:r></w:p>");
        let encoded = |order: fn(u16) -> [u8; 2], mark: bool| -> Vec<u8> {
            mark.then_some(0xfeff).into_iter().chain(document.encode_utf16()).flat_map(order).collect()
        };
        let mut odd = encoded(u16::to_le_bytes, true);
        odd.pop();
        let latin = [b"<w:document><w:body>".as_slice(), &[0xe9], b"</w:body></w:document>"].concat();
        for bytes in [
            encoded(u16::to_le_bytes, true),
            encoded(u16::to_be_bytes, true),
            encoded(u16::to_le_bytes, false),
            encoded(u16::to_be_bytes, false),
        ] {
            let package = crate::epub::zip(&[crate::epub::Entry { name: "word/document.xml".into(), bytes }]);
            let out = parse(&package, "stem").unwrap();
            assert!(out.imported.items[0].body.as_deref().unwrap().contains("The sea was still. \u{1f30a}"));
        }
        for bytes in [odd, latin] {
            let package = crate::epub::zip(&[crate::epub::Entry { name: "word/document.xml".into(), bytes }]);
            assert!(parse(&package, "stem").unwrap_err().contains("not UTF-8 or UTF-16"));
        }
        for xml in ["", "<w:document/>", "<w:other><w:body/></w:other>"] {
            assert!(parse(&package(xml, None), "stem").unwrap_err().contains("no document body"));
        }
    }

    #[test]
    fn alternate_content_is_read_once_wherever_it_sits() {
        let alternate = |choice: &str, fallback: &str| format!(
            r#"<mc:AlternateContent><mc:Choice Requires="x">{choice}</mc:Choice><mc:Fallback>{fallback}</mc:Fallback></mc:AlternateContent>"#
        );
        let paragraph = "<w:p><w:r><w:t>Only once.</w:t></w:r></w:p>";
        let bytes = package(&doc(&format!(
            "<w:p><w:r><w:t>First</w:t>{}<w:t>Third</w:t>{}{}</w:r></w:p>{}",
            alternate("<w:t>SECOND</w:t>", "<w:t>second</w:t>"),
            // How Word stores an emoji.
            alternate(r#"<w16se:symEx w16se:char="1F60A"/>"#, "<w:t>\u{1f60a}</w:t>"),
            alternate("<w:drawing/>", "<w:pict/>"),
            alternate(paragraph, paragraph),
        )), None);
        let out = parse(&bytes, "stem").unwrap();
        let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
        let texts: Vec<&str> = body["content"].as_array().unwrap().iter()
            .map(|block| block["content"][0]["text"].as_str().unwrap()).collect();
        assert_eq!(texts, ["FirstSECONDThird\u{1f60a}", "Only once."]);
        assert_eq!(out.losses, Losses { pictures: 1, ..Losses::default() });
    }

    #[test]
    fn an_alternate_whose_run_holds_nothing_readable_gives_way_to_its_fallback() {
        let bytes = package(&doc(r#"<w:p><mc:AlternateContent><mc:Choice Requires="x"><w:r><w:rPr><w:b/></w:rPr><x:new/></w:r></mc:Choice><mc:Fallback><w:r><w:t>kept</w:t></w:r></mc:Fallback></mc:AlternateContent></w:p>"#), None);
        let out = parse(&bytes, "stem").unwrap();
        assert!(out.imported.items[0].body.as_deref().unwrap().contains("kept"));
    }

    #[test]
    fn inserted_symbols_are_kept_or_leave_a_counted_placeholder() {
        let sym = |font: &str, code: &str| format!(r#"<w:sym w:font="{font}" w:char="{code}"/>"#);
        for (font, code, expected) in [
            ("Symbol", "F061", Some("α")), ("Symbol", "61", Some("α")), ("Symbol", "F0F2", Some("∫")), ("Symbol", "F0B7", Some("•")),
            ("Symbol", "F0D0", Some("∠")), ("Symbol", "F0E5", Some("∑")), ("Symbol", "F07E", Some("∼")),
            ("Wingdings", "F0E0", Some("→")), ("Wingdings", "F04A", Some("☺")), ("Arial", "2122", Some("™")), ("Arial", "00E9", Some("é")),
            ("Wingdings", "F0FC", None), ("Symbol", "F0F4", None), ("Odd", "F041", None), ("Arial", "0007", None), ("Arial", "zz", None),
        ] {
            let bytes = crate::epub::zip(&[
                crate::epub::Entry::text("word/document.xml", &doc(&format!(
                    r#"<w:p><w:r><w:t>a</w:t>{}<w:footnoteReference w:id="1" w:customMarkFollows="1"/>{}</w:r></w:p>"#, sym(font, code), sym("Symbol", "F02A")))),
                crate::epub::Entry::text("word/footnotes.xml", &format!(
                    r#"<w:footnotes xmlns:w="{W_NS}"><w:footnote w:id="1"><w:p><w:r>{}</w:r></w:p></w:footnote></w:footnotes>"#, sym(font, code))),
            ]);
            let out = parse(&bytes, "stem").unwrap();
            let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
            let shown = expected.unwrap_or("\u{fffd}");
            assert_eq!(words_of(&body["content"][0]), format!("a{shown}"), "{font} {code}");
            assert_eq!(owned_notes(&out)[0]["attrs"]["body"], shown, "{font} {code}");
            assert_eq!(out.losses, Losses { symbols: if expected.is_some() { 0 } else { 2 }, ..Losses::default() }, "{font} {code}");
        }
    }

    #[test]
    fn a_note_joins_paragraphs_whose_break_was_deleted() {
        let ended = r#"<w:pPr><w:rPr><w:del w:id="1"/></w:rPr></w:pPr>"#;
        let footnotes = format!(r#"<w:footnotes xmlns:w="{W_NS}"><w:footnote w:id="1"><w:p>{ended}<w:r><w:t>one </w:t></w:r></w:p><w:p><w:r><w:t>two</w:t></w:r></w:p><w:p><w:r><w:t>three</w:t></w:r></w:p></w:footnote></w:footnotes>"#);
        let bytes = crate::epub::zip(&[
            crate::epub::Entry::text("word/document.xml", &doc(r#"<w:p><w:r><w:t>See</w:t><w:footnoteReference w:id="1"/></w:r></w:p>"#)),
            crate::epub::Entry::text("word/footnotes.xml", &footnotes),
        ]);
        assert_eq!(owned_notes(&parse(&bytes, "stem").unwrap())[0]["attrs"]["body"], "one two\nthree");
    }

    #[test]
    fn a_blank_title_leaves_the_name_to_the_next_one_or_the_file() {
        let styled = |id: &str, text: &str| format!(r#"<w:p><w:pPr><w:pStyle w:val="{id}"/></w:pPr><w:r><w:t xml:space="preserve">{text}</w:t></w:r></w:p>"#);
        let style = |id: &str, name: &str| format!(r#"<w:style w:styleId="{id}"><w:name w:val="{name}"/></w:style>"#);
        let styles = format!(r#"<w:styles xmlns:w="{W_NS}">{}{}</w:styles>"#, style("T", "Title"), style("H1", "heading 1"));
        for (head, name) in [
            (styled("T", " "), "stem"),
            (format!("{}{}", styled("T", ""), styled("T", "The Book")), "The Book"),
            (styled("H1", " "), "stem"),
        ] {
            let body = doc(&format!("{head}<w:p><w:r><w:t>Words.</w:t></w:r></w:p>"));
            let out = parse(&package(&body, Some(&styles)), "stem").unwrap().imported;
            assert_eq!(out.name, name);
            assert_eq!(out.items.len(), 1);
        }
    }

    #[test]
    fn a_heading_after_a_later_title_stays_after_it() {
        let styled = |id: &str, text: &str| format!(
            r#"<w:p><w:pPr><w:pStyle w:val="{id}"/></w:pPr><w:r><w:t>{text}</w:t></w:r></w:p><w:p><w:r><w:t>{text} prose</w:t></w:r></w:p>"#
        );
        let style = |id: &str, name: &str| format!(r#"<w:style w:styleId="{id}"><w:name w:val="{name}"/></w:style>"#);
        let styles = format!(r#"<w:styles xmlns:w="{W_NS}">{}{}{}</w:styles>"#, style("T", "Title"), style("H1", "heading 1"), style("H2", "heading 2"));
        let document = doc(&[styled("T", "The Book"), styled("H1", "Before"), styled("T", "Interlude"), styled("H2", "After")].concat());
        let out = parse(&package(&document, Some(&styles)), "stem").unwrap();
        let rows: Vec<_> = out.imported.items.iter().map(|item| (item.title.as_str(), item.parent)).collect();
        assert_eq!(rows, [("The Book", None), ("Before", None), ("Interlude", None), ("After", None)]);
    }

    /// The same shape with one entry that names no heading is a real list a
    /// writer typed: kept, and counted as the list losses it is.
    #[test]
    fn a_list_that_is_not_the_contents_is_kept_and_counted() {
        let list = |t: &str| {
            format!(
                r#"<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>{t}</w:t></w:r></w:p>"#
            )
        };
        let h = |lvl: u32, t: &str| {
            format!(r#"<w:p><w:pPr><w:outlineLvl w:val="{lvl}"/></w:pPr><w:r><w:t>{t}</w:t></w:r></w:p>"#)
        };
        let body = format!("{}{}{}{}{}", h(0, "The Book"), h(1, "Notes"), list("One"), list("Elsewhere"), h(1, "One"));
        let out = parse(&package(&doc(&body), None), "stem").unwrap();
        let titles: Vec<&str> = out.imported.items.iter().map(|i| i.title.as_str()).collect();
        assert_eq!(titles, vec!["Notes", "One"]);
        assert_eq!(out.imported.derived_contents, None);
        assert_eq!(out.losses.lists, 2);
    }

    /// A PICTURE, A NOTE REFERENCE AND A COMMENT ANCHOR ARE EACH COUNTED
    /// ONCE, and none of them takes the paragraph's real prose with it.
    #[test]
    fn a_picture_a_note_and_a_comment_are_each_counted() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>A</w:t></w:r></w:p>
                   <w:p><w:commentRangeStart w:id="1"/><w:r><w:t>prose</w:t></w:r>
                   <w:r><w:drawing/></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>"#,
            ),
            None,
        );
        let out = parse_with_policy(&bytes, "stem", true).unwrap();
        assert_eq!(out.losses.pictures, 1);
        assert_eq!(out.losses.missing_note_bodies, 1);
        assert_eq!(out.losses.comments, 1);
        let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
        assert!(body.to_string().contains("prose"), "{body}");
    }

    #[test]
    fn a_comment_at_a_point_and_one_over_a_range_each_count_once() {
        let bytes = package(&doc(r#"<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>Here.</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>
            <w:r><w:commentReference w:id="1"/></w:r><w:r><w:commentReference w:id="2"/></w:r></w:p>"#), None);
        assert_eq!(parse(&bytes, "stem").unwrap().losses, Losses { comments: 3, ..Losses::default() });
    }

    #[test]
    fn a_deleted_paragraph_end_joins_the_next_paragraph() {
        let p = |mark: &str, text: &str| format!("<w:p><w:pPr><w:rPr>{mark}</w:rPr></w:pPr>{text}</w:p>");
        let t = |text: &str| format!("<w:r><w:t>{text}</w:t></w:r>");
        let (del, table) = (r#"<w:del w:id="1" w:author="Jo"/>"#, "<w:tbl><w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl>");
        for (body, expected) in [
            ([p(del, &t("Some")), p(del, &t("th")), p("", &t("ing"))].concat(), vec!["Something"]),
            // The words are gone too, so nothing is left to join.
            ([p(del, r#"<w:del w:id="2"><w:r><w:delText>gone</w:delText></w:r></w:del>"#), p("", &t("kept"))].concat(), vec!["kept"]),
            ([p(del, &t("before")), table.to_string(), p("", &t("after"))].concat(), vec!["before", "after"]),
            (p(del, &t("last")), vec!["last"]),
        ] {
            let out = parse(&package(&doc(&body), None), "stem").unwrap();
            let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
            let read: Vec<_> = body["content"].as_array().unwrap().iter().map(|block| block["content"][0]["text"].as_str().unwrap()).collect();
            assert_eq!(read, expected);
        }
    }

    #[test]
    fn numbering_from_a_style_counts_unless_it_is_taken_off_or_numbers_a_heading() {
        let style = |id: &str, more: &str| format!(r#"<w:style w:type="paragraph" w:styleId="{id}"><w:name w:val="{id}"/>{more}</w:style>"#);
        let list = |id: u8| format!(r#"<w:pPr><w:numPr><w:numId w:val="{id}"/></w:numPr></w:pPr>"#);
        let styles = format!(r#"<w:styles xmlns:w="{W_NS}">{}{}{}{}{}</w:styles>"#,
            style("List", &list(1)),
            style("Inner", r#"<w:basedOn w:val="List"/><w:pPr><w:numPr><w:ilvl w:val="1"/></w:numPr></w:pPr>"#),
            style("Off", &format!(r#"<w:basedOn w:val="List"/>{}"#, list(0))),
            style("Circle", r#"<w:basedOn w:val="Circle"/>"#),
            style("heading 1", &list(1)));
        for (style, own, expected) in [("List", "", 1), ("Inner", "", 1), ("Off", "", 0), ("Circle", "", 0), ("heading 1", "", 0),
            ("List", r#"<w:numPr><w:numId w:val="0"/></w:numPr>"#, 0)] {
            let body = doc(&format!(r#"<w:p><w:pPr><w:pStyle w:val="{style}"/>{own}</w:pPr><w:r><w:t>First</w:t></w:r></w:p>"#));
            assert_eq!(parse(&package(&body, Some(&styles)), "stem").unwrap().losses, Losses { lists: expected, ..Losses::default() }, "{style} {own}");
        }
    }

    #[test]
    fn a_list_numbered_by_its_style_is_never_taken_for_the_contents() {
        let styles = format!(r#"<w:styles xmlns:w="{W_NS}"><w:style w:type="paragraph" w:styleId="List"><w:name w:val="List"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style></w:styles>"#);
        let heading = |text: &str| format!(r#"<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>{text}</w:t></w:r></w:p>"#);
        let entry = |text: &str| format!(r#"<w:p><w:pPr><w:pStyle w:val="List"/></w:pPr><w:r><w:t>{text}</w:t></w:r></w:p>"#);
        let body = [heading("Plan"), entry("One"), entry("Two"), heading("One"), heading("Two")].concat();
        let out = parse(&package(&doc(&body), Some(&styles)), "stem").unwrap();
        let titles: Vec<_> = out.imported.items.iter().map(|item| item.title.as_str()).collect();
        assert_eq!(titles, ["Plan", "One", "Two"]);
        assert_eq!(out.losses.lists, 2);
    }

    #[test]
    fn tracked_changes_in_a_note_are_reported_once() {
        let document = doc(r#"<w:p><w:r><w:t>Text</w:t><w:footnoteReference w:id="1"/><w:footnoteReference w:id="1"/></w:r></w:p>"#);
        let footnotes = format!(r#"<w:footnotes xmlns:w="{W_NS}"><w:footnote w:id="1"><w:p>
            <w:del w:id="1" w:author="Jo"><w:r><w:delText>Before</w:delText></w:r></w:del><w:ins w:id="2" w:author="Kay"><w:r><w:t>After</w:t></w:r></w:ins></w:p></w:footnote></w:footnotes>"#);
        let parsed = parse(&crate::epub::zip(&[
            crate::epub::Entry::text("word/document.xml", &document), crate::epub::Entry::text("word/footnotes.xml", &footnotes),
        ]), "notes").unwrap();
        assert_eq!(parsed.losses, Losses { revisions: 2, ..Losses::default() });
        assert_eq!(owned_notes(&parsed)[0]["attrs"]["body"], "After");
    }

    /// A `w:fldSimple` FIELD KEEPS ITS CACHED RESULT TEXT AND IS COUNTED.
    #[test]
    fn a_field_keeps_its_result_and_is_counted() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>A</w:t></w:r></w:p>
                   <w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>3</w:t></w:r></w:fldSimple></w:p>"#,
            ),
            None,
        );
        let out = parse(&bytes, "stem").unwrap();
        assert_eq!(out.losses.fields, 1);
        let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
        assert!(body.to_string().contains('3'), "{body}");
    }

    /// A MISSING `word/document.xml` IS AN ERR NAMING IT.
    #[test]
    fn a_missing_document_xml_is_an_err_naming_it() {
        let bytes = crate::epub::zip(&[crate::epub::Entry::text("word/styles.xml", "<w:styles/>")]);
        let err = parse(&bytes, "stem").unwrap_err();
        assert!(err.contains("word/document.xml"), "{err}");
    }

    /// A NON-ZIP IS AN ERR.
    #[test]
    fn a_non_zip_is_an_err() {
        let err = parse(b"not a zip at all", "stem").unwrap_err();
        assert!(!err.is_empty());
    }

    /// THE FIVE ENTITIES AND A NUMERIC CHARACTER REFERENCE DECODE, on real
    /// text content read out of a `<w:t>`.
    #[test]
    fn entities_and_a_numeric_reference_decode() {
        let bytes = package(
            &doc(r#"<w:p><w:r><w:t>Tom &amp; Jerry &lt;shout&gt; &quot;go&quot; &apos;now&apos; &#x2014; end</w:t></w:r></w:p>"#),
            None,
        );
        let out = parse(&bytes, "stem").unwrap();
        let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
        let text = body["content"][0]["content"][0]["text"].as_str().unwrap();
        assert_eq!(text, "Tom & Jerry <shout> \"go\" 'now' \u{2014} end");
    }

    #[test]
    fn entity_lookahead_preserves_multibyte_text_and_attributes() {
        for suffix in ["é", "中", "😀"] {
            let text = format!("&amp;123456{suffix}");
            let bytes = package(&doc(&format!("<w:p><w:r><w:t>{text}</w:t></w:r></w:p>")), None);
            let out = parse(&bytes, "stem").unwrap();
            let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
            assert_eq!(body["content"][0]["content"][0]["text"], format!("&123456{suffix}"));
            assert_eq!(parse_attrs(&format!("value=\"{text}\"")), vec![("value".into(), format!("&123456{suffix}"))]);
        }
    }

    #[test]
    fn unused_package_parts_still_count_toward_the_import_entry_limit() {
        let mut entries = vec![crate::epub::Entry::text("word/document.xml", &doc("<w:p><w:r><w:t>prose</w:t></w:r></w:p>"))];
        entries.extend((0..128).map(|n| crate::epub::Entry::text(&format!("unused/{n}"), "")));
        let error = parse(&crate::epub::zip(&entries), "stem").unwrap_err();
        assert!(error.contains("128-entry limit"), "{error}");
    }

    /// A `Title`-styled paragraph names the book outright, even when a
    /// `heading 1` also exists -- Title always wins.
    #[test]
    fn a_title_style_names_the_book_outright() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>My Novel</w:t></w:r></w:p>
                   <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Chapter One</w:t></w:r></w:p>
                   <w:p><w:r><w:t>prose</w:t></w:r></w:p>"#,
            ),
            Some(&styles_xml(&[("Title", "Title", None), ("Heading1", "heading 1", None)])),
        );
        let out = parse(&bytes, "stem").unwrap();
        assert_eq!(out.imported.name, "My Novel");
        assert_eq!(titles(&out.imported), vec![("Chapter One", None, "scene")]);
    }

    #[test]
    fn a_second_title_without_prose_stays_in_the_outline() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Winter Harbour</w:t></w:r></w:p>
                   <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>A Novel in Letters</w:t></w:r></w:p>
                   <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Arrival</w:t></w:r></w:p>
                   <w:p><w:r><w:t>prose</w:t></w:r></w:p>"#,
            ),
            Some(&styles_xml(&[("Title", "Title", None), ("Heading1", "heading 1", None)])),
        );
        let out = parse(&bytes, "stem").unwrap();
        assert_eq!(out.imported.name, "Winter Harbour");
        assert_eq!(
            titles(&out.imported),
            vec![("A Novel in Letters", None, "part"), ("Arrival", None, "scene")]
        );
    }

    #[test]
    fn hyphens_and_returns_stored_as_elements_keep_words_apart() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:r><w:t>Scene</w:t></w:r></w:p>
                   <w:p><w:r><w:rPr><w:i/></w:rPr><w:t>mother</w:t><w:noBreakHyphen/><w:t>in</w:t><w:noBreakHyphen/><w:t>law</w:t></w:r>
                     <w:r><w:t>First</w:t><w:cr/><w:t>Second</w:t></w:r></w:p>"#,
            ),
            None,
        );
        let out = parse(&bytes, "stem").unwrap();
        let body: serde_json::Value =
            serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
        assert_eq!(
            body["content"][0]["content"],
            json!([
                {"type": "text", "text": "mother\u{2011}in\u{2011}law", "marks": [{"type": "em"}]},
                {"type": "text", "text": "First\nSecond"}
            ])
        );
        let mut note = NoteBody { body: String::new(), formatted: false, guides: 0, drawings: false, symbols: 0, equations: 0, paragraphs: 0, joins: false, revisions: 0 };
        let nodes = build_tree("<w:p><w:r><w:t>co</w:t><w:noBreakHyphen/><w:t>op</w:t><w:cr/><w:t>end</w:t></w:r></w:p>").unwrap();
        flatten_note(&nodes, &mut note);
        assert_eq!(note.body, "co\u{2011}op\nend");
    }

    /// NO `Title` STYLE AT ALL, and the document opens with a LONE
    /// `heading 1`, as a pandoc export of a Markdown `#` title does: it
    /// names the book and every OTHER heading's level is reduced by one.
    #[test]
    fn a_lone_leading_heading_1_names_the_book_and_shifts_the_rest() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Harbour Lights</w:t></w:r></w:p>
                   <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>One</w:t></w:r></w:p>
                   <w:p><w:r><w:t>prose</w:t></w:r></w:p>"#,
            ),
            Some(&styles_xml(&[("Heading1", "heading 1", None), ("Heading2", "heading 2", None)])),
        );
        let out = parse(&bytes, "stem").unwrap();
        assert_eq!(out.imported.name, "Harbour Lights");
        // heading 2 reduced to heading 1, so depth 0 -- a "part", since it
        // holds prose and therefore is a scene; asserted via type below.
        assert_eq!(titles(&out.imported), vec![("One", None, "scene")]);
    }

    /// TWO `heading 1` PARAGRAPHS: the promotion rule does not fire (the
    /// level-1 heading is not unique), so the name falls back to `stem` and
    /// both headings keep their own level.
    #[test]
    fn two_heading_1s_do_not_promote_either_and_the_name_is_the_stem() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>One</w:t></w:r></w:p>
                   <w:p><w:r><w:t>a</w:t></w:r></w:p>
                   <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Two</w:t></w:r></w:p>
                   <w:p><w:r><w:t>b</w:t></w:r></w:p>"#,
            ),
            Some(&styles_xml(&[("Heading1", "heading 1", None)])),
        );
        let out = parse(&bytes, "stem").unwrap();
        assert_eq!(out.imported.name, "stem");
        assert_eq!(
            titles(&out.imported),
            vec![("One", None, "scene"), ("Two", None, "scene")]
        );
    }

    /// DECISION 10'S ROUND TRIP: `docx::render` of a book, read back
    /// through `docx_import::parse`, equals `import::parse` of
    /// `export::manuscript` of the SAME book -- item for item -- for a
    /// fixture carrying a front item, parts, chapters, scenes with all
    /// three marks, a hard break, an empty chapter, and a title with `&`,
    /// `<` and `*`. Underline SURVIVES the DOCX trip where the SAME
    /// fixture through Markdown loses it -- the two formats must differ
    /// exactly where they must. `losses` is all zero for the crate's own
    /// export.
    #[test]
    fn the_docx_round_trip_matches_the_markdown_one_and_underline_survives_only_there() {
        let front = [("d".to_string(), "A & B < C".to_string(), 0i64)];
        let chapters = [
            ("p1".to_string(), "Part One".to_string(), 0i64),
            ("c1".to_string(), "Chapter One".to_string(), 1i64),
            ("s1".to_string(), "Opening".to_string(), 2i64),
            ("c2".to_string(), "Empty Chapter".to_string(), 1i64),
        ];
        let back: [(String, String, i64); 0] = [];

        let mut bodies: StdHashMap<String, String> = StdHashMap::new();
        bodies.insert(
            "s1".to_string(),
            json!({"type":"doc","content":[
                {"type":"paragraph","content":[
                    {"type":"text","text":"plain "},
                    {"type":"text","text":"loud","marks":[{"type":"strong"}]},
                    {"type":"text","text":" line one"},
                    {"type":"hard_break"},
                    {"type":"text","text":"line two "},
                    {"type":"text","text":"soft and under","marks":[{"type":"em"},{"type":"underline"}]},
                ]}
            ]})
            .to_string(),
        );

        let book = crate::export::Book {
            publication: None,
            single_scene: false,
            name: "A & B < C *",
            contents_title: "Contents",
            front: &front,
            chapters: &chapters,
            back: &back,
        };
        let docx = crate::docx::render(&book, &bodies, "en");
        let via_docx = parse(&docx.bytes, "stem").unwrap();
        assert_eq!(via_docx.losses, Losses::default());

        let markdown = crate::export::manuscript(&book, &bodies);
        let via_markdown = import::parse(markdown.text(), "stem");

        assert_eq!(via_docx.imported.name, via_markdown.name);
        assert_eq!(via_docx.imported.items.len(), via_markdown.items.len());
        for (a, b) in via_docx.imported.items.iter().zip(via_markdown.items.iter()) {
            assert_eq!(a.parent, b.parent, "{a:?} vs {b:?}");
            assert_eq!(a.item_type, b.item_type, "{a:?} vs {b:?}");
            assert_eq!(a.title, b.title, "{a:?} vs {b:?}");
        }

        // The scene's own body: underline survived the DOCX trip and did
        // not survive the Markdown one, for the SAME source body.
        let docx_body = via_docx.imported.items.iter().find(|i| i.title == "Opening").unwrap();
        let md_body = via_markdown.items.iter().find(|i| i.title == "Opening").unwrap();
        let docx_json: serde_json::Value = serde_json::from_str(docx_body.body.as_deref().unwrap()).unwrap();
        let md_json: serde_json::Value = serde_json::from_str(md_body.body.as_deref().unwrap()).unwrap();
        assert!(
            docx_json.to_string().contains("underline"),
            "{docx_json}"
        );
        assert!(
            !md_json.to_string().contains("underline"),
            "{md_json}"
        );
        assert_eq!(docx_json["content"][0]["content"][2]["text"], " line one\nline two ");
    }

    /// A `Title`-STYLED SECTION'S OWN PARAGRAPHS ARE EMITTED, not silently
    /// dropped: prose that sits between the `Title` paragraph and the
    /// document's first real heading is the writer's own opening lines and
    /// was never inside any chapter to begin with.
    #[test]
    fn a_title_sections_own_prose_becomes_a_root_scene() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>My Novel</w:t></w:r></w:p>
                   <w:p><w:r><w:t>opening line</w:t></w:r></w:p>
                   <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>One</w:t></w:r></w:p>
                   <w:p><w:r><w:t>chapter prose</w:t></w:r></w:p>"#,
            ),
            Some(&styles_xml(&[("Title", "Title", None), ("Heading1", "heading 1", None)])),
        );
        let out = parse(&bytes, "stem").unwrap();
        assert_eq!(out.imported.name, "My Novel");
        assert_eq!(out.imported.items.len(), 2, "{:?}", out.imported.items);
        let first = &out.imported.items[0];
        assert_eq!(first.item_type, "scene");
        assert!(first.body.as_deref().unwrap_or("").contains("opening line"), "{first:?}");
        assert_eq!(out.imported.items[1].title, "One");
    }

    /// `<w:b w:val="off"/>` IS NOT BOLD -- ST_OnOff's other false spelling.
    #[test]
    fn w_b_val_off_is_not_bold() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>A</w:t></w:r></w:p>
                   <w:p><w:r><w:rPr><w:b w:val="off"/></w:rPr><w:t>plain</w:t></w:r></w:p>"#,
            ),
            None,
        );
        let out = parse(&bytes, "stem").unwrap();
        let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
        assert!(body["content"][0]["content"][0].get("marks").is_none());
    }

    /// `w:outlineLvl` OF 9 IS BODY TEXT, not a tenth heading depth -- OOXML
    /// reserves 9 to mean "no outline level" and this build must not
    /// resolve it into `HeadingKind::Level(10)`. Checked both on the
    /// paragraph's own `outlineLvl` and on the style's.
    #[test]
    fn outline_lvl_9_is_not_a_heading() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>A</w:t></w:r></w:p>
                   <w:p><w:pPr><w:outlineLvl w:val="9"/></w:pPr><w:r><w:t>not a heading</w:t></w:r></w:p>
                   <w:p><w:pPr><w:pStyle w:val="Body9"/></w:pPr><w:r><w:t>also not a heading</w:t></w:r></w:p>"#,
            ),
            Some(&styles_xml(&[("Body9", "body text", Some(9))])),
        );
        let out = parse(&bytes, "stem").unwrap();
        assert_eq!(titles(&out.imported), vec![("A", None, "scene")]);
        let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
        assert!(body.to_string().contains("not a heading"), "{body}");
        assert!(body.to_string().contains("also not a heading"), "{body}");
    }

    /// PROSE BEFORE A LONE LEADING `heading 1` BLOCKS THE PROMOTION: with a
    /// non-empty preamble the book keeps its `stem` name and the heading
    /// keeps its own level, exactly as `import.rs`'s `preamble_blank` blocks
    /// the same promotion for Markdown.
    #[test]
    fn prose_before_the_lone_heading_1_blocks_promotion() {
        let bytes = package(
            &doc(
                r#"<w:p><w:r><w:t>an opening line</w:t></w:r></w:p>
                   <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Harbour Lights</w:t></w:r></w:p>
                   <w:p><w:r><w:t>prose</w:t></w:r></w:p>"#,
            ),
            Some(&styles_xml(&[("Heading1", "heading 1", None)])),
        );
        let out = parse(&bytes, "stem").unwrap();
        assert_eq!(out.imported.name, "stem");
        assert_eq!(
            titles(&out.imported),
            vec![("stem", None, "scene"), ("Harbour Lights", None, "scene")]
        );
    }

    /// `w:del` IS SKIPPED WHOLE: text Word tracked as deleted does not come
    /// back on import.
    #[test]
    fn deleted_tracked_text_is_not_imported() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>A</w:t></w:r></w:p>
                   <w:p><w:r><w:t>kept </w:t></w:r><w:del w:id="1"><w:r><w:delText>struck out</w:delText></w:r></w:del></w:p>"#,
            ),
            None,
        );
        let out = parse(&bytes, "stem").unwrap();
        let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
        assert!(body.to_string().contains("kept"), "{body}");
        assert!(!body.to_string().contains("struck out"), "{body}");
    }

    /// `w:ins` IS WALKED THROUGH: inserted tracked text is kept, exactly as
    /// an ordinary run would be.
    #[test]
    fn inserted_tracked_text_is_kept() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>A</w:t></w:r></w:p>
                   <w:p><w:ins w:id="1"><w:r><w:t>added text</w:t></w:r></w:ins></w:p>"#,
            ),
            None,
        );
        let out = parse(&bytes, "stem").unwrap();
        let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
        assert!(body.to_string().contains("added text"), "{body}");
    }

    /// `mc:AlternateContent`'s `mc:Fallback` CHILD IS SKIPPED: a drawing in
    /// `mc:Choice` and its pre-2010-Word `mc:Fallback` restatement are the
    /// SAME picture, and without skipping the fallback subtree it is
    /// counted twice.
    #[test]
    fn alternate_content_fallback_is_not_double_counted() {
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>A</w:t></w:r></w:p>
                   <w:p><mc:AlternateContent xmlns:mc="x">
                       <mc:Choice Requires="wps"><w:r><w:drawing/></w:r></mc:Choice>
                       <mc:Fallback><w:r><w:pict/></w:r></mc:Fallback>
                   </mc:AlternateContent></w:p>"#,
            ),
            None,
        );
        let out = parse_with_policy(&bytes, "stem", true).unwrap();
        assert_eq!(out.losses.pictures, 1, "{:?}", out.losses);
    }

    /// XML NESTING PAST 256 LEVELS IS REFUSED, naming the depth, rather than
    /// recursing this module's walkers into a stack overflow on a hostile
    /// file.
    #[test]
    fn deeply_nested_xml_is_refused() {
        let mut body = String::new();
        for _ in 0..300 {
            body.push_str("<w:sdt><w:sdtContent>");
        }
        body.push_str("<w:p><w:r><w:t>x</w:t></w:r></w:p>");
        for _ in 0..300 {
            body.push_str("</w:sdtContent></w:sdt>");
        }
        let bytes = package(&doc(&body), None);
        let err = parse(&bytes, "stem").unwrap_err();
        assert!(err.contains("256"), "{err}");
    }

    /// A HEADING'S TEXT IS TRIMMED, exactly as `import::title_text` reads a
    /// Markdown heading back: whitespace a writer left around the title is
    /// not part of it.
    #[test]
    fn a_headings_text_is_trimmed() {
        // Levels 2 and 3, not 1: a lone leading `heading 1` would promote
        // and take a different path through `build_items` that does not
        // exercise this assertion.
        let bytes = package(
            &doc(
                r#"<w:p><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:r><w:t>A</w:t></w:r></w:p>
                   <w:p><w:pPr><w:outlineLvl w:val="2"/></w:pPr><w:r><w:t>  Padded  </w:t></w:r></w:p>"#,
            ),
            None,
        );
        let out = parse(&bytes, "stem").unwrap();
        assert_eq!(out.imported.items[1].title, "Padded");
    }

    /// A CDATA SECTION'S TEXT IS READ, not lost by being consumed as a bogus
    /// tag name.
    #[test]
    fn cdata_text_is_read() {
        let bytes = package(
            &doc(r#"<w:p><w:r><w:t>before <![CDATA[cdata text]]> after</w:t></w:r></w:p>"#),
            None,
        );
        let out = parse(&bytes, "stem").unwrap();
        let body: serde_json::Value = serde_json::from_str(out.imported.items[0].body.as_deref().unwrap()).unwrap();
        assert!(body.to_string().contains("cdata text"), "{body}");
    }
}
