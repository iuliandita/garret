import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterEach, expect, test } from "bun:test";
import { AllSelection, EditorState, NodeSelection, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { undo, redo } from "prosemirror-history";
import { createEditor, editorPlugins, schema, type Editor } from "../src/editor";
import { createDocumentAuthoring } from "../src/document-authoring";
import { t } from "../src/i18n";

if (typeof document === "undefined") GlobalRegistrator.register();
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const editors: Editor[] = [];
afterEach(() => { for (const editor of editors.splice(0)) editor.destroy(); document.body.replaceChildren(); });
function rig(committed = async () => true) {
  const mount = document.createElement("div"); document.body.append(mount);
  const editor = createEditor(mount, { kind: "pmjson", json: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Prose" }] }] } }, {
    authoring: true, onAtomCommit: committed,
  });
  editors.push(editor);
  return { editor, mount };
}
function field() { return document.querySelector<HTMLTextAreaElement>("#endnote-body")!; }
function press(key: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>("#endnote-editor button")].find(button => button.textContent === t(key));
  expect(button).toBeDefined(); button!.click();
}
function notes(editor: Editor) {
  return JSON.parse(editor.serialize()).content.flatMap((block: { content?: { type: string; attrs: { id: string; fmt: string; body: string } }[] }) => block.content ?? [])
    .filter((node: { type: string }) => node.type === "endnote") as { attrs: { id: string; fmt: string; body: string } }[];
}

for (const asked of [false, true]) test(`an endnote behind the Library is asked about in front of it (already asked ${asked})`, async () => {
  const { editor } = rig(); editor.editEndnote(); field().value = "Clue";
  const before = asked ? editor.confirmAtomDraft() : null;
  const panel = document.querySelector<HTMLElement>("#endnote-editor")!; panel.inert = true;
  const answer = (at: number) => { document.querySelectorAll<HTMLButtonElement>("dialog.upgrade-prompt button")[at]!.click(); };
  const keeping = editor.confirmAtomDraft(); answer(0);
  expect([await keeping, await before, editor.atomDraftPending(), field().value]).toEqual([false, asked ? false : null, true, "Clue"]);
  const leaving = editor.confirmAtomDraft(); answer(1);
  expect([await leaving, editor.atomDraftPending(), notes(editor).length]).toEqual([true, false, 0]);
});

