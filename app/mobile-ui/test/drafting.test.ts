import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { expect, test } from "bun:test";
if (typeof globalThis.document === "undefined") GlobalRegistrator.register();
import { createMobileWorkspace, type MobileScene } from "../src/workspace";
import type { MobileDrafting, MobileComment } from "../src/drafting";
import { mobileMessages } from "../src/messages";

const body = (text: string) => JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
const scenes: MobileScene[] = [{ id: "a", title: "Arrival", depth: 1 }, { id: "b", title: "Departure", depth: 1 }];
const structure = [
  { id: "chapter", parent_id: null, type: "chapter", title: "Before", rev: 1, depth: 0 },
  ...scenes.map(scene => ({ ...scene, parent_id: "chapter", type: "scene", rev: 4 })),
  { id: "later", parent_id: null, type: "chapter", title: "Later", rev: 7, depth: 0 },
];
const task = () => new Promise(resolve => setTimeout(resolve, 0));
function fixture(overrides: Partial<MobileDrafting> = {}, locale: "en" | "de" = "en", theme: "light" | "dark" = "light", initialBody = body("Tide at dawn, tide at dusk"), noteOffset: () => number | Promise<number> = () => 0, localDay = () => "2026-10-17") {
  const host: MobileDrafting = {
    structure: async () => structure,
    rename: async () => scenes, move: async () => scenes,
    find: async () => ({ results: [], truncated: false, skipped: 0 }),
    goals: async () => ({ target: "500", today: 12, available: true, collecting: true }),
    notes: async () => ({ body: "Watch the tide" }), saveNotes: async () => {},
    reference: async () => ({ skipped: 1, notes: [{ title: "Harbour", body: "A tidal port" }], cast: [{ name: "Ada", summary: "The captain", aliases: ["Skipper"], fields: [{ label: "Ship", value: "Ferry" }] }] }),
    comments: async () => [], resolve: async () => [], ...overrides,
  };
  const writes: string[] = []; const sizes: number[] = [];
  const mount = document.createElement("div"); document.body.append(mount);
  const workspace = createMobileWorkspace(mount, {
    bookTitle: "The Ferry", scenes, locale, theme,
    initial: { item_id: "a", body: initialBody, rev: 1, comments: [], note_offset: 0 },
    loadDoc: async id => ({ item_id: id, body: body("A different tide"), rev: 1, comments: [], note_offset: await noteOffset() }),
    flush: async entries => { writes.push(...entries.map(entry => entry.body)); return entries.map(entry => ({ item_id: entry.item_id, rev: entry.base_rev + 1 })); },
    drafting: host, localDay, onLeave: () => {},
    textSize: 22, saveTextSize: size => { sizes.push(size); return true; },
  });
  return { mount, workspace, writes, sizes, m: mobileMessages(locale) };
}
function click(root: ParentNode, text: string) {
  const control = [...root.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === text);
  if (!control) throw new Error(`Missing button: ${text}`);
  control.click();
}
async function ready(mount: HTMLElement) {
  for (let n = 0; n < 30; n++) {
    const dialog = mount.querySelector<HTMLDialogElement>(".mobile-drafting");
    if (dialog && dialog.getAttribute("aria-busy") === "false") return dialog;
    await task();
  }
  throw new Error("Tool did not become ready");
}
async function open(f: ReturnType<typeof fixture>, title: string) {
  f.mount.querySelector<HTMLButtonElement>('[data-action="outline"]')!.click();
  click(f.mount.querySelector(".mobile-outline")!, title);
  return ready(f.mount);
}
async function finish(f: ReturnType<typeof fixture>) {
  f.workspace.back(); await task(); expect(await f.workspace.close()).toBe(true); f.mount.remove();
}

