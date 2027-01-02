import type { Node as PmNode, Schema } from "prosemirror-model";
import { validFigureSide, type FigureSide } from "./document-format";

export type ReviewMark = "em" | "strong" | "underline";
export type ReviewAtom =
  | { type: "endnote"; attrs: { id: string; fmt: "text"; body: string } }
  | { type: "figure"; attrs: { id: string; asset_id: string; width: "full" | "half" | "page"; caption: string; alt: string; align?: FigureSide; caption_align?: FigureSide } }
  | { type: "scene_break" };
export type FragmentToken =
  | { kind: "open" | "close" }
  | { kind: "text"; text: string; marks?: ReviewMark[] }
  | { kind: "atom"; node: ReviewAtom };
export interface ReviewHunk {
  from: number;
  to: number;
  before: FragmentToken[];
  after: FragmentToken[];
}

interface Limits { readonly bytes: number; readonly tokens: number }
/** What a proposal may carry. */
const REVIEW: Limits = { bytes: 16 * 1024 * 1024, tokens: 100_000 };
const MAX_ATTRIBUTE_BYTES = 64 * 1024;
const encoder = new TextEncoder();

function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some((key) => !keys.includes(key))) {
    throw new Error("Unsupported review property");
  }
  return value as Record<string, unknown>;
}

function unicode(value: unknown, limit: number): string {
  if (typeof value !== "string" || encoder.encode(value).length > limit
    || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)) {
    throw new Error("Invalid review text");
  }
  return value;
}

function uuid(value: unknown): string {
  if (typeof value !== "string"
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)) {
    throw new Error("Invalid review instance or asset ID");
  }
  return value;
}

/** Validate before ProseMirror can discard properties. Assets resolve at the host. */
function validateRaw(value: unknown, limits: Limits): void {
  const root = object(value, ["type", "content"]);
  if (root.type !== "doc" || !Array.isArray(root.content) || !root.content.length) {
    throw new Error("Review document needs blocks");
  }
  let tokens = 0;
  const ids = new Set<string>();
  const atom = (raw: unknown, inline: boolean): void => {
    const node = object(raw, ["type", "attrs"]);
    if (node.type === "scene_break" && !inline) object(raw, ["type"]);
    else {
      const endnote = node.type === "endnote" && inline;
      if (!endnote && !(node.type === "figure" && !inline)) throw new Error("Unsupported review atom");
      const attrs = object(node.attrs, endnote ? ["id", "fmt", "body"] : ["id", "asset_id", "width", "caption", "alt", "align", "caption_align"]);
      const id = uuid(attrs.id);
      if (ids.has(id)) throw new Error("Duplicate review instance ID");
      ids.add(id);
      if (endnote) {
        if (attrs.fmt !== "text") throw new Error("Unsupported review endnote format");
        unicode(attrs.body, MAX_ATTRIBUTE_BYTES);
      } else {
        uuid(attrs.asset_id);
        if (typeof attrs.width !== "string" || !["full", "half", "page"].includes(attrs.width)) throw new Error("Unsupported review figure width");
        if (![attrs.align, attrs.caption_align].every(validFigureSide)) throw new Error("Unsupported review figure alignment");
        unicode(attrs.caption, MAX_ATTRIBUTE_BYTES); unicode(attrs.alt, MAX_ATTRIBUTE_BYTES);
      }
    }
    tokens++;
  };
  for (const raw of root.content) {
    if ((raw as { type?: unknown } | null)?.type !== "paragraph") atom(raw, false);
    else {
      const paragraph = object(raw, ["type", "content"]);
      if ("content" in paragraph && !Array.isArray(paragraph.content)) throw new Error("Unsupported review paragraph");
      tokens += 2;
      for (const child of (paragraph.content ?? []) as unknown[]) {
        if ((child as { type?: unknown } | null)?.type !== "text") atom(child, true);
        else {
          const node = object(child, ["type", "text", "marks"]);
          if (!unicode(node.text, limits.bytes) || ("marks" in node && !Array.isArray(node.marks))) throw new Error("Unsupported review text");
          const names = new Set<string>();
          for (const entry of (node.marks ?? []) as unknown[]) {
            const mark = object(entry, ["type"]);
            if (typeof mark.type !== "string" || !["em", "strong", "underline"].includes(mark.type)
              || names.has(mark.type)) throw new Error("Unsupported review mark");
            names.add(mark.type);
          }
          tokens++;
        }
        if (tokens > limits.tokens) throw new Error("Review document exceeds limit");
      }
    }
    if (tokens > limits.tokens) throw new Error("Review document exceeds limit");
  }
}

export function parseReviewBody(body: string, schema: Schema): PmNode {
  return parseWithin(body, schema, REVIEW);
}

/** A scene opened to be read or edited. It has no size limit: one that was
 *  saved has to open again. */
export function parseSceneBody(body: string, schema: Schema): PmNode {
  return parseWithin(body, schema, { bytes: Infinity, tokens: Infinity });
}