test("figure registration precedes placement; properties, retry and undo retain identity", async () => {
  const mount = document.createElement("div"); document.body.append(mount);
  const asset = { id: crypto.randomUUID(), width_px: 1200, height_px: 800, orientation: 1 };
  let picked = false;
  let saved = false;
  let missingOriginal = false;
  const editor = createEditor(mount, { kind: "pmjson", json: { type: "doc", content: [{ type: "paragraph" }] } }, {
    authoring: true,
    pickFigure: async () => { expect(JSON.parse(editor.serialize()).content.some((node: { type: string }) => node.type === "figure")).toBe(false); picked = true; return asset; },
    figureDetails: async () => ({ asset, column_inches: 5, height_inches: 8, original_warning: missingOriginal ? "missing_or_changed" : null }),
    onAtomCommit: async () => saved,
  });
  editors.push(editor);
  editor.editFigure(); await tick();
  expect(picked).toBe(true);
  const alt = document.querySelector<HTMLTextAreaElement>("#figure-alt")!;
  const width = document.querySelector<HTMLSelectElement>("#figure-width")!;
  expect(document.querySelector("[data-resolution=warning]")).not.toBeNull();
  width.value = "half"; width.dispatchEvent(new Event("change"));
  expect(document.querySelector("[data-resolution=accepted]")).not.toBeNull();
  alt.value = "A mountain";
  document.querySelector<HTMLTextAreaElement>("#figure-caption")!.value = "The summit";
  press("authoring.save"); await tick();
  expect(editor.atomDraftPending()).toBe(true);
  const figures = () => JSON.parse(editor.serialize()).content.filter((node: { type: string }) => node.type === "figure");
  const original = figures()[0];
  expect(original.attrs).toMatchObject({ asset_id: asset.id, width: "half", alt: "A mountain", caption: "The summit" });
  saved = true; press("authoring.save"); await tick();
  expect(editor.atomDraftPending()).toBe(false);
  expect(figures()).toHaveLength(1);
  editor.undo(); expect(figures()).toHaveLength(0);
  editor.redo(); expect(figures()[0].attrs.id).toBe(original.attrs.id);
  const propertiesButton = mount.querySelector<HTMLButtonElement>("figure button")!;
  missingOriginal = true;
  const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  propertiesButton.dispatchEvent(enter);
  expect(enter.defaultPrevented).toBe(false);
  propertiesButton.click(); await tick();
  expect(alt.value).toBe("A mountain");
  expect(document.querySelector("#endnote-editor")!.textContent).toContain(t("figure.original-warning"));
  alt.value = "Changed mountain"; press("authoring.save"); await tick();
  expect(figures()[0].attrs.alt).toBe("Changed mountain");
  editor.undo(); expect(figures()[0].attrs.alt).toBe("A mountain");
  // Centered is what a figure starts as, and it is not written down.
  const align = document.querySelector<HTMLSelectElement>("#figure-align")!;
  const captionAlign = document.querySelector<HTMLSelectElement>("#figure-caption-align")!;
  const open = async () => { mount.querySelector<HTMLButtonElement>("figure button")!.click(); await tick(); };
  expect(Object.keys(figures()[0].attrs)).toEqual(["id", "asset_id", "width", "caption", "alt"]);
  await open();
  expect([align.value, captionAlign.value]).toEqual(["", ""]);
  align.value = "right"; captionAlign.value = "left"; press("authoring.save"); await tick();
  expect(figures()[0].attrs).toMatchObject({ align: "right", caption_align: "left", alt: "A mountain" });
  expect({ ...mount.querySelector<HTMLElement>("figure")!.dataset }).toMatchObject({ align: "right", captionAlign: "left" });
  // The form shows the figure, not what it was last left at.
  editor.undo(); await open();
  expect([align.value, captionAlign.value]).toEqual(["", ""]);
  press("authoring.cancel"); await tick(); editor.redo(); await open();
  expect([align.value, captionAlign.value]).toEqual(["right", "left"]);
  align.value = ""; captionAlign.value = ""; press("authoring.save"); await tick();
  expect(Object.keys(figures()[0].attrs)).toEqual(["id", "asset_id", "width", "caption", "alt"]);
});

test("a figure placed at the end of a scene leaves a paragraph to write in, in one change and one undo", async () => {
  const mount = document.createElement("div"); document.body.append(mount);
  const asset = { id: crypto.randomUUID(), width_px: 1200, height_px: 800, orientation: 1 };
  let changes = 0;
  const editor = createEditor(mount, { kind: "pmjson", json: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Prose" }] }] } }, {
    authoring: true, onChange: () => changes++, onAtomCommit: async () => true,
    pickFigure: async () => asset, figureDetails: async () => ({ asset, column_inches: 5, height_inches: 8, original_warning: null }),
  });
  editors.push(editor);
  const types = () => JSON.parse(editor.serialize()).content.map((node: { type: string }) => node.type);
  editor.restoreSelection(6, 6);
  editor.editFigure(); await tick();
  document.querySelector<HTMLTextAreaElement>("#figure-alt")!.value = "A mountain";
  press("authoring.save"); await tick();
  expect(types()).toEqual(["paragraph", "figure", "paragraph"]);
  expect(changes).toBe(1);
  editor.typeChar("Z");
  expect(JSON.parse(editor.serialize()).content[2].content[0].text).toBe("Z");
  editor.undo(); editor.undo();
  expect(types()).toEqual(["paragraph"]);
});

test("a scene opened with a figure last gets its paragraph without a change being reported", () => {
  const mount = document.createElement("div"); document.body.append(mount);
  let changes = 0;
  const figure = { type: "figure", attrs: { id: crypto.randomUUID(), asset_id: crypto.randomUUID(), width: "full", caption: "", alt: "x" } };
  const editor = createEditor(mount, { kind: "pmjson", json: { type: "doc", content: [{ type: "paragraph" }, figure] } }, { authoring: true, onChange: () => changes++ });
  editors.push(editor);
  expect(JSON.parse(editor.serialize()).content.map((node: { type: string }) => node.type)).toEqual(["paragraph", "figure", "paragraph"]);
  editor.replaceDoc({ kind: "pmjson", json: { type: "doc", content: [figure] } });
  expect(JSON.parse(editor.serialize()).content.map((node: { type: string }) => node.type)).toEqual(["figure", "paragraph"]);
  expect(changes).toBe(0);
});

