import {
  closeHistory,
  isHistoryTransaction,
  redoDepth,
  undoDepth,
} from "prosemirror-history";
import type { Node as PmNode } from "prosemirror-model";
import type { EditorState, Transaction } from "prosemirror-state";

export type WordSource = "typing" | "pasted" | "imported" | "restored" | "unattributed";

/** `from..oldEnd` of the document before became `from..newEnd`. */
export type TextEdit = readonly [from: number, oldEnd: number, newEnd: number];

export interface EditSourceChange {
  source: WordSource;
  beforeWords?: number;
  /** What changed, in order. Absent when the caller cannot say. */
  edits?: readonly TextEdit[];
  /** The document these edits were made to. */
  before?: object;
  /** Edits the page itself made before these, which no undo takes back. */
  prior?: readonly TextEdit[];
  /** How many undo steps there were before and after. Absent for a change that
   *  is none. */
  undo?: { before: number; after: number; reverting: boolean };
  /** The very document a discarded draft put back. */
  restored?: object;
}

/** The edits `transactions` made, each in the document the one before it left. */
export function editsOf(transactions: readonly Transaction[]): TextEdit[] {
  const edits: TextEdit[] = [];
  for (const tr of transactions) tr.steps.forEach((step, index) => {
    let moved = false;
    // Ranges of one map count old positions together; earlier ones have
    // already moved the text by the time the next is applied.
    tr.mapping.maps[index]?.forEach((oldStart, oldEnd, newStart, newEnd) => {
      moved = true;
      edits.push([newStart, newStart + oldEnd - oldStart, newEnd]);
    });
    if (moved) return;
    // Formatting and attributes change a place without moving anything.
    const { from, to, pos } = step as unknown as { from?: number; to?: number; pos?: number };
    if (from !== undefined && to !== undefined) edits.push([from, to, to]);
    else if (pos !== undefined) edits.push([pos, pos + 1, pos + 1]);
  });
  return edits;
}

/** The one edit that turns `before` into `after`, or none. */
export function editBetween(before: PmNode, after: PmNode): TextEdit[] {
  const from = before.content.findDiffStart(after.content);
  const end = before.content.findDiffEnd(after.content);
  if (from === null || end === null) return [];
  // Repeated text lets the two scans meet past each other.
  const overlap = Math.max(0, from - Math.min(end.a, end.b));
  return [[from, end.a + overlap, end.b + overlap]];
}

/** Add one edit to a list. Typing on from the last one extends it. */
export function addEdit(edits: TextEdit[], next: TextEdit): void {
  const last = edits.at(-1);
  if (last === undefined || next[0] > last[2] || next[1] < last[0]) {
    edits.push(next);
    return;
  }
  const [from, oldEnd, newEnd] = last;
  edits[edits.length - 1] = [
    Math.min(from, next[0]),
    oldEnd + Math.max(0, next[1] - newEnd),
    Math.max(newEnd, next[1]) - next[1] + next[2],
  ];
}

function directSource(tr: Transaction): WordSource {
  if (tr.getMeta("wordSource") === "unattributed") return "unattributed";
  const event = tr.getMeta("uiEvent");
  return event === "paste" || event === "drop" ? "pasted" : "typing";
}

function align(labels: WordSource[], depth: number): void {
  if (labels.length > depth) labels.splice(0, labels.length - depth);
  while (labels.length < depth) labels.unshift("unattributed");
}

/** What one document has been through since its last save. */
export class EditAccount {
  private edits: TextEdit[] = [];
  /** The undo step each edit belongs to, counted from the oldest, or its
   *  negative for what undoing that step did, which a redo takes back. APART is
   *  for one that neither takes back whole: it began before the last save, or
   *  never was an undo step. The same text is not enough to tell. Two copies of a word
   *  that changed places leave the same text, and have still moved. */
  private steps: number[] = [];
  /** The document each edit was made to, for a discarded draft. */
  private before: (object | undefined)[] = [];
  private known = true;

  /** Past this many separate places the host compares the texts instead. */
  static readonly LIMIT = 10_000;
  private static readonly APART = 0;

