import { describe, expect, test } from "bun:test";
import { EditorState } from "prosemirror-state";
import { addEdit, EditAccount, editBetween, editsOf, type TextEdit } from "../src/edit-source";
import { schema } from "../src/editor";

const start = (text: string) => EditorState.create({
  doc: schema.node("doc", null, [schema.node("paragraph", null, [schema.text(text)])]),
});
const merged = (edits: readonly TextEdit[]): TextEdit[] => {
  const list: TextEdit[] = [];
  for (const edit of edits) addEdit(list, edit);
  return list;
};

describe("the editor's account of a save", () => {
  test("separate changes stay separate, each in the text the one before left", () => {
    const state = start("Rose left. Rose stayed.");
    const tr = state.tr.delete(1, 12).insertText("!", 12, 13);
    expect(merged(editsOf([tr]))).toEqual([[1, 12, 1], [12, 13, 13]]);
  });

  test("typing on and backing out make one edit", () => {
    expect(merged([[5, 5, 6], [6, 6, 7], [7, 7, 8]])).toEqual([[5, 5, 8]]);
    expect(merged([[5, 5, 7], [6, 7, 6], [5, 6, 5], [4, 5, 4]])).toEqual([[4, 5, 4]]);
  });

  test("formatting names the place it changed", () => {
    const state = start("Rose left.");
    expect(editsOf([state.tr.addMark(1, 5, schema.marks.em!.create())])).toEqual([[1, 5, 5]]);
  });

  test("one unknown change makes the whole account unknown", () => {
    const account = new EditAccount();
    account.add({ source: "typing", edits: [[1, 12, 1]] });
    account.add(undefined);
    account.add({ source: "typing", edits: [[1, 1, 2]] });
    expect(account.toSend()).toBeUndefined();
  });

  test("undo takes back its own step, and only when the save has all of it", () => {
    const step = (account: EditAccount, before: number, after: number, edit: TextEdit, reverting = false) =>
      account.add({ source: "typing", edits: [edit], undo: { before, after, reverting } });
    const touching = new EditAccount();
    step(touching, 0, 1, [3, 3, 4]);
    step(touching, 1, 2, [1, 5, 1]);
    step(touching, 2, 1, [1, 1, 5], true);
    expect(touching.toSend()).toEqual([[3, 3, 4]]);
    // The step began before the last save, so what undo did is reported.
    const partial = new EditAccount();
    step(partial, 1, 1, [4, 4, 5]);
    step(partial, 1, 0, [3, 5, 3], true);
    expect(partial.toSend()).toEqual([[4, 4, 5], [3, 5, 3]]);
    // Redo takes back an undo, but not one that a later edit made final.
    const redone = new EditAccount();
    step(redone, 1, 0, [1, 6, 1], true);
    step(redone, 0, 1, [1, 1, 6], true);
    expect(redone.toSend()).toBeUndefined();
    const final = new EditAccount();
    step(final, 1, 0, [1, 6, 1], true);
    step(final, 0, 1, [9, 9, 10]);
    step(final, 1, 0, [9, 10, 9], true);
    step(final, 0, 1, [9, 9, 10], true);
    expect(final.toSend()).toEqual([[1, 6, 1], [9, 9, 10]]);
  });

  test("a whole document put back is one edit", () => {
    expect(editBetween(start("Rose left.").doc, start("Rose now left.").doc)).toEqual([[6, 6, 10]]);
    expect(editBetween(start("aaa").doc, start("aa").doc)).toEqual([[3, 4, 3]]);
    expect(editBetween(start("same").doc, start("same").doc)).toEqual([]);
  });
});