test("a non-node selection starting at a figure inserts rather than editing its neighbour", async () => {
  const mount = document.createElement("div"); document.body.append(mount);
  const doc = schema.node("doc", null, [schema.nodes.figure.create({ id: crypto.randomUUID(), asset_id: crypto.randomUUID(), width: "full", caption: "Existing", alt: "Existing" }), schema.nodes.paragraph.create()]);
  const view = new EditorView(mount, { state: EditorState.create({ doc, selection: new AllSelection(doc), plugins: editorPlugins() }) });
  let picked = 0;
  const authoring = createDocumentAuthoring(view, { canEdit: () => true, committed: async () => true, draftChanged() {}, noteOffset: () => 0,
    pickFigure: async () => { picked++; return null; }, figureDetails: async () => { throw new Error("must not request neighbouring properties"); } });
  try { await authoring.figure(); expect(picked).toBe(1); expect(view.state.doc.eq(doc)).toBe(true); }
  finally { authoring.destroy(); view.destroy(); }
});

test("cancelled figure picker and discarded properties never manufacture a placement", async () => {
  const mount = document.createElement("div"); document.body.append(mount);
  let cancel = true;
  const asset = { id: crypto.randomUUID(), width_px: 400, height_px: 800, orientation: 6 };
  const editor = createEditor(mount, { kind: "pmjson", json: { type: "doc", content: [{ type: "paragraph" }] } }, {
    authoring: true, pickFigure: async () => cancel ? null : asset,
    figureDetails: async () => ({ asset, column_inches: 5, height_inches: 8 }),
  }); editors.push(editor);
  const before = editor.serialize(); editor.editFigure(); await tick();
  expect(editor.atomDraftPending()).toBe(false); expect(editor.serialize()).toBe(before);
  cancel = false; editor.editFigure(); await tick();
  expect(document.querySelector("[data-resolution=flag]")).not.toBeNull();
  const leave = editor.confirmAtomDraft(); press("authoring.cancel"); expect(await leave).toBe(false);
  expect(editor.atomDraftPending()).toBe(true);
  const discard = editor.confirmAtomDraft(); press("authoring.discard"); expect(await discard).toBe(true);
  expect(editor.serialize()).toBe(before);
});

test("note Save is isolated from typing; edit, delete, undo and redo retain identity and body", async () => {
  const { editor, mount } = rig();
  editor.typeChar("X");
  const typed = editor.serialize();
  editor.editEndnote();
  field().value = "Plain note\nSecond line";
  press("authoring.save"); await tick();
  const saved = editor.serialize();
  const id = notes(editor)[0].attrs.id;
  expect(notes(editor)[0].attrs.body).toBe("Plain note\nSecond line");
  editor.undo(); expect(editor.serialize()).toBe(typed);
  editor.redo(); expect(editor.serialize()).toBe(saved);
  editor.setNoteOffset(7);
  const reference = mount.querySelector<HTMLButtonElement>("button[data-endnote-id]")!;
  expect(reference.getAttribute("aria-label")).toMatch(/8$/);
  reference.click(); field().value = "Changed note";
  press("authoring.save"); await tick();
  expect(notes(editor)[0].attrs).toEqual({ id, fmt: "text", body: "Changed note" });
  editor.undo(); expect(editor.serialize()).toBe(saved);
  expect(editor.revealMatch("Plain note", { instance_id: id, field: "note", from: 0, to: 10 })).toBe(true);
  editor.deleteSelectedAtom(); expect(notes(editor)).toHaveLength(0);
  editor.undo(); expect(notes(editor)[0].attrs.id).toBe(id);
  editor.redo(); expect(notes(editor)).toHaveLength(0);
});