test("a scene inside a front matter page can be moved within it", async () => {
  const page = { id: "page", parent_id: null, type: "matter", title: "Dedication", rev: 1, depth: 0 };
  const other = { ...page, id: "other", title: "Epigraph" };
  const f = fixture({ structure: async () => [page, other, ...scenes.map(scene => ({ ...scene, parent_id: "page", type: "scene", rev: 4 }))] });
  const move = await open(f, f.m.move);
  const [parent, after] = move.querySelectorAll("select");
  expect([parent!.value, [...parent!.options].map(option => option.value), [...after!.options].map(option => option.value)])
    .toEqual(["page", ["", "page", "b"], ["", "b"]]);
  await finish(f);
});

test("a scene under a note keeps its place, and no other scene can go there", async () => {
  const note = { id: "note", parent_id: null, type: "note", title: "Loose", rev: 1, depth: 0 };
  for (const inside of [true, false]) {
    const f = fixture({ structure: async () => [note, ...scenes.map(scene => ({ ...scene, parent_id: inside ? "note" : null, type: "scene", rev: 4 }))] });
    const move = await open(f, f.m.move);
    const [parent, after] = move.querySelectorAll("select");
    expect([parent!.value, after!.value]).toEqual(inside ? ["note", ""] : ["", "note"]);
    expect([...parent!.options].some(option => option.value === "note")).toBe(inside);
    await finish(f);
  }
});

test("mobile rename and move use the selected scene and fresh item revision, then reload the acknowledged outline", async () => {
  const calls: unknown[] = [];
  const f = fixture({
    structure: async () => [...structure, ...["part", "chapter"].map(type => ({ id: `empty-${type}`, type, title: "", parent_id: null, depth: 0, rev: 1 }))],
    rename: async (...args) => { calls.push(args); return [{ ...scenes[0], title: "Renamed" }, scenes[1]]; },
    move: async (...args) => { calls.push(args); return [scenes[1], { ...scenes[0], title: "Renamed", context: [{ id: "later", title: "Later", kind: "chapter" }] }]; },
  });
  const rename = await open(f, f.m.rename);
  rename.querySelector("input")!.value = "Renamed";
  rename.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await task(); await task();
  expect(calls[0]).toEqual(["a", "Renamed", 4]); expect(f.mount.querySelector("h1")!.textContent).toBe("Renamed");
  const move = await open(f, f.m.move);
  const selects = move.querySelectorAll("select");
  expect(selects[0].querySelector('option[value="empty-part"]')!.textContent).toBe(f.m.untitledPart);
  expect(selects[0].querySelector('option[value="empty-chapter"]')!.textContent).toBe(f.m.untitledChapter);
  expect([...selects[0].options].some(option => option.value === "a")).toBe(false);
  selects[0].value = "later"; selects[0].dispatchEvent(new Event("change"));
  expect(selects[1].options.length).toBe(1);
  move.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true })); await task(); await task();
  expect(calls[1]).toEqual(["a", "later", null, 4]);
  expect([...f.mount.querySelectorAll(".mobile-outline nav button")].map(button => button.textContent)).toEqual(["Departure", "Renamed"]);
  expect(f.mount.querySelector("h3")!.textContent).toBe("Later"); expect(f.writes).toHaveLength(0);
  await finish(f);
});

test("moving a scene numbers its notes again", async () => {
  const note = { type: "endnote", attrs: { id: "0199ed16-8c00-7000-8000-000000000001", fmt: "text", body: "A source." } };
  let offset = 0;
  const f = fixture({ move: async () => { offset = 3; return [scenes[1]!, scenes[0]!]; } }, "en", "light",
    JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Tide" }, note] }] }), () => offset);
  const number = (): string | null => f.mount.querySelector(".document-endnote-reader")!.textContent;
  expect(number()).toContain("1");
  const move = await open(f, f.m.move);
  move.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true })); await task(); await task();
  expect(number()).toContain("4");
  expect(f.writes).toHaveLength(0);
  await finish(f);
});

