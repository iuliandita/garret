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

  test("a whole document put back is one edit", () => {
    expect(editBetween(start("Rose left.").doc, start("Rose now left.").doc)).toEqual([[6, 6, 10]]);
    expect(editBetween(start("aaa").doc, start("aa").doc)).toEqual([[3, 4, 3]]);
    expect(editBetween(start("same").doc, start("same").doc)).toEqual([]);
  });
});