test("Cancel inserts nothing; leaving offers Save, Discard and Cancel without losing a draft", async () => {
  const { editor } = rig();
  const original = editor.serialize();
  editor.editEndnote(); field().value = "Uncommitted";
  press("authoring.cancel");
  expect(editor.serialize()).toBe(original);
  editor.editEndnote(); field().value = "Keep this draft";
  const first = editor.confirmAtomDraft();
  press("authoring.cancel"); expect(await first).toBe(false);
  expect(field().value).toBe("Keep this draft");
  expect(editor.atomDraftPending()).toBe(true);
  const escape = editor.confirmAtomDraft();
  field().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  expect(await escape).toBe(false);
  expect(field().value).toBe("Keep this draft");
  expect(editor.atomDraftPending()).toBe(true);
  const second = editor.confirmAtomDraft();
  press("authoring.discard"); expect(await second).toBe(true);
  expect(editor.serialize()).toBe(original);
  editor.editEndnote(); field().value = "Save on leaving";
  const third = editor.confirmAtomDraft();
  press("authoring.save"); expect(await third).toBe(true);
  expect(notes(editor)[0].attrs.body).toBe("Save on leaving");
});

test("a failed save keeps the draft; retry updates the same note and document replacement refuses", async () => {
  let succeeds = false;
  const { editor } = rig(async () => succeeds);
  editor.editEndnote(); field().value = "Recover this text";
  expect(() => editor.replaceDoc({ kind: "blocks", blocks: [] })).toThrow("draft");
  press("authoring.save"); await tick();
  expect(editor.atomDraftPending()).toBe(true);
  expect(field().value).toBe("Recover this text");
  expect(document.querySelector("#endnote-editor [role=alert]")!.textContent).toBe(t("authoring.failed"));
  const id = notes(editor)[0].attrs.id;
  succeeds = true;
  press("authoring.save"); await tick();
  expect(editor.atomDraftPending()).toBe(false);
  expect(notes(editor)).toHaveLength(1);
  expect(notes(editor)[0].attrs.id).toBe(id);
});

test("Cancel after a failed Save restores the original document and preceding undo history", async () => {
  const { editor } = rig(async () => false);
  const original = editor.serialize();
  editor.typeChar("X");
  const typed = editor.serialize();
  editor.editEndnote(); field().value = "Discard this failed attempt";
  press("authoring.save"); await tick();
  expect(notes(editor)).toHaveLength(1);
  press("authoring.cancel");
  expect(editor.serialize()).toBe(typed);
  editor.undo(); expect(editor.serialize()).toBe(original);
  editor.redo(); expect(editor.serialize()).toBe(typed);
  editor.redo(); expect(editor.serialize()).toBe(typed);
});

test("scene breaks insert and delete explicitly with undo/redo; literal asterisks remain prose", () => {
  const mount = document.createElement("div"); document.body.append(mount);
  const doc = schema.node("doc", null, schema.node("paragraph", null, schema.text("* * *")));
  const view = new EditorView(mount, { state: EditorState.create({ doc, plugins: editorPlugins() }) });
  const authoring = createDocumentAuthoring(view, { canEdit: () => true, committed: async () => true, draftChanged() {}, noteOffset: () => 0 });
  try {
    expect(view.state.doc.toJSON()).toEqual(doc.toJSON());
    authoring.sceneBreak();
    let pos = -1;
    view.state.doc.descendants((node, at) => { if (node.type.name === "scene_break") pos = at; });
    expect(pos).toBeGreaterThanOrEqual(0);
    expect(view.state.doc.textContent).toBe("* * *");
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos)));
    authoring.remove();
    expect(view.state.doc.toJSON().content.some((node: { type: string }) => node.type === "scene_break")).toBe(false);
    expect(undo(view.state, tr => view.dispatch(tr))).toBe(true);
    expect(view.state.doc.nodeAt(pos)!.type.name).toBe("scene_break");
    expect(redo(view.state, tr => view.dispatch(tr))).toBe(true);
    expect(view.state.doc.textContent).toBe("* * *");
  } finally { authoring.destroy(); view.destroy(); }
});