test("an older answer never numbers the notes after a newer one", async () => {
  const note = { type: "endnote", attrs: { id: "0199ed16-8c00-7000-8000-000000000001", fmt: "text", body: "A source." } };
  const asked: ((offset: number) => void)[] = [];
  const f = fixture({ move: async () => scenes }, "en", "light",
    JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Tide" }, note] }] }),
    () => new Promise<number>(resolve => { asked.push(resolve); }));
  for (let n = 0; n < 2; n += 1) {
    const move = await open(f, f.m.move);
    move.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true })); await task(); await task();
  }
  expect(asked.length).toBe(2);
  asked[1]!(0); await task(); asked[0]!(3); await task();
  expect(f.mount.querySelector(".document-endnote-reader")!.textContent).toContain("1");
  await finish(f);
});

test("a move dialog left as it opened keeps a scene in front matter", async () => {
  const calls: unknown[] = [];
  const f = fixture({
    structure: async () => [{ id: "front", parent_id: null, type: "front", title: "Front matter", rev: 1, depth: 0 },
      { id: "page", parent_id: "front", type: "matter", title: "Dedication", rev: 1, depth: 1 },
      { ...scenes[0]!, parent_id: "front", type: "scene", rev: 4 }, ...structure.filter(row => row.id !== "a")],
    move: async (...args) => { calls.push(args); return scenes; },
  });
  const move = await open(f, f.m.move);
  expect([...move.querySelector("select")!.options].some(option => option.value === "page")).toBe(false);
  move.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true })); await task(); await task();
  expect(calls).toEqual([["a", "front", "page", 4]]);
  await finish(f);
});

test("at the top a scene can only go after what the book prints between its front and back matter", async () => {
  const top = (id: string, type: string) => ({ id, parent_id: null, type, title: id, rev: 1, depth: 0 });
  const calls: unknown[] = [];
  const f = fixture({
    structure: async () => [top("first", "chapter"), top("front", "front"), { ...scenes[0]!, depth: 0, parent_id: null, type: "scene", rev: 4 }, top("back", "back")],
    move: async (...args) => { calls.push(args); return scenes; },
  });
  const move = await open(f, f.m.move);
  const after = move.querySelectorAll("select")[1]!;
  expect([...after.options].map(option => option.value)).toEqual(["", "first"]);
  move.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true })); await task(); await task();
  expect(calls).toEqual([["a", null, "first", 4]]);
  await finish(f);
});

test("mobile search selects occurrences without writing and opens book results with the desktop match locator", async () => {
  for (const locale of ["en", "de"] as const) {
    let search: unknown;
    const f = fixture({ find: async (...args) => { search = args; return { results: [{ item_id: "b", title: "Departure", snippet: "A different tide", matches: 1 }], truncated: true, skipped: 1 }; } }, locale);
    let dialog = await open(f, f.m.search); dialog.querySelector("input")!.value = "tide";
    dialog.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(dialog.querySelectorAll("nav button")).toHaveLength(2);
    expect(dialog.querySelector("[role=status]")!.textContent).toBe(f.m.searchMatches.replace("{n}", "2"));
    (dialog.querySelectorAll("nav button")[1] as HTMLButtonElement).click(); await task();
    expect(f.workspace.editor.selection()).toEqual({ from: 15, to: 19 });
    dialog = await open(f, f.m.search); dialog.querySelector("input")!.value = "tide";
    click(dialog, f.m.searchBook); dialog = await ready(f.mount);
    expect(search).toEqual(["tide", "a"]); expect(dialog.textContent).toContain(f.m.searchLimited); expect(dialog.textContent).toContain(f.m.searchSkipped);
    dialog.querySelector<HTMLButtonElement>("nav button")!.click(); await task(); await task();
    expect(f.mount.querySelector("h1")!.textContent).toBe("Departure"); expect(f.workspace.editor.selection()).toEqual({ from: 13, to: 17 }); expect(f.writes).toHaveLength(0);
    await finish(f);
  }
});

test("mobile goals preserve negative daily progress and save canonical custom targets for the local day", async () => {
  const calls: unknown[] = [];
  const f = fixture({ goals: async (...args) => { calls.push(args); return { target: args[1] ?? "750", today: -12, collecting: false, available: true }; } });
  const dialog = await open(f, f.m.goals);
  expect(dialog.textContent).toContain("-12 / 750"); expect(dialog.textContent).toContain(f.m.goalPaused);
  dialog.querySelector("input")!.value = "1250";
  dialog.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true })); await ready(f.mount);
  expect(calls).toEqual([["2026-10-17"], ["2026-10-17", "1250"]]); expect(dialog.textContent).toContain("1,250");
  await finish(f);
});

