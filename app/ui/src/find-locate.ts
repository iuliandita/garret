// app/ui/src/find-locate.ts
// Where in the open document is the word the search found?
//
// Host locators use UTF-16 positions for prose and field offsets for attributes.
import type { Node as PmNode } from "prosemirror-model";
import type { TextField } from "./document-projections";

/** Fold one string for comparison, ONE CODE POINT AT A TIME.
 *
 *  Not `text.toLowerCase()`, and the difference is not academic.
 *  `String.prototype.toLowerCase` implements Unicode SpecialCasing, which
 *  includes the Final_Sigma condition: it lowercases a word-final capital sigma
 *  to the final form. The host folds with Rust's `char::to_lowercase`, which is
 *  context-free and always yields the medial form. Fold the whole string here
 *  and a Greek word matches in the results panel and then cannot be located in
 *  the document at all -- the host says "in this scene" and this module says
 *  "nowhere in it".
 *
 *  Folding one code point at a time removes the context the special casing
 *  needs, which is exactly what makes the two agree. `[...text]` iterates code
 *  points rather than UTF-16 units, so a surrogate pair folds as one character
 *  instead of two halves. */
export function foldForFind(text: string): string {
  let out = "";
  for (const codePoint of text) out += codePoint.toLowerCase();
  return out;
}

/** The query as the host reads it, which also takes U+0085 for a space. */
export function trimQuery(query: string): string {
  return query.replace(/^[\p{White_Space}\uFEFF]+|[\p{White_Space}\uFEFF]+$/gu, "");
}

/** A range of `text` widened so that it holds no half character. */
export function wholeCharacters(text: string, from: number, to: number): [number, number] {
  return [from - Number((text.codePointAt(from - 1) ?? 0) > 0xffff), to + Number((text.codePointAt(to - 1) ?? 0) > 0xffff)];
}

export interface MatchRange {
  /** ProseMirror position of the first character of the match. */
  from: number;
  /** ProseMirror position after its last character. */
  to: number;
}

export interface FieldLocator {
  item_id?: string;
  instance_id: string | null;
  field: "prose" | "note" | "caption" | "alt";
  from: number;
  to: number;
  /** The words around the first match of a field, when the hit's own are from another. */
  snippet?: string;
}

export interface FieldMatch extends MatchRange {
  locator: FieldLocator;
  text: string;
  textFrom: number;
  textTo: number;
}

function offsets(text: string): { folded: string; starts: number[]; ends: number[] } {
  let folded = "";
  let offset = 0;
  const starts: number[] = [], ends: number[] = [];
  for (const codePoint of text) {
    const value = foldForFind(codePoint);
    folded += value;
    for (let i = 0; i < value.length; i++) { starts.push(offset); ends.push(offset + codePoint.length); }
    offset += codePoint.length;
  }
  return { folded, starts, ends };
}

interface SearchField extends TextField {
  positions: MatchRange[];
}

function searchFields(doc: PmNode): SearchField[] {
  const fields: SearchField[] = [];
  let prose: SearchField | undefined;
  const finish = (): void => {
    if (prose) fields.push(prose);
    prose = undefined;
  };
  const append = (text: string, from: number, synthetic = false): void => {
    prose ??= { instance_id: null, field: "prose", text: "", from, to: from, positions: [] };
    prose.text += text;
    for (let i = 0; i < text.length; i++) prose.positions.push({ from: from + (synthetic ? 0 : i), to: from + (synthetic ? 0 : i + 1) });
    prose.to = from + (synthetic ? 0 : text.length);
  };
  const attribute = (field: "note" | "caption" | "alt", text: string, id: string, from: number): void => {
    fields.push({ instance_id: id, field, text, from, to: from + 1, positions: [] });
  };
  doc.forEach((block, pos) => {
    if (block.type.name === "paragraph") {
      // The separator has no manuscript width; either bound maps inside the next paragraph.
      if (prose?.text) append(" ", pos + 1, true);
      block.forEach((child, offset) => {
        if (child.isText) append(child.text ?? "", pos + 1 + offset);
        else {
          finish();
          attribute("note", child.attrs.body as string, child.attrs.id as string, pos + 1 + offset);
        }
      });
    } else {
      finish();
      if (block.type.name === "figure") for (const field of ["caption", "alt"] as const) attribute(field, block.attrs[field] as string, block.attrs.id as string, pos);
    }
  });
  finish();
  return fields;
}

export function locateFieldMatches(doc: PmNode, query: string): FieldMatch[] {
  const needle = foldForFind(query);
  if (!needle) return [];
  const out: FieldMatch[] = [];
  for (const field of searchFields(doc)) {
    const { folded, starts, ends } = offsets(field.text);
    let at = folded.indexOf(needle);
    let taken = 0;
    while (at >= 0) {
      const start = starts[at], end = ends[at + needle.length - 1];
      // Two matches can end and begin inside one character that folds into
      // several. Only the first may have it.
      if (start !== undefined && end !== undefined && start >= taken) {
        taken = end;
        const prose = field.field === "prose";
        const from = prose ? field.positions[start]!.from : field.from;
        const to = prose ? field.positions[end - 1]!.to : field.to;
        out.push({ from, to, text: field.text, textFrom: start, textTo: end, locator: { instance_id: field.instance_id, field: field.field,
          from: prose ? from : start, to: prose ? to : end } });
      }
      at = folded.indexOf(needle, at + needle.length);
    }
  }
  return out;
}

export function locateMatches(doc: PmNode, query: string): MatchRange[] {
  return locateFieldMatches(doc, query).filter(hit => hit.locator.field === "prose").map(({ from, to }) => ({ from, to }));
}

export function locateFirstMatch(doc: PmNode, query: string, locator?: FieldLocator): MatchRange | null {
  if (locator === undefined) return locateMatches(doc, query)[0] ?? null;
  const hit = locateFieldMatches(doc, query).find(hit =>
    hit.locator.field === locator.field && hit.locator.instance_id === locator.instance_id
      && hit.locator.from === locator.from && hit.locator.to === locator.to);
  return hit ? { from: hit.from, to: hit.to } : null;
}