test.each(["figure", "scene_break"] as const)("a block made beside a selected %s replaces nothing", async (kind) => {
  const mount = document.createElement("div"); document.body.append(mount);
  const asset = { id: crypto.randomUUID(), width_px: 1200, height_px: 800, orientation: 1 };
  const kept = kind === "figure"
    ? schema.nodes.figure!.create({ id: crypto.randomUUID(), asset_id: crypto.randomUUID(), alt: "first", caption: "", width: "full" })
    : schema.nodes.scene_break!.create();
  const doc = schema.node("doc", null, [schema.node("paragraph", null, schema.text("before")), kept, schema.node("paragraph", null, schema.text("after"))]);
  const view = new EditorView(mount, { state: EditorState.create({ doc, plugins: editorPlugins() }) });
  const authoring = createDocumentAuthoring(view, { canEdit: () => true, committed: async () => true, draftChanged() {}, noteOffset: () => 0,
    pickFigure: async () => asset, figureDetails: async () => ({ asset, column_inches: 5, height_inches: 8, original_warning: null }) });
  const kinds = () => (view.state.doc.toJSON().content as { type: string }[]).map((node) => node.type);
  try {
    const pick = () => view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 8)));
    pick(); authoring.sceneBreak();
    expect(kinds()).toEqual(["paragraph", kind, "scene_break", "paragraph"]);
    expect(undo(view.state, tr => view.dispatch(tr))).toBe(true);
    // With a figure selected, the command opens that figure instead.
    if (kind === "figure") return;
    pick(); await authoring.figure(); await tick();
    document.querySelector<HTMLTextAreaElement>("#figure-alt")!.value = "second";
    press("authoring.save"); await tick();
    expect(kinds()).toEqual(["paragraph", "scene_break", "figure", "paragraph"]);
  } finally { authoring.destroy(); view.destroy(); }
});

test.each(["scene_break", "figure"] as const)("a %s made with an endnote or words selected goes after them", async (kind) => {
  const mount = document.createElement("div"); document.body.append(mount);
  const asset = { id: crypto.randomUUID(), width_px: 1200, height_px: 800, orientation: 1 };
  const note = schema.nodes.endnote!.create({ id: crypto.randomUUID(), fmt: "text", body: "kept" });
  const doc = schema.node("doc", null, schema.node("paragraph", null, [schema.text("one"), note, schema.text("two")]));
  const view = new EditorView(mount, { state: EditorState.create({ doc, plugins: editorPlugins() }) });
  const authoring = createDocumentAuthoring(view, { canEdit: () => true, committed: async () => true, draftChanged() {}, noteOffset: () => 0,
    pickFigure: async () => asset, figureDetails: async () => ({ asset, column_inches: 5, height_inches: 8, original_warning: null }) });
  const shape = () => (view.state.doc.toJSON().content as { type: string; content?: { type: string; text?: string }[] }[])
    .map((node) => node.content?.map((inner) => inner.text ?? inner.type).join("+") ?? node.type);
  const insert = async () => {
    if (kind === "scene_break") { authoring.sceneBreak(); return; }
    await authoring.figure(); await tick();
    press("authoring.save"); await tick();
  };
  try {
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 4)));
    await insert();
    expect(shape()).toEqual(["one+endnote", kind, "two"]);
    expect(undo(view.state, tr => view.dispatch(tr))).toBe(true);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, 4)));
    await insert();
    expect(shape()).toEqual(["one", kind, "endnote+two"]);
  } finally { authoring.destroy(); view.destroy(); }
});

test("a figure inserted with the whole scene selected goes after the scene", async () => {
  const mount = document.createElement("div"); document.body.append(mount);
  const asset = { id: crypto.randomUUID(), width_px: 1200, height_px: 800, orientation: 1 };
  const doc = schema.node("doc", null, [schema.nodes.scene_break!.create(), schema.node("paragraph", null, schema.text("words"))]);
  const view = new EditorView(mount, { state: EditorState.create({ doc, plugins: editorPlugins() }) });
  const authoring = createDocumentAuthoring(view, { canEdit: () => true, committed: async () => true, draftChanged() {}, noteOffset: () => 0,
    pickFigure: async () => asset, figureDetails: async () => ({ asset, column_inches: 5, height_inches: 8, original_warning: null }) });
  try {
    view.dispatch(view.state.tr.setSelection(new AllSelection(view.state.doc)));
    await authoring.figure(); await tick();
    document.querySelector<HTMLTextAreaElement>("#figure-alt")!.value = "a map";
    press("authoring.save"); await tick();
    expect((view.state.doc.toJSON().content as { type: string }[]).map((node) => node.type))
      .toEqual(["scene_break", "paragraph", "figure", "paragraph"]);
    expect(view.state.doc.textContent).toBe("words");
  } finally { authoring.destroy(); view.destroy(); }
});