test("open goals follow the day, keep a number being typed and never undo a save", async () => {
  let day = "2026-10-17"; const calls: unknown[] = []; let target = "500"; let hold: Promise<void> | undefined;
  const f = fixture({ goals: async (...args) => {
    calls.push(args); const before = target;
    if (args[1]) target = args[1]; else await hold;
    return { target: args[1] ?? before, today: day === "2026-10-17" ? 12 : 0, collecting: true, available: true };
  } }, "en", "light", undefined, undefined, () => day);
  const dialog = await open(f, f.m.goals);
  const seen = async () => { document.dispatchEvent(new Event("visibilitychange")); await task(); };
  await seen();
  expect(calls).toHaveLength(1);
  const input = dialog.querySelector("input")!;
  input.value = "900"; day = "2026-10-18"; await seen();
  expect(calls.at(-1)).toEqual(["2026-10-18"]);
  expect(dialog.textContent).toContain("0 / 500"); expect(input.value).toBe("900");
  let release!: () => void; hold = new Promise(resolve => { release = resolve; });
  day = "2026-10-19"; await seen();
  dialog.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true })); await ready(f.mount);
  release(); await task();
  expect(dialog.textContent).toContain("0 / 900"); expect(input.value).toBe("900");
  hold = undefined; await finish(f);
  const count = calls.length; day = "2026-10-20"; await seen();
  expect(calls).toHaveLength(count);
});

test("phone goals drop yesterday's count when the new day cannot be read, and ask again", async () => {
  let day = "2026-10-17"; let fail = false; let asked = 0;
  const f = fixture({ goals: async () => { asked++; if (fail) throw new Error("busy"); return { available: true, collecting: true, target: "500", today: day === "2026-10-17" ? 321 : 0 }; } },
    "en", "light", undefined, undefined, () => day);
  const dialog = await open(f, f.m.goals); const input = dialog.querySelector("input")!;
  const seen = async () => { document.dispatchEvent(new Event("visibilitychange")); await task(); };
  expect(dialog.textContent).toContain("321 / 500");
  input.value = "900"; fail = true; day = "2026-10-18"; await seen();
  expect(dialog.textContent).not.toContain("321"); expect(dialog.textContent).toContain(f.m.goalUnavailable);
  expect(input.value).toBe("900");
  fail = false; await seen();
  expect(asked).toBe(3); expect(dialog.textContent).toContain("0 / 500"); expect(input.value).toBe("900"); await finish(f);
});

test("mobile synopsis shares the desktop field and preserves failed-save drafts without changing prose", async () => {
  for (const locale of ["en", "de"] as const) {
    let fail = true; const saved: unknown[] = [];
    const f = fixture({ saveNotes: async (...args) => { saved.push(args); if (fail) throw new Error("disk full"); } }, locale);
    const before = f.workspace.editor.serialize(); const dialog = await open(f, f.m.synopsis);
    expect(dialog.getAttribute("aria-label")).toBe(locale === "en" ? "Synopsis" : "Inhaltsangabe");
    expect(dialog.textContent).toContain(f.m.synopsisHint);
    expect(dialog.querySelector("label")!.textContent).toContain(f.m.synopsisField);
    const textarea = dialog.querySelector("textarea")!; expect(textarea.value).toBe("Watch the tide"); textarea.value = "A new note";
    click(dialog, f.m.saveAction); await ready(f.mount);
    expect(dialog.querySelector<HTMLElement>("[role=alert]")!.hidden).toBe(false); expect(textarea.value).toBe("A new note");
    fail = false; click(dialog, f.m.saveAction); await ready(f.mount);
    expect(saved).toEqual([["a", "A new note"], ["a", "A new note"]]); expect(dialog.textContent).toContain(f.m.saved);
    expect(f.workspace.editor.serialize()).toBe(before); expect(f.writes).toHaveLength(0); await finish(f);
  }
});

