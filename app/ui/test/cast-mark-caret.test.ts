import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { expect, test } from "bun:test";
if (typeof globalThis.document === "undefined") GlobalRegistrator.register();
import { createEditor } from "../src/editor";

const run = (text: string, mark?: string) => ({ type: "text", text, ...(mark ? { marks: [{ type: mark }] } : {}) });

test("the name at the caret is found wherever formatting cuts it", () => {
  const mount = document.createElement("div"); document.body.append(mount);
  const json = { type: "doc", content: [{ type: "paragraph", content: [run("Look A"), run("n", "strong"), run("n! And Ann"), run("Ben", "em"), run(" left")] }] };
  const editor = createEditor(mount, { kind: "pmjson", json: json as never });
  try {
    editor.setCastNames([{ text: "Ann", memberId: "ann" }]);
    const at = (pos: number): string | undefined => { editor.restoreSelection(pos, pos); return editor.castMarkAtCaret()?.memberId; };
    // Look Ann: the two places inside the name.
    expect([at(7), at(8)]).toEqual(["ann", "ann"]);
    expect([at(3), at(11)]).toEqual([undefined, undefined]);
  } finally { editor.destroy(); mount.remove(); }
});