test("the caret after a scene break is before the text that follows", () => {
  const mount = document.createElement("div"); document.body.append(mount);
  const doc = schema.node("doc", null, schema.node("paragraph", null, schema.text("one\u{1F600}two")));
  const view = new EditorView(mount, { state: EditorState.create({ doc, plugins: editorPlugins() }) });
  const authoring = createDocumentAuthoring(view, { canEdit: () => true, committed: async () => true, draftChanged() {}, noteOffset: () => 0 });
  try {
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 4)));
    authoring.sceneBreak();
    view.dispatch(view.state.tr.insertText("x"));
    expect((view.state.doc.toJSON().content as { content?: { text: string }[] }[]).map((node) => node.content?.[0]?.text))
      .toEqual(["one", undefined, "x\u{1F600}two"]);
  } finally { authoring.destroy(); view.destroy(); }
});

test("a figure that cannot be added offers nothing of the one before it", async () => {
  const mount = document.createElement("div"); document.body.append(mount);
  const asset = { id: crypto.randomUUID(), width_px: 1200, height_px: 800, orientation: 1 };
  let fail = false;
  const editor = createEditor(mount, { kind: "pmjson", json: { type: "doc", content: [{ type: "paragraph" }] } }, {
    authoring: true, onAtomCommit: async () => true,
    pickFigure: async () => { if (fail) throw new Error("unreadable"); return asset; },
    figureDetails: async () => ({ asset, column_inches: 5, height_inches: 8, original_warning: null }),
  });
  editors.push(editor);
  const panel = document.querySelector<HTMLElement>("#endnote-editor")!;
  const alt = document.querySelector<HTMLTextAreaElement>("#figure-alt")!;
  const shown = (el: HTMLElement): boolean => el.closest("[hidden]") === null;
  const save = [...panel.querySelectorAll("button")].find((button) => button.textContent === t("authoring.save"))!;
  editor.editFigure(); await tick();
  alt.value = "A mountain"; press("authoring.save"); await tick();
  fail = true; editor.editFigure(); await tick();
  expect([shown(panel), shown(alt), shown(save), panel.textContent!.includes(t("figure.open-failed"))]).toEqual([true, false, false, true]);
  expect(document.activeElement?.textContent).toBe(t("authoring.cancel"));
  // Nothing was made, so nothing is asked and the next try starts over.
  fail = false; editor.editFigure(); await tick();
  expect([shown(alt), shown(save), alt.value]).toEqual([true, true, ""]);
  press("authoring.cancel");
  fail = true; editor.editFigure(); await tick();
  expect(await editor.confirmAtomDraft()).toBe(true);
  expect(shown(panel)).toBe(false);
  editor.editFigure(); await tick();
  editor.editEndnote();
  expect([shown(field()), shown(save), document.activeElement === field()]).toEqual([true, true, true]);
});

test("the figure editor starts where its buttons can be reached in a low window", async () => {
  const height = window.innerHeight; Object.assign(window, { innerHeight: 240 });
  const mount = document.createElement("div"); document.body.append(mount);
  const asset = { id: crypto.randomUUID(), width_px: 1200, height_px: 800, orientation: 1 };
  const editor = createEditor(mount, { kind: "pmjson", json: { type: "doc", content: [{ type: "paragraph" }] } }, {
    authoring: true, pickFigure: async () => asset,
    figureDetails: async () => ({ asset, column_inches: 5, height_inches: 8, original_warning: null }),
  });
  editors.push(editor);
  try {
    editor.editFigure(); await tick();
    const panel = document.querySelector<HTMLElement>("#endnote-editor")!;
    expect([panel.style.top, panel.style.getPropertyValue("--editor-top")]).toEqual(["24px", "24px"]);
  } finally { Object.assign(window, { innerHeight: height }); }
});