test("leaving the synopsis saves unsaved text and stays open when saving fails", async () => {
  for (const locale of ["en", "de"] as const) {
    let fail = true; const saved: unknown[] = [];
    const f = fixture({ saveNotes: async (...args) => { saved.push(args); if (fail) throw new Error("disk full"); } }, locale);
    const dialog = await open(f, f.m.synopsis); const textarea = dialog.querySelector("textarea")!;
    textarea.value = "Before the storm"; textarea.dispatchEvent(new Event("input"));
    expect(dialog.textContent).toContain(f.m.unsaved);
    f.workspace.back(); await ready(f.mount);
    expect(dialog.isConnected).toBe(true); expect(textarea.value).toBe("Before the storm");
    expect(dialog.querySelector<HTMLElement>("[role=alert]")!.hidden).toBe(false);
    fail = false; window.dispatchEvent(new Event("mobile-background")); await task();
    expect(saved).toHaveLength(2); expect(dialog.textContent).toContain(f.m.saved);
    textarea.value = "After the storm"; click(dialog, f.m.close); await task(); await task();
    expect(dialog.isConnected).toBe(false); expect(saved.at(-1)).toEqual(["a", "After the storm"]);
    await finish(f);
  }
});

test("undoing a synopsis change while a background save runs stores what the field shows", async () => {
  const saved: string[] = []; let release = () => {};
  const f = fixture({ saveNotes: async (_id, text) => {
    if (saved.length === 0) await new Promise<void>(resolve => { release = resolve; saved.push(text); });
    else saved.push(text);
  } });
  const dialog = await open(f, f.m.synopsis); const textarea = dialog.querySelector("textarea")!;
  textarea.value = "changed"; window.dispatchEvent(new Event("mobile-background")); await task();
  expect(saved).toEqual(["changed"]);
  textarea.value = "Watch the tide"; f.workspace.back(); await task();
  expect(dialog.isConnected).toBe(true);
  release(); await task(); await task();
  expect(saved).toEqual(["changed", "Watch the tide"]); expect(dialog.isConnected).toBe(false);
  await finish(f);
});

test("one match is counted in the singular", async () => {
  const f = fixture(); const dialog = await open(f, f.m.search);
  dialog.querySelector("input")!.value = "dawn";
  dialog.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(dialog.querySelector("[role=status]")!.textContent).toBe("1 match");
  await finish(f);
});

test("mobile reference lookup searches aliases and fields and exposes no editing controls", async () => {
  for (const locale of ["en", "de"] as const) {
    const f = fixture({}, locale); const before = f.workspace.editor.serialize(); const dialog = await open(f, f.m.reference);
    expect(dialog.querySelectorAll("details")).toHaveLength(2);
    expect(dialog.textContent).toContain(f.m.referenceSkippedOne);
    const input = dialog.querySelector("input")!; input.value = "Skipper"; input.dispatchEvent(new Event("input"));
    expect(dialog.querySelectorAll("details")).toHaveLength(1); expect(dialog.querySelector("summary")!.textContent).toBe("Ada");
    input.value = "Ferry"; input.dispatchEvent(new Event("input")); expect(dialog.textContent).toContain("Ship: Ferry");
    input.value = "missing"; input.dispatchEvent(new Event("input")); expect(dialog.textContent).toContain(f.m.noReferences);
    expect(dialog.querySelectorAll("textarea,form")).toHaveLength(0); expect(dialog.querySelectorAll("button")).toHaveLength(1);
    expect(f.workspace.editor.serialize()).toBe(before); await finish(f);
  }
});

