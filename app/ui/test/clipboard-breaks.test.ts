// What a paste keeps of the line breaks and the emphasis it came with.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { expect, test } from "bun:test";
import { BreakParser } from "../src/clipboard-breaks";
import { createEditor, schema } from "../src/editor";
import { DOMParser } from "prosemirror-model";

if (typeof globalThis.document === "undefined") GlobalRegistrator.register();

type Run = [text: string, ...marks: string[]];

function editorWith(...paragraphs: string[]) {
  const mount = document.createElement("div");
  document.body.append(mount);
  const content = paragraphs.map((text) => text === "" ? { type: "paragraph" } : { type: "paragraph", content: [{ type: "text", text }] });
  const editor = createEditor(mount, { kind: "pmjson", json: { type: "doc", content } }, {});
  const surface = mount.querySelector<HTMLElement>(".ProseMirror")!;
  const clip = new Map<string, string>();
  const fire = (kind: "copy" | "paste"): void => {
    const event = new Event(kind, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: {
      types: [...clip.keys()], files: [],
      getData: (type: string) => clip.get(type) ?? "",
      setData: (type: string, value: string) => { clip.set(type, value); },
      clearData: () => { clip.clear(); },
    } });
    surface.dispatchEvent(event);
  };
  return {
    editor, clip, copy: () => fire("copy"), paste: () => fire("paste"),
    runs: (): Run[][] => (JSON.parse(editor.serialize()) as { content: { content?: { text: string; marks?: { type: string }[] }[] }[] })
      .content.map((block) => (block.content ?? []).map((run) => [run.text, ...(run.marks ?? []).map((mark) => mark.type)])),
    close: () => { editor.destroy(); mount.remove(); },
  };
}

test.each<[string, string, Run[][]]>([
  ["a break between two lines", "<p>One<br>Two</p>", [[["One\nTwo"]]]],
  ["bare lines with indented markup", "One\n<br>\n  Two<br>Three", [[["One\nTwo\nThree"]]]],
  ["an empty line", "<div>One<br><br>Two</div>", [[["One\n\nTwo"]]]],
  ["a break inside emphasis", "<p><i>One<br></i> Two</p>", [[["One\n", "em"], ["Two"]]]],
  ["table cells apart", "<table><tr><td>a<br>b</td></tr></table>", [[["a\nb"]]]],
  ["a break that only ends its paragraph", "<p>One<br></p><p>Two</p>", [[["One"]], [["Two"]]]],
  ["a break between two paragraphs", "<p>One</p><br><p>Two</p>", [[["One"]], [["Two"]]]],
  ["a break before the first line", "<p><br>One</p>", [[["One"]]]],
  ["a break between a paragraph and bare text", "<p>One</p><br>Two", [[["One"]], [["Two"]]]],
  ["a blank paragraph", "<p>One</p><p><br></p><p>Two</p>", [[["One"]], [], [["Two"]]]],
  ["a wrapper that says it is not bold", '<b style="font-weight:normal"><p>plain <span style="font-weight:700">bold</span></p></b>', [[["plain "], ["bold", "strong"]]]],
  ["a light run in bold text", '<b>loud <span style="font-weight:normal">soft</span></b>', [[["loud ", "strong"], ["soft"]]]],
  ["an upright run in italics", '<i>leaning <span style="font-style:normal">upright</span></i>', [[["leaning ", "em"], ["upright"]]]],
])("pasting keeps %s as it reads", (_name, html, want) => {
  const e = editorWith("");
  try {
    e.clip.set("text/html", html);
    e.clip.set("text/plain", "plain");
    e.paste();
    expect(e.runs()).toEqual(want);
  } finally { e.close(); }
});

test("copied verse comes back line for line, down to its spaces and its last break", () => {
  const verse = "One\n  Two \n\nThree\n";
  const e = editorWith(verse, "after");
  try {
    e.editor.selectRange(1, verse.length + 1);
    e.copy();
    expect(e.clip.get("text/html")).toContain("One<br>");
    const end = verse.length + 3 + "after".length;
    e.editor.restoreSelection(end, end);
    e.paste();
    expect(e.runs()).toEqual([[[verse]], [["after" + verse]]]);
  } finally { e.close(); }
});

test("a stylesheet is not a line of text", () => {
  const dom = document.createElement("div");
  dom.innerHTML = "<span><style>p { margin: 0 }</style><br>One</span>";
  const slice = new BreakParser(schema, DOMParser.fromSchema(schema).rules).parseSlice(dom);
  expect(slice.content.textBetween(0, slice.content.size)).toBe("One");
});