  add(change: EditSourceChange | undefined): void {
    if (!this.known) return;
    if (change?.edits === undefined) { this.forget(); return; }
    for (const edit of change.prior ?? []) this.push(edit, EditAccount.APART, undefined);
    if (change.restored !== undefined) {
      const at = this.before.lastIndexOf(change.restored);
      if (at >= 0) { this.keep(at); return; }
    }
    const { undo } = change;
    let step = EditAccount.APART;
    if (undo?.reverting) {
      // Undo takes back the newest step, redo what undoing it did.
      const undoing = undo.after < undo.before;
      const reverted = undoing ? undo.before : -undo.after;
      let at = this.steps.length;
      while (at > 0 && this.steps[at - 1] === reverted) at--;
      if (at < this.steps.length) { this.keep(at); return; }
      step = -reverted;
    } else if (undo !== undefined) {
      // A new edit ends redoing. Past its limit the history also drops its
      // oldest steps, and the others count from a later one.
      const dropped = Math.max(0, undo.before + 1 - undo.after);
      const joined = undo.after === undo.before;
      this.steps = this.steps.map((old) => Math.max(EditAccount.APART, joined ? old : old - dropped));
      if (!joined || this.steps.at(-1) === undo.after) step = undo.after;
    }
    change.edits.forEach((edit, index) => this.push(edit, step, index === 0 ? change.before : undefined));
  }

  /** The edits to send: none when nothing moved or any of it is unknown. */
  toSend(): TextEdit[] | undefined {
    return this.known && this.edits.length > 0 ? [...this.edits] : undefined;
  }

  private push(edit: TextEdit, step: number, before: object | undefined): void {
    if (!this.known) return;
    if (this.edits.length > 0 && this.steps.at(-1) === step) addEdit(this.edits, edit);
    else this.edits.push(edit);
    if (this.edits.length > this.before.length) {
      this.before.push(before);
      this.steps.push(step);
    }
    // Typed and taken out again: nothing that was there has been touched.
    const last = this.edits.at(-1);
    if (last !== undefined && last[0] === last[1] && last[1] === last[2]) this.keep(this.edits.length - 1);
    if (this.edits.length > EditAccount.LIMIT) this.forget();
  }

  private keep(count: number): void {
    this.edits.length = count;
    this.steps.length = count;
    this.before.length = count;
  }

  private forget(): void {
    this.known = false;
    this.keep(0);
  }
}

/** Keeps source labels beside ProseMirror's bounded history without reading its
 * private plugin metadata. Labels are ordered oldest to newest, like the public
 * depths: overflow drops the oldest labels and undo/redo moves the newest one.
 */
export class EditSourceTracker {
  private done: WordSource[] = [];
  private undone: WordSource[] = [];
  private lastSource: WordSource | null = null;

  /** Source transitions are event boundaries. Same-source edits retain
   * ProseMirror's normal time, adjacency and composition grouping. */
  prepare(tr: Transaction): void {
    if (isHistoryTransaction(tr)) return;
    const source = directSource(tr);
    if (this.lastSource !== null && source !== this.lastSource) closeHistory(tr);
  }

  /** Call after applying `tr`. `beforeWords` is lazy because counting on every
   * keystroke would put a full-document scan back on the typing path. */
  record(
    tr: Transaction,
    before: EditorState,
    after: EditorState,
    beforeWords: () => number,
  ): EditSourceChange {
    const beforeDone = undoDepth(before) as number;
    const beforeUndone = redoDepth(before) as number;
    const afterDone = undoDepth(after) as number;
    const afterUndone = redoDepth(after) as number;
    let source: WordSource;

    align(this.done, beforeDone);
    align(this.undone, beforeUndone);

    if (isHistoryTransaction(tr)) {
      const undoing = afterDone === beforeDone - 1;
      const redoing = afterUndone === beforeUndone - 1;
      if (undoing && !redoing) {
        source = this.done.pop() ?? "unattributed";
        this.undone.push(source);
      } else if (redoing && !undoing) {
        source = this.undone.pop() ?? "unattributed";
        this.done.push(source);
      } else {
        source = "unattributed";
      }
    } else {
      source = directSource(tr);
      if (tr.getMeta("addToHistory") === false) {
        // The edit still contributes saved movement, but it created no event
        // whose source could be inherited by a later undo or redo.
      } else if (afterDone > beforeDone) {
        this.done.push(source);
      } else if (afterDone < beforeDone) {
        // The history plugin trims in batches after its configured depth is
        // exceeded. Keep the new event and discard the same oldest labels.
        this.done.splice(0, beforeDone - afterDone + 1);
        this.done.push(source);
      } else if (this.lastSource !== null && source !== this.lastSource) {
        // A source transition is explicitly closed in prepare(), so an equal
        // depth here is not a history event we can label from public evidence.
        source = "unattributed";
      }
    }

    align(this.done, afterDone);
    align(this.undone, afterUndone);

    const changedSource = this.lastSource === null || source !== this.lastSource;
    this.lastSource = source;
    return changedSource ? { source, beforeWords: beforeWords() } : { source };
  }

  reset(): void {
    this.done = [];
    this.undone = [];
    this.lastSource = null;
  }
}