test("mobile comments retain quotes and orphan status and refresh resolved editor anchors after acknowledgment", async () => {
  const comment: MobileComment = { id: 7, body: "Check the tide", quote: "Tide", anchor_from: 1, anchor_to: 5, orphaned: false, resolved: false };
  const calls: unknown[] = [];
  const f = fixture({ comments: async () => [comment, { ...comment, id: 8, orphaned: true, quote: "Lost" }], resolve: async (...args) => { calls.push(args); return [{ ...comment, resolved: true }]; } });
  const before = f.workspace.editor.serialize(); const dialog = await open(f, f.m.comments);
  expect(dialog.textContent).toContain("Lost"); expect(dialog.textContent).toContain(f.m.orphaned);
  (dialog.querySelectorAll("article button")[1] as HTMLButtonElement).click(); await ready(f.mount);
  expect(calls).toEqual([["a", 7]]); expect(dialog.textContent).toContain(f.m.resolved);
  expect(document.activeElement?.tagName).toBe("ARTICLE"); expect(dialog.contains(document.activeElement)).toBe(true);
  expect(f.workspace.editor.commentAnchors()[0].resolved).toBe(true); expect(f.workspace.editor.serialize()).toBe(before); expect(f.writes).toHaveLength(0);
  await finish(f);
});

test("mobile tools localize in both themes and text size uses the acknowledged device preference without changing prose", async () => {
  for (const locale of ["en", "de"] as const) for (const theme of ["light", "dark"] as const) {
    const f = fixture({}, locale, theme); const before = f.workspace.editor.serialize();
    const synopsis = await open(f, f.m.synopsis);
    expect(synopsis.getAttribute("aria-label")).toBe(locale === "en" ? "Synopsis" : "Inhaltsangabe");
    expect(synopsis.textContent).toContain(f.m.synopsisHint); f.workspace.back();
    const dialog = await open(f, f.m.textSize);
    expect(dialog.getAttribute("aria-label")).toBe(f.m.textSize); expect(f.mount.querySelector<HTMLElement>("section")!.dataset.theme).toBe(theme);
    expect(f.mount.querySelector<HTMLElement>("section")!.style.getPropertyValue("--prose-size")).toBe("22px");
    const input = dialog.querySelector("input")!; input.value = "26"; input.dispatchEvent(new Event("input"));
    expect(f.sizes).toEqual([26]); expect(f.mount.querySelector<HTMLElement>("section")!.style.getPropertyValue("--prose-size")).toBe("26px");
    expect(f.workspace.editor.serialize()).toBe(before); expect(f.writes).toHaveLength(0); await finish(f);
  }
});

test("mobile tool reads wait for saved prose and pending operations block Back and book departure", async () => {
  let answer!: () => void; let reads = 0;
  const f = fixture({ notes: () => { reads++; return new Promise(resolve => { answer = () => resolve({ body: "Saved note" }); }); } });
  f.workspace.editor.typeChar("new writing");
  f.mount.querySelector<HTMLButtonElement>('[data-action="outline"]')!.click(); click(f.mount.querySelector(".mobile-outline")!, f.m.synopsis);
  await task(); expect(f.writes).toHaveLength(1); expect(reads).toBe(1);
  const before = f.workspace.editor.serialize(); f.workspace.editor.typeChar("blocked"); expect(f.workspace.editor.serialize()).toBe(before);
  f.workspace.back(); expect(f.mount.querySelector<HTMLDialogElement>(".mobile-drafting")!.open).toBe(true); expect(await f.workspace.close()).toBe(false);
  answer(); const dialog = await ready(f.mount); expect(dialog.querySelector("textarea")!.value).toBe("Saved note"); await finish(f);
});