function parseWithin(body: string, schema: Schema, limits: Limits): PmNode {
  if (body.length > limits.bytes || encoder.encode(body).length > limits.bytes) throw new Error("Review document exceeds limit");
  const raw: unknown = JSON.parse(body);
  validateRaw(raw, limits);
  const doc = schema.nodeFromJSON(raw);
  validate(doc, limits);
  return doc;
}

function validate(doc: PmNode, limits = REVIEW): void {
  const schema = doc.type.schema;
  if (Object.keys(schema.nodes).some((name) => !["doc", "paragraph", "text", "endnote", "figure", "scene_break"].includes(name))
    || Object.keys(schema.marks).sort().join() !== "em,strong,underline") throw new Error("Unsupported review schema");
  doc.check();
  const raw: unknown = doc.toJSON();
  validateRaw(raw, limits);
  doc.descendants((node) => {
    if (["endnote", "figure", "scene_break"].includes(node.type.name) && (!node.isLeaf || node.nodeSize !== 1)) {
      throw new Error("Review atoms must have width one");
    }
  });
  if (encoder.encode(JSON.stringify(raw)).length > limits.bytes) throw new Error("Review document exceeds limit");
}

function atomToken(node: PmNode): FragmentToken {
  return { kind: "atom", node: node.toJSON() as ReviewAtom };
}

function fragment(doc: PmNode, from: number, to: number): FragmentToken[] {
  const result: FragmentToken[] = [];
  if (from === to) return result;
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.type.name === "paragraph") {
      if (pos >= from) result.push({ kind: "open" });
      node.forEach((child, offset) => {
        const start = pos + 1 + offset;
        if (start >= to || start + child.nodeSize <= from) return;
        if (!child.isText) result.push(atomToken(child));
        else {
          const value = child.text!.slice(Math.max(0, from - start), Math.min(child.nodeSize, to - start));
          const marks = child.marks.map((mark) => mark.type.name as ReviewMark).sort();
          if (value) result.push({ kind: "text", text: value, ...(marks.length ? { marks } : {}) });
        }
      });
      if (pos + node.nodeSize - 1 < to) result.push({ kind: "close" });
    } else result.push(atomToken(node));
    return false;
  });
  return result;
}

/** One enclosing proposal; UTF-16 text, paragraph edges and whole atoms retain positions.
 *
 *  Beside repeated text one change fits several places and the comparison finds
 *  the last of them. `firstEdit`, the earliest place the reviewer touched, says
 *  which copy they meant. */
export function proposalBetween(before: PmNode, after: PmNode, firstEdit?: number): ReviewHunk | null {
  validate(before);
  validate(after);
  if (before.type.schema !== after.type.schema) throw new Error("Review schemas differ");
  const from = before.content.findDiffStart(after.content);
  if (from === null) return null;
  const end = before.content.findDiffEnd(after.content)!;
  // Repeated text can make the independently found prefix and suffix overlap.
  const overlap = Math.max(0, from - Math.min(end.a, end.b));
  const to = end.a + overlap, newTo = end.b + overlap;
  const back = firstEdit === undefined ? 0 : from - firstEdit;
  const repeats = (doc: PmNode, upTo: number): boolean =>
    sameTokens(fragment(doc, from - back, from), fragment(doc, upTo - back, upTo));
  const shift = back > 0 && repeats(before, to) && repeats(after, newTo) ? back : 0;
  return {
    from: from - shift, to: to - shift,
    before: fragment(before, from - shift, to - shift), after: fragment(after, from - shift, newTo - shift),
  };
}

const sameTokens = (a: readonly FragmentToken[], b: readonly FragmentToken[]): boolean => JSON.stringify(a) === JSON.stringify(b);

/** How much of the scene is shown on either side of a change. */
const PASSAGE = 60;

/** The words on either side of a change, so that two alike can be told apart.
 *  Null when the change is not where it says. */
export function passageAround(doc: PmNode, from: number, to: number, before: readonly FragmentToken[]): { lead: string; tail: string } | null {
  const words = (tokens: readonly FragmentToken[]): string => tokens.map((token) => token.kind === "text" ? token.text : "").join("");
  if (from > to || to > doc.content.size || words(fragment(doc, from, to)) !== words(before)) return null;
  const start = doc.resolve(from), end = doc.resolve(to);
  const lead = (start.depth > 0 ? start.parent.textBetween(0, start.parentOffset) : "")
    || doc.resolve(start.depth > 0 ? start.before() : from).nodeBefore?.textContent || "";
  const tail = (end.depth > 0 ? end.parent.textBetween(end.parentOffset, end.parent.content.size) : "")
    || doc.resolve(end.depth > 0 ? end.after() : to).nodeAfter?.textContent || "";
  const left = [...lead], right = [...tail];
  return {
    lead: left.length > PASSAGE ? "\u2026" + left.slice(-PASSAGE).join("") : lead,
    tail: right.length > PASSAGE ? right.slice(0, PASSAGE).join("") + "\u2026" : tail,
  };
}
