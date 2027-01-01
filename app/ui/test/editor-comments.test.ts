// app/ui/test/editor-comments.test.ts
// The mapping rule against a REAL EditorView and a real transaction.
//
// `comments.test.ts` proves the rule against a fake mapping, which is what makes
// each case readable. This file proves the wiring: that `tr.mapping` is what
// reaches it, that a `setCommentAnchors` transaction is not an edit, and that
// the anchors the flush reads are the mapped ones. An EditorView DOES construct
// under happy-dom - the recorded finding, first used by editor-onchange.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { describe, expect, spyOn, test } from "bun:test";
import { history, undo } from "prosemirror-history";
import { EditorState, type Transaction } from "prosemirror-state";
import { EditorView } from "prosemirror-view";

if (typeof globalThis.document === "undefined") GlobalRegistrator.register();

import { createEditor, schema, type DocInput, type Editor } from "../src/editor";
import { commentsKey, commentsPlugin, isOrphaned, MAX_MAPPED_COMMENTS } from "../src/comments";

/** "alpha beta gamma" as one paragraph. Positions: the paragraph opens at 0, so
 *  its text runs 1..17 and "beta" is 7..11. */
const input: DocInput = {
  kind: "blocks",
  blocks: [{ type: "paragraph", text: "alpha beta gamma" }],
};

function editorWith(anchors: { id: number; from: number; to: number; resolved?: boolean }[]): {
  editor: Editor;
  changes: () => number;
} {
  const mount = document.createElement("div");
  let changes = 0;
  const editor = createEditor(mount, input, { onChange: () => changes++ });
  editor.setCommentAnchors(anchors.map((a) => ({ resolved: false, ...a })));
  return { editor, changes: () => changes };
}