test("mobile scene snippets show context at each occurrence and label only attributes", async () => {
  const prefix = "opening ".repeat(12), middle = " middle ".repeat(15), suffix = " ending ".repeat(12);
  const text = `${prefix}tide${middle}tide${suffix}`;
  const paragraph = { type: "paragraph", content: [{ type: "text", text }] };
  const initialBody = JSON.stringify({ type: "doc", content: [paragraph, {
    type: "paragraph", content: [{ type: "endnote", attrs: { id: "0199ed16-8c00-7000-8000-000000000001", fmt: "text", body: text } }],
  }, { type: "figure", attrs: {
    id: "0199ed16-8c00-7000-8000-000000000002", asset_id: "0199ed16-8c00-7000-8000-000000000003", width: "full", caption: text, alt: text,
  } }] });
  const f = fixture({}, "en", "light", initialBody);
  try {
    const dialog = await open(f, f.m.search); dialog.querySelector("input")!.value = "tide";
    dialog.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    const snippets = [...dialog.querySelectorAll("nav button")].map(button => button.textContent);
    const first = `…${text.slice(prefix.length - 35, prefix.length + 4 + 35)}…`;
    const secondAt = prefix.length + 4 + middle.length;
    const second = `…${text.slice(secondAt - 35, secondAt + 4 + 35)}…`;
    expect(first).not.toBe(second);
    expect(snippets).toEqual([first, second, ...["Endnotes", "Caption", "Alternative text"].flatMap(label => [`${label}: ${first}`, `${label}: ${second}`])]);
  } finally { await finish(f); }
});

test("mobile scene snippets keep the characters at their edges whole", async () => {
  const text = `go \u{1f600}${"a".repeat(34)}red${"b".repeat(34)}\u{1f680} on`;
  const f = fixture({}, "en", "light", JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] }));
  try {
    const dialog = await open(f, f.m.search); dialog.querySelector("input")!.value = "\u0085red";
    dialog.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(dialog.querySelector("nav button")!.textContent).toBe(`…${text.slice(3, -3)}…`);
  } finally { await finish(f); }
});

test("mobile book snippets omit the prose label while retaining attribute labels", async () => {
  const f = fixture({ find: async () => ({ results: [{
    item_id: "b", title: "Departure", snippet: "A different tide", matches: 2,
    locators: [{ instance_id: null, field: "prose", from: 13, to: 17 },
      { instance_id: "note", field: "note", from: 0, to: 4 },
      { instance_id: "second", field: "note", from: 0, to: 4, snippet: "tide tables" }],
  }], truncated: false, skipped: 0 }) });
  try {
    const dialog = await open(f, f.m.search); dialog.querySelector("input")!.value = "tide";
    click(dialog, f.m.searchBook); await ready(f.mount);
    expect([...dialog.querySelectorAll("nav small")].map(snippet => snippet.textContent)).toEqual(["A different tide", "Endnotes: tide", "Endnotes: tide tables"]);
  } finally { await finish(f); }
});

test("a failed book search leaves no results from the one before", async () => {
  let calls = 0;
  const f = fixture({ find: async () => {
    if (calls++) throw new Error("store gone");
    return { results: [{ item_id: "b", title: "Departure", snippet: "A different tide", matches: 1 }], truncated: false, skipped: 0 };
  } });
  try {
    const dialog = await open(f, f.m.search); dialog.querySelector("input")!.value = "tide";
    click(dialog, f.m.searchBook); await ready(f.mount);
    expect(dialog.querySelectorAll("nav button")).toHaveLength(1);
    dialog.querySelector("input")!.value = "harbour";
    click(dialog, f.m.searchBook); await ready(f.mount);
    expect(dialog.querySelectorAll("nav button")).toHaveLength(0);
  } finally { await finish(f); }
});

test("mobile snippets center matches spanning joined paragraphs", async () => {
  const prefix = "opening ".repeat(12), suffix = " ending ".repeat(12);
  const initialBody = JSON.stringify({ type: "doc", content: [
    { type: "paragraph", content: [{ type: "text", text: `${prefix}cross` }] },
    { type: "paragraph", content: [{ type: "text", text: `boundary${suffix}` }] },
  ] });
  const f = fixture({}, "en", "light", initialBody);
  try {
    const dialog = await open(f, f.m.search); dialog.querySelector("input")!.value = "cross boundary";
    dialog.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
    expect([...dialog.querySelectorAll("nav button")].map(button => button.textContent)).toEqual([
      `…${prefix.slice(-35)}cross boundary${suffix.slice(0, 35)}…`,
    ]);
  } finally { await finish(f); }
});
