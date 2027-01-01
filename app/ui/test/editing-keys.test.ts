import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { expect, test } from "bun:test";
if (typeof globalThis.document === "undefined") GlobalRegistrator.register();
import { editingKeys } from "../src/editing-keys";

test("the editor's own keys carry the modifier it listens for", () => {
  const all = ["undo", "redo", "italic", "bold", "underline"] as const;
  expect(all.map((key) => editingKeys(key, "MacIntel"))).toEqual(["Cmd+Z", "Cmd+Shift+Z", "Cmd+I", "Cmd+B", "Cmd+U"]);
  for (const platform of ["Linux x86_64", "Win32"]) {
    expect(all.map((key) => editingKeys(key, platform))).toEqual(["Ctrl+Z", "Ctrl+Shift+Z", "Ctrl+I", "Ctrl+B", "Ctrl+U"]);
  }
});