describe("anchors through a real transaction", () => {
  test("the passage a note is on can be read back out of the document", () => {
    const { editor } = editorWith([{ id: 1, from: 7, to: 11 }]);

    expect(editor.textIn(7, 11)).toBe("beta");

    editor.destroy();
  });

  test("edits from the last time a scene was open come before the ones since", () => {
    const mount = document.createElement("div");
    const editor = createEditor(mount, input, { onChange: () => undefined });
    editor.restoreSelection(1, 1); editor.typeChar("ZZ");
    const unread = editor.commentsUnread()!;
    const saved: DocInput = { kind: "blocks", blocks: [{ type: "paragraph", text: "ZZalpha beta gamma" }] };
    editor.replaceDoc(saved); editor.restoreSelection(1, 1); editor.typeChar("Y");
    editor.resumeUnreadComments(unread);
    editor.setCommentAnchors([{ id: 1, from: 7, to: 11, resolved: false }]);
    const at = editor.commentAnchors()[0]!;
    expect(editor.textIn(at.from, at.to)).toBe("beta");
    expect(editor.commentsUnread()).toBeNull();
    editor.destroy();
  });

  test("undo brings back a passage deleted before the notes were read", () => {
    for (const undone of [0, 1, 2]) {
      const editor = createEditor(document.createElement("div"), input, { onChange: () => undefined });
      editor.restoreSelection(11, 11);
      for (let n = 0; n < 4; n += 1) editor.erasePrev();
      if (undone > 0) editor.undo();
      // Undone before the list arrives, or after.
      editor.setCommentAnchors([{ id: 1, from: 7, to: 11, resolved: false }]);
      if (undone === 2) { editor.redo(); expect(isOrphaned(editor.commentAnchors()[0]!)).toBe(true); }
      if (undone !== 1) editor.undo();
      const at = editor.commentAnchors()[0]!;
      expect(editor.textIn(at.from, at.to)).toBe("beta");
      editor.destroy();
    }
  });

  test("typing before the passage moves the note with it", () => {
    const { editor } = editorWith([{ id: 1, from: 7, to: 11 }]);

    // `typeChar` inserts at the selection's `from`, so this puts one character
    // at position 1 - above the anchor, which is the case under test.
    editor.selectRange(1, 6);
    editor.typeChar("Z");

    expect(editor.commentAnchors()[0]?.from).toBe(8);
    // And it is still on the same word, which is the claim the number stands
    // for: an assertion on the position alone would pass for an anchor that
    // moved to the wrong place by the right amount.
    expect(editor.textIn(8, 12)).toBe("beta");

    editor.destroy();
  });

  test("deleting the passage ORPHANS the note rather than moving it", () => {
    const { editor } = editorWith([{ id: 1, from: 7, to: 11 }]);

    // A real shipped deletion, through the operation a writer would use.
    expect(editor.replaceAll("beta", "").replaced).toBe(1);
    const anchor = editor.commentAnchors()[0];

    expect(anchor?.from).toBe(anchor?.to);
    // And the note is not sitting on "gamma" or on "alpha".
    expect(editor.textIn(anchor?.from ?? 0, anchor?.to ?? 0)).toBe("");

    editor.destroy();
  });

  test("a followed passage that is gone is the empty range where it was", () => {
    const { editor } = editorWith([]);
    const range = editor.trackRange(7, 11);
    editor.replaceAll("beta", "");
    expect(range.current()).toBeNull();
    expect(range.reached()).toEqual({ from: 7, to: 7 });
    // Text typed in its place must not turn it around.
    editor.selectRange(6, 7);
    editor.typeChar("Z");
    const at = range.reached()!;
    expect(at.from).toBe(at.to);
    range.release();
    expect(range.reached()).toBeNull();
    editor.destroy();
  });

  test("a followed passage is lost to other words and comes back with its own", () => {
    const { editor } = editorWith([]);
    const range = editor.trackRange(7, 11);
    editor.replaceAll("beta", "gamma");
    expect(range.current()).toBeNull();
    editor.undo();
    expect(range.current()).toEqual({ from: 7, to: 11 });
    editor.redo();
    expect(range.current()).toBeNull();
    editor.destroy();
  });

  test("setting anchors is NOT an edit", () => {
    // It carries transaction meta and changes no document, so `docChanged` is
    // false and nothing marks the scene dirty. A note is not prose.
    const { editor, changes } = editorWith([{ id: 1, from: 7, to: 11 }]);

    editor.setCommentAnchors([{ id: 2, from: 1, to: 6, resolved: false }]);

    expect(changes()).toBe(0);
    expect(editor.commentAnchors().map((a) => a.id)).toEqual([2]);

    editor.destroy();
  });

  test("typing before the first list arrives still leaves each note on its passage", () => {
    const editor = createEditor(document.createElement("div"), input, { onChange: () => undefined });
    editor.selectRange(1, 1);
    editor.typeChar("Z");
    editor.typeChar("Y");
    editor.setCommentAnchors([{ id: 1, from: 7, to: 11, resolved: false }]);

    const anchor = editor.commentAnchors()[0]!;
    expect(editor.textIn(anchor.from, anchor.to)).toBe("beta");
    editor.destroy();
  });

  test("a later list from the store does not undo unsaved movement", () => {
    const { editor } = editorWith([{ id: 1, from: 7, to: 11 }]);
    editor.selectRange(1, 1);
    editor.typeChar("Z");
    // What a resolve reads back before the keystroke above is saved.
    editor.setCommentAnchors([
      { id: 1, from: 7, to: 11, resolved: true },
      { id: 2, from: 1, to: 2, resolved: false },
    ]);

    const [known, added] = editor.commentAnchors();
    expect(editor.textIn(known!.from, known!.to)).toBe("beta");
    expect(known!.resolved).toBe(true);
    expect(added!.from).toBe(1);
    editor.destroy();
  });

  test("a fresh list clears an earlier cap", () => {
    // Positions arriving from the store describe the document as it now is, so
    // there is nothing stale left to refuse.
    const many = Array.from({ length: MAX_MAPPED_COMMENTS + 1 }, (_, i) => ({
      id: i + 1,
      from: 1,
      to: 2,
    }));
    const { editor } = editorWith(many);
    editor.typeChar("x");
    expect(editor.commentsCapped()).toBe(true);

    editor.setCommentAnchors([{ id: 1, from: 7, to: 11, resolved: false }]);

    expect(editor.commentsCapped()).toBe(false);

    editor.destroy();
  });

  test("past the ceiling the positions stop moving and the editor says so", () => {
    const many = Array.from({ length: MAX_MAPPED_COMMENTS + 1 }, (_, i) => ({
      id: i + 1,
      from: 7,
      to: 11,
    }));
    const { editor } = editorWith(many);

    editor.selectRange(1, 6);
    editor.typeChar("Z");

    expect(editor.commentsCapped()).toBe(true);
    // UNCHANGED. The last positions written are the last ones known to be right.
    expect(editor.commentAnchors()[0]?.from).toBe(7);

    editor.destroy();
  });

  test("under the ceiling nothing is capped", () => {
    // The boundary from the passing side, so the comparison is tested and not
    // only the arithmetic.
    const many = Array.from({ length: MAX_MAPPED_COMMENTS }, (_, i) => ({
      id: i + 1,
      from: 7,
      to: 11,
    }));
    const { editor } = editorWith(many);

    editor.selectRange(1, 6);
    editor.typeChar("Z");

    expect(editor.commentsCapped()).toBe(false);
    expect(editor.commentAnchors()[0]?.from).toBe(8);

    editor.destroy();
  });

  test("replacing the document leaves no anchors behind", () => {
    // `replaceDoc` builds a fresh EditorState, so the plugin starts empty. If it
    // did not, the previous scene's notes would underline whatever prose happens
    // to sit at those positions in the new one.
    const { editor } = editorWith([{ id: 1, from: 7, to: 11 }]);

    editor.replaceDoc({ kind: "blocks", blocks: [{ type: "paragraph", text: "elsewhere" }] });

    expect(editor.commentAnchors()).toEqual([]);

    editor.destroy();
  });
});

describe("selecting a passage from the panel", () => {
  test("a live range is selected", () => {
    const { editor } = editorWith([]);

    expect(editor.selectRange(7, 11)).toBe(true);
    expect(editor.selection()).toEqual({ from: 7, to: 11 });

    editor.destroy();
  });

  test("a collapsed range is refused rather than dropping the caret somewhere", () => {
    const { editor } = editorWith([]);

    expect(editor.selectRange(7, 7)).toBe(false);

    editor.destroy();
  });

  test("a range past the end of the document is refused", () => {
    // A panel row can outlive the prose it points at, and an out-of-range
    // TextSelection.create throws - from inside a click handler.
    const { editor } = editorWith([]);

    expect(editor.selectRange(5, 9000)).toBe(false);
    expect(editor.textIn(5, 9000)).toBe("");

    editor.destroy();
  });
});

describe("a passage that is dragged or replaced", () => {
  /** Drag the selected text to `to`, the way the page sees it: no layout here,
   *  so the position under the pointer is handed over. */
  function drag(mount: HTMLElement, editor: Editor, from: number, to: number, at: number): void {
    editor.selectRange(from, to);
    const dom = mount.querySelector(".ProseMirror")!;
    let under = from + 1;
    const pointer = spyOn(EditorView.prototype, "posAtCoords").mockImplementation(() => ({ pos: under, inside: 0 }));
    const held = new Map<string, string>();
    const dataTransfer = { types: [], files: [], items: [], effectAllowed: "", dropEffect: "",
      clearData: () => held.clear(), setData: (type: string, value: string) => held.set(type, value), getData: (type: string) => held.get(type) ?? "" };
    const fire = (type: string): void => {
      dom.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { clientX: 1, clientY: 1, button: 0, dataTransfer }));
    };
    try { fire("dragstart"); under = at; fire("drop"); } finally { pointer.mockRestore(); }
  }
  function mounted(anchors: [number, number, number][]) {
    const mount = document.createElement("div");
    document.body.append(mount);
    let changes = 0;
    const editor = createEditor(mount, input, { onChange: () => changes++ });
    editor.setCommentAnchors(anchors.map(([id, from, to]) => ({ id, from, to, resolved: false })));
    const on = (id = 1): string => {
      const at = editor.commentAnchors().find((anchor) => anchor.id === id)!;
      return at.from < at.to ? editor.textIn(at.from, at.to) : "";
    };
    return { mount, editor, on, changes: () => changes, end: () => { editor.destroy(); mount.remove(); } };
  }

  test("the note goes with dragged text, and back with undo and redo", () => {
    // The selection reaches past both notes, so each is found by where it was in it.
    const r = mounted([[1, 7, 11], [2, 6, 7]]);
    drag(r.mount, r.editor, 6, 12, 17);
    expect(r.editor.textIn(1, 17)).toBe("alphagamma beta ");
    expect([r.on(1), r.on(2)]).toEqual(["beta", " "]);
    expect(r.editor.commentAnchors()[0]!.from).toBe(12);
    r.editor.undo();
    expect([r.on(1), r.editor.commentAnchors()[0]!.from]).toEqual(["beta", 7]);
    r.editor.redo();
    expect([r.on(1), r.editor.commentAnchors()[0]!.from]).toEqual(["beta", 12]);
    r.end();
  });

  test("the note goes with whole paragraphs dropped into another one", () => {
    const mount = document.createElement("div"); document.body.append(mount);
    const editor = createEditor(mount, { kind: "blocks", blocks: ["abc", "DEF", "xyz"].map((text) => ({ type: "paragraph" as const, text })) });
    try {
      editor.setCommentAnchors([{ id: 1, from: 6, to: 9, resolved: false }]);
      const on = (): string => { const at = editor.commentAnchors()[0]!; return editor.textIn(at.from, at.to); };
      expect(on()).toBe("DEF");
      drag(mount, editor, 1, 11, 12);
      expect(editor.serialize()).toContain("xabc");
      expect(on()).toBe("DEF");
      editor.undo(); expect([on(), editor.commentAnchors()[0]!.from]).toEqual(["DEF", 6]);
      editor.redo(); expect([on(), editor.commentAnchors()[0]!.from]).toEqual(["DEF", 7]);
    } finally { editor.destroy(); mount.remove(); }
  });

  test.each([7, 9, 11])("text dropped where it came from (%i) is not an edit", (at) => {
    const r = mounted([[1, 7, 11]]);
    drag(r.mount, r.editor, 7, 11, at);
    expect(r.changes()).toBe(0);
    expect(r.editor.commentAnchors()[0]).toMatchObject({ from: 7, to: 11 });
    r.end();
  });

  test("a replaced passage takes its note, and undo brings both back", () => {
    const r = mounted([[1, 7, 11]]);
    expect(r.editor.replaceAll("beta", "omega").replaced).toBe(1);
    expect(r.editor.textIn(1, 18)).toBe("alpha omega gamma");
    expect(r.on()).toBe("");
    // The same word typed by hand is new text.
    r.editor.selectRange(1, 1);
    r.editor.typeChar("beta");
    expect(r.on()).toBe("");
    r.editor.undo();
    r.editor.undo();
    expect(r.editor.textIn(1, 17)).toBe("alpha beta gamma");
    expect(r.on()).toBe("beta");
    r.end();
  });

  /** Backspace from the end of a passage to its start. */
  function erase(editor: Editor, from: number, to: number): void {
    editor.restoreSelection(to, to);
    for (let left = to; left > from; left--) editor.erasePrev();
  }

  test("undo returns each note to its own copy of a repeated word", () => {
    const r = mounted([[1, 1, 4]]);
    r.editor.replaceDoc({ kind: "blocks", blocks: [{ type: "paragraph", text: "cat and cat" }] });
    r.editor.setCommentAnchors([{ id: 1, from: 1, to: 4, resolved: false }]);
    erase(r.editor, 1, 4);
    erase(r.editor, 6, 9);
    r.editor.undo();
    expect(r.editor.textIn(1, 9)).toBe(" and cat");
    expect(r.on()).toBe("");
    r.editor.undo();
    expect(r.editor.commentAnchors()[0]).toMatchObject({ from: 1, to: 4 });
    r.end();
  });

  test("one undo of letters typed and deleted together brings the whole passage back", () => {
    const r = mounted([[1, 7, 11]]);
    r.editor.restoreSelection(11, 11);
    r.editor.typeChar("s");
    erase(r.editor, 7, 12);
    expect(r.on()).toBe("");
    r.editor.undo();
    expect(r.editor.textIn(1, 17)).toBe("alpha beta gamma");
    expect(r.editor.commentAnchors()[0]).toMatchObject({ from: 7, to: 11 });
    r.editor.redo();
    expect(r.on()).toBe("");
    r.end();
  });

  describe("without the editor around it", () => {
    function stateWith(text: string, from: number, to: number) {
      const doc = schema.node("doc", null, [schema.node("paragraph", null, [schema.text(text)])]);
      let state = EditorState.create({ doc, plugins: [history(), commentsPlugin()] });
      const apply = (tr: Transaction): void => { state = state.apply(tr); };
      apply(state.tr.setMeta(commentsKey, [{ id: 1, from, to, resolved: false }]));
      return { state: () => state, apply, at: () => commentsKey.getState(state)!.anchors[0]! };
    }

    test("an undo beside an edit kept out of the history never misplaces a note", () => {
      const r = stateWith("alpha beta gamma", 7, 11);
      r.apply(r.state().tr.delete(7, 11));
      r.apply(r.state().tr.insertText("new ", 1).setMeta("addToHistory", false));
      undo(r.state(), r.apply);
      expect(r.state().doc.textContent).toBe("new alpha beta gamma");
      expect(isOrphaned(r.at())).toBe(true);
    });

    test("the same words put elsewhere are new text unless they were dropped there", () => {
      for (const dropped of [false, true]) {
        const r = stateWith("alpha beta gamma", 7, 11);
        const tr = r.state().tr.delete(7, 11).insertText("beta", 1);
        r.apply(dropped ? tr.setMeta("uiEvent", "drop") : tr);
        expect(isOrphaned(r.at())).toBe(!dropped);
      }
    });
  });

  test("a change inside the passage keeps the note", () => {
    const r = mounted([[1, 1, 11]]);
    r.editor.replaceAll("beta", "omega");
    expect(r.on()).toBe("alpha omega");
    r.end();
  });

  test("a passage replaced before its notes were read takes them too", () => {
    const mount = document.createElement("div");
    const editor = createEditor(mount, input, { onChange: () => undefined });
    editor.replaceAll("beta", "omega");
    editor.setCommentAnchors([{ id: 1, from: 7, to: 11, resolved: false }]);
    const at = editor.commentAnchors()[0]!;
    expect(at.from).toBe(at.to);
    editor.destroy();
  });
});
