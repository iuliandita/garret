import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { describe, expect, test } from "bun:test";
if (typeof globalThis.document === "undefined") GlobalRegistrator.register();
import { createCraftPanel } from "../src/craft-panel";
import { t } from "../src/i18n";
import type { ProjectItem } from "../src/store/source";

const scene: ProjectItem = { id: "s1", parent_id: null, type: "scene", title: "Scene", position: "a", rev: 1, state: null, depth: 0 };
const body = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "one one blue dark sea blue dark sea." }] }] });
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));
const waitFor = async (ready: () => boolean): Promise<void> => {
  const deadline = Date.now() + 1500;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("craft panel did not reach the expected state");
    await settle();
  }
};

describe("knowledge and craft panel", () => {
  test.each([[1, true], [2, true], [3, false]])("a limit of %i says whether findings were left out: %s", async (limit, cut) => {
    const container = document.createElement("span"); document.body.append(container);
    const plain = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Quiet harbour." }] }] });
    const resource = (id: string) => ({ id, title: id, original_name: id, media_type: "text/plain", bytes: 1, available: false, removed_at: null });
    const panel = createCraftPanel({ container, generation: 1, items: () => [scene], selectedId: () => scene.id, openItemId: () => scene.id,
      drain: async () => undefined, failed: () => false, anchor: () => null, openPassage: async () => false,
      openFinding: async () => true, onNotice: () => undefined, onDismiss: () => undefined,
      invoke: async (cmd) => cmd === "doc_load" ? { body: plain, rev: 1 } : cmd === "appearances_list" ? {}
        : cmd === "research_list" ? [resource("a"), resource("b"), resource("c")] : [],
    });
    try {
      await panel.open("reports");
      const field = [...container.querySelectorAll<HTMLInputElement>("#craft-reports input[type=number]")].at(-1)!;
      field.value = String(limit);
      [...container.querySelectorAll<HTMLButtonElement>("#craft-reports button")]
        .find((button) => button.textContent?.includes("Run"))!.click();
      await waitFor(() => container.querySelector("#craft-status")?.textContent?.includes("Report ready") === true);
      const text = container.querySelector("#craft-reports")!.textContent!;
      expect(text.includes("Stopped at the findings limit.")).toBe(cut);
      expect(text).toContain(`${limit} finding`);
    } finally { panel.destroy(); container.remove(); }
  });

  test("an entry named only in a trashed scene has no appearance", async () => {
    const container = document.createElement("span"); document.body.append(container);
    const trash: ProjectItem = { ...scene, id: "trash", type: "trash", title: "Trash", position: "z" };
    const gone: ProjectItem = { ...scene, id: "gone", parent_id: "trash", depth: 1 };
    const entry = (id: string) => ({ id, name: id, aliases: [] });
    const panel = createCraftPanel({ container, generation: 1, items: () => [scene, trash, gone], selectedId: () => scene.id, openItemId: () => scene.id,
      drain: async () => undefined, failed: () => false, anchor: () => null, openPassage: async () => false,
      openFinding: async () => true, onNotice: () => undefined, onDismiss: () => undefined,
      invoke: async (cmd) => cmd === "doc_load" ? { body, rev: 1 } : cmd === "appearances_list" ? { s1: ["Ada"], gone: ["Ada", "Bruno"] }
        : cmd === "cast_list" ? [entry("Ada"), entry("Bruno")] : [],
    });
    try {
      await panel.open("reports");
      [...container.querySelectorAll<HTMLButtonElement>("#craft-reports button")].find((button) => button.textContent?.includes("Run"))!.click();
      await waitFor(() => container.querySelector("#craft-status")?.textContent?.includes("Report ready") === true);
      const text = container.querySelector("#craft-reports")!.textContent!;
      expect(text).toContain("Bruno");
      expect(text).not.toContain("Ada");
    } finally { panel.destroy(); container.remove(); }
  });

  test("reads saved prose after draining and rejects a stale finding before navigation", async () => {
    const container = document.createElement("span"); document.body.append(container);
    const calls: string[] = [];
    let nav = 0;
    const panel = createCraftPanel({ container, generation: 1, items: () => [scene], selectedId: () => scene.id, openItemId: () => scene.id,
      drain: async () => { calls.push("drain"); panel.sourceChanged(scene.id); }, failed: () => false, anchor: () => null,
      openPassage: async () => false,
      openFinding: async () => { nav++; return true; }, onNotice: () => undefined, onDismiss: () => undefined,
      invoke: async (cmd) => {
        calls.push(cmd);
        if (cmd === "doc_load") return { body, rev: 3 };
        if (cmd === "appearances_list") return {};
        return [];
      },
    });
    try {
      await panel.open("reports");
      const run = [...container.querySelectorAll<HTMLButtonElement>("#craft-reports button")]
        .find((button) => button.textContent?.includes("Run"));
      expect(run).toBeDefined(); run!.click();
      await waitFor(() => container.querySelector(".craft-finding") !== null);
      expect(calls.indexOf("drain")).toBeLessThan(calls.indexOf("doc_load"));
      const finding = container.querySelector<HTMLButtonElement>(".craft-finding");
      expect(finding?.textContent).toContain("one one");
      expect(container.querySelector("#craft-status")?.textContent).toContain("Report ready");
      panel.sourceChanged(scene.id);
      finding?.click(); await settle();
      expect(nav).toBe(0);
      expect(container.querySelector("#craft-status")?.textContent).toContain("The text changed; run the report again");
    } finally { panel.destroy(); container.remove(); }
  });

  test("canceling a deferred document read leaves no result and permits a fresh run", async () => {
    const container = document.createElement("span"); document.body.append(container);
    let finish: (value: { body: string; rev: number }) => void = () => undefined;
    let reads = 0;
    const panel = createCraftPanel({ container, generation: 1, items: () => [scene], selectedId: () => scene.id, openItemId: () => scene.id,
      drain: async () => undefined, failed: () => false, anchor: () => null,
      openPassage: async () => false,
      openFinding: async () => true, onNotice: () => undefined, onDismiss: () => undefined,
      invoke: async (cmd) => {
        if (cmd === "doc_load") {
          reads++;
          if (reads === 1) return await new Promise<{ body: string; rev: number }>((resolve) => { finish = resolve; });
          return { body, rev: 4 };
        }
        if (cmd === "appearances_list") return {};
        return [];
      },
    });
    try {
      await panel.open("reports");
      const buttons = [...container.querySelectorAll<HTMLButtonElement>("#craft-reports button")];
      const run = buttons.find((button) => button.textContent?.includes("Run"))!;
      const cancel = buttons.find((button) => button.textContent?.includes("Cancel"))!;
      run.click(); await waitFor(() => reads === 1);
      cancel.click();
      expect(run.disabled).toBe(false);
      expect(reads).toBe(1);
      finish({ body, rev: 3 }); await settle();
      expect(container.querySelector(".craft-finding")).toBeNull();
      run.click(); await waitFor(() => container.querySelector(".craft-finding") !== null);
      expect(reads).toBe(2);
      expect(container.querySelector(".craft-finding")).not.toBeNull();
    } finally { panel.destroy(); container.remove(); }
  });

  test("freezes a passage draft through save drain and refuses a closed panel's delayed write", async () => {
    const container = document.createElement("span"); document.body.append(container);
    let finishDrain: () => void = () => undefined;
    let drains = 0;
    const writes: Record<string, unknown>[] = [];
    const notices: string[] = [];
    let gone = false, released = 0;
    const panel = createCraftPanel({ container, generation: 7, items: () => [scene], selectedId: () => scene.id, openItemId: () => scene.id,
      drain: async () => { drains++; await new Promise<void>((resolve) => { finishDrain = resolve; }); },
      failed: () => false, anchor: () => {
        // Words typed before the passage while the save was under way.
        return { saved: () => gone ? null : { item_id: scene.id, doc_rev: 3, from: 1 + drains, to: 4 + drains, quote: "one" }, release: () => { released++; } };
      },
      openPassage: async () => false, openFinding: async () => false,
      onNotice: (message) => { notices.push(message); }, onDismiss: () => undefined,
      invoke: async (cmd, args) => {
        if (cmd === "knowledge_link_create") writes.push(args ?? {});
        return [];
      },
    });
    try {
      await panel.open("knowledge");
      const label = container.querySelector<HTMLInputElement>("#craft-link-label")!;
      const target = container.querySelectorAll<HTMLSelectElement>("#craft-knowledge select")[1]!;
      const anchor = container.querySelector<HTMLInputElement>("#craft-knowledge input[type=checkbox]")!;
      target.value = "item:s1"; anchor.checked = true; label.value = "from first draft";
      container.querySelector<HTMLButtonElement>("#craft-add-link")!.click();
      await waitFor(() => drains === 1);
      label.value = "later edit"; finishDrain();
      await waitFor(() => writes.length === 1);
      expect(writes[0]?.generation).toBe(7);
      expect((writes[0]?.draft as { label: string }).label).toBe("from first draft");
      expect((writes[0]?.draft as { anchor: unknown }).anchor).toEqual({ item_id: "s1", doc_rev: 3, from: 2, to: 5, quote: "one" });
      await waitFor(() => !container.querySelector<HTMLButtonElement>("#craft-add-link")!.disabled);
      container.querySelector<HTMLButtonElement>("#craft-add-link")!.click();
      await waitFor(() => drains === 2);
      panel.close(); finishDrain(); await settle();
      expect(writes.length).toBe(1);
      await panel.open("knowledge");
      gone = true;
      container.querySelector<HTMLButtonElement>("#craft-add-link")!.click();
      await waitFor(() => drains === 3);
      finishDrain(); await settle();
      expect(writes.length).toBe(1);
      expect([...notices, container.textContent].join(" ")).toContain("The passage changed");
      expect(released).toBe(3);
    } finally { panel.destroy(); container.remove(); }
  });

  test("serializes watchlist writes and hides late import errors after reopening", async () => {
    const container = document.createElement("span"); document.body.append(container);
    let finishWatch: () => void = () => undefined;
    let rejectImport: (reason: Error) => void = () => undefined;
    const notices: string[] = [];
    let watchWrites = 0;
    const panel = createCraftPanel({ container, generation: 9, items: () => [scene], selectedId: () => scene.id, openItemId: () => scene.id,
      drain: async () => undefined, failed: () => false, anchor: () => null,
      openPassage: async () => false, openFinding: async () => false,
      onNotice: (message) => notices.push(message), onDismiss: () => undefined,
      invoke: async (cmd, args) => {
        if (cmd === "craft_watchlist_set") {
          watchWrites++; expect(args?.generation).toBe(9);
          await new Promise<void>((resolve) => { finishWatch = resolve; });
        }
        if (cmd === "research_import_pick") return await new Promise((_, reject) => { rejectImport = reject; });
        return [];
      },
    });
    try {
      await panel.open("reports");
      container.querySelector<HTMLInputElement>("#craft-watch-text")!.value = "harbor";
      const add = [...container.querySelectorAll<HTMLButtonElement>("#craft-reports button")][0]!;
      add.click(); add.click();
      expect(watchWrites).toBe(1);
      finishWatch(); await waitFor(() => !add.disabled);
      expect(container.querySelector("#craft-watchlist")?.textContent).toContain("harbor");
      await panel.open("knowledge");
      container.querySelector<HTMLButtonElement>("#craft-import-file")!.click();
      panel.close(); await panel.open("knowledge");
      rejectImport(new Error("old project's file chooser failed")); await settle();
      expect(notices).toEqual([]);
      expect(container.querySelector("#craft-status")?.textContent).not.toContain("old project's");
    } finally { panel.destroy(); container.remove(); }
  });
});


test("relationships reread on switch, disclose changed anchors and discard closed or destroyed reads", async () => {
  const container = document.createElement("span"); document.body.append(container);
  let caption = "Original"; let reads = 0;
  let pending: ((value: unknown) => void) | null = null;
  let delay = false;
  const rows = () => [{ id: "l1", source: { kind: "item", id: scene.id }, target: { kind: "cast", id: "c1" },
    source_caption: scene.title, target_caption: caption, source_available: true, target_available: true,
    label: "knows", note: "", citation: "", anchor: { item_id: scene.id, quote: "before", doc_rev: 1, from: 1, to: 2 }, anchor_stale: false }];
  const panel = createCraftPanel({ container, generation: 1, items: () => [scene], selectedId: () => scene.id, openItemId: () => scene.id,
    drain: async () => undefined, failed: () => false, anchor: () => null,
    openPassage: async () => false, openFinding: async () => false, onNotice: () => undefined, onDismiss: () => undefined,
    invoke: async (cmd) => {
      if (cmd === "knowledge_links") { reads++; if (delay) return await new Promise((resolve) => { pending = resolve; }); return rows(); }
      return [];
    },
  });
  try {
    await panel.open("relationships");
    expect(container.querySelector<HTMLElement>("#craft-relationships")!.hidden).toBe(false);
    expect(container.querySelector("#relationship-list")?.textContent).toContain("Original");
    panel.sourceChanged(scene.id);
    expect(container.querySelector("#relationship-list")?.textContent).toContain("passage changed");
    caption = "Updated";
    const tab = [...container.querySelectorAll<HTMLButtonElement>("#craft-views > button")].find((b) => b.textContent === "Relationships")!;
    tab.click(); await waitFor(() => container.querySelector("#relationship-list")?.textContent?.includes("Updated") === true);
    expect(reads).toBe(2);
    delay = true;
    const opening = panel.open("relationships"); await waitFor(() => pending !== null);
    panel.close(); caption = "Late"; pending!(rows()); await opening;
    expect(container.querySelector("#relationship-list")?.textContent).not.toContain("Late");
    pending = null;
    const destroyed = panel.open("relationships"); await waitFor(() => pending !== null);
    panel.destroy(); pending!(rows()); await destroyed;
    expect(container.querySelector("#craft-panel") !== null).toBe(false);
  } finally { panel.destroy(); container.remove(); }
});

const prose = (text: string): string => JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
function reports(extra: { openPassage?: (link: { anchor_stale: boolean }) => Promise<boolean>; items?: ProjectItem[]; open?: () => string | null; selected?: string; invoke?: (cmd: string, args?: Record<string, unknown>) => unknown } = {}) {
  const container = document.createElement("span"); document.body.append(container);
  const loaded: string[] = []; const exported: unknown[] = [];
  const panel = createCraftPanel({ container, generation: 1, items: () => extra.items ?? [scene], selectedId: () => extra.selected ?? scene.id,
    openItemId: extra.open ?? (() => scene.id), drain: async () => undefined, failed: () => false, anchor: () => null,
    openPassage: extra.openPassage ?? (async () => false), openFinding: async () => true, onNotice: () => undefined, onDismiss: () => undefined,
    invoke: async (cmd, args) => {
      const answer = await extra.invoke?.(cmd, args);
      if (answer !== undefined) return answer;
      if (cmd === "doc_load") { loaded.push(String(args?.itemId)); return { body: prose("alpha"), rev: 1 }; }
      if (cmd === "craft_report_export_as") exported.push(args);
      return cmd === "appearances_list" ? {} : [];
    } });
  const press = (label: string): void => {
    [...container.querySelectorAll<HTMLButtonElement>("#craft-reports button")].find((button) => button.textContent === label)!.click();
  };
  const status = (): string => container.querySelector("#craft-status")!.textContent!;
  return { container, panel, loaded, exported, press, status, end: () => { panel.destroy(); container.remove(); } };
}

test("a report with no findings says when the text has changed", async () => {
  const r = reports();
  try {
    await r.panel.open("reports"); r.press("Run on saved text"); await waitFor(() => r.status().includes("Report ready"));
    r.panel.sourceChanged("elsewhere"); expect(r.container.querySelector("#craft-report-outdated")).toBeNull();
    r.panel.sourceChanged(scene.id);
    expect([r.status(), r.container.querySelector("#craft-report-outdated")?.textContent]).toEqual(Array(2).fill("The text or the book changed since this report. Run it again."));
    r.press("Run on saved text"); await waitFor(() => r.status().includes("Report ready"));
    expect(r.container.querySelector("#craft-report-outdated")).toBeNull();
  } finally { r.end(); }
});

test("no report is made without the watchlist as it now is", async () => {
  let fail = false; const r = reports({ invoke: (cmd) => { if (cmd === "craft_watchlist_get" && fail) throw new Error("newer"); return undefined; } });
  try {
    await r.panel.open("reports"); r.panel.close(); fail = true; await r.panel.open("reports");
    r.press("Run on saved text"); await waitFor(() => r.status().includes("watchlist could not be read"));
    expect([r.loaded, r.container.querySelector(".craft-metrics")]).toEqual([[], null]);
    fail = false; r.press("Run on saved text"); await waitFor(() => r.status().includes("Report ready"));
  } finally { r.end(); }
});

test("current is the open scene and its chapter, as they were when the report was asked for", async () => {
  const at = (id: string, type: string, parent_id: string | null): ProjectItem => ({ ...scene, id, type, parent_id });
  let open = "a"; const r = reports({ selected: "c", open: () => open,
    items: [at("one", "chapter", null), at("a", "scene", "one"), at("b", "scene", "one"), at("two", "chapter", null), at("c", "scene", "two")] });
  try {
    await r.panel.open("reports"); const scope = r.container.querySelector<HTMLSelectElement>("#craft-reports select")!;
    for (const [value, read] of [["document", ["a"]], ["chapter", ["a", "b"]]] as const) {
      scope.value = value; r.loaded.length = 0; open = "a"; r.press("Run on saved text"); open = "c";
      await waitFor(() => r.loaded.length >= read.length && r.status().includes("Report ready")); expect(r.loaded).toEqual([...read]);
    }
  } finally { r.end(); }
});

test("an original that was removed and then lost is not called kept", async () => {
  const resource = (id: string, available: boolean) => ({ id, title: id, original_name: id, media_type: "text/plain", bytes: 1, available, removed_at: 1, source_note: "", citation: "" });
  const r = reports({ invoke: (cmd) => cmd === "research_list" ? [resource("lost", false), resource("kept", true)] : undefined });
  try {
    await r.panel.open("knowledge");
    const rows = [...r.container.querySelectorAll("#craft-knowledge p")].map((row) => row.textContent!);
    expect(rows.find((row) => row.includes("lost"))).toContain("missing or has changed");
    expect(rows.find((row) => row.includes("lost"))).not.toContain("still kept in backups");
    expect(rows.find((row) => row.startsWith("kept"))).toContain("still kept in backups");
  } finally { r.end(); }
});

test("a watchlist saved while the panel was closed makes the report outdated", async () => {
  let release = (): void => undefined; let terms: unknown = [];
  const r = reports({ invoke: (cmd, args) => {
    if (cmd === "craft_watchlist_get") return terms;
    if (cmd !== "craft_watchlist_set") return undefined;
    terms = args!.terms; return new Promise((resolve) => { release = () => resolve(null); });
  } });
  try {
    await r.panel.open("reports"); r.press("Run on saved text"); await waitFor(() => r.status().includes("Report ready"));
    const text = r.container.querySelector<HTMLInputElement>("#craft-watch-text")!; text.value = "alpha"; r.press("Add to watchlist");
    r.panel.close(); release(); await new Promise((resolve) => setTimeout(resolve, 0));
    await r.panel.open("reports"); r.press("Export as JSON…");
    expect([r.exported, r.status()]).toEqual([[], "The text or the book changed since this report. Run it again."]);
  } finally { r.end(); }
});

test("a report that covered no document is outdated by a change all the same", async () => {
  const r = reports({ invoke: (cmd) => cmd === "doc_load" ? { body: prose("alpha beta"), rev: 1 } : cmd === "research_list" ? [{ id: "x", title: "x", original_name: "x", media_type: "text/plain", bytes: 1, available: false, removed_at: null, source_note: "", citation: "" }] : undefined });
  try {
    await r.panel.open("reports"); r.container.querySelectorAll<HTMLInputElement>("#craft-reports input[type=number]")[1]!.value = "1";
    r.press("Run on saved text"); await waitFor(() => r.status().includes("Report ready"));
    r.panel.invalidateAll(); r.press("Export as JSON…"); await new Promise((resolve) => setTimeout(resolve, 0));
    expect(r.exported).toEqual([]); expect(r.container.querySelector("#craft-report-outdated")).not.toBeNull();
  } finally { r.end(); }
});

test("a link removed while the panel closes makes the report outdated", async () => {
  let release = (): void => undefined; let links: unknown = [{ id: "l", source: { kind: "item", id: "scene-1" }, target: { kind: "item", id: "scene-1" }, label: "", note: "", citation: "", anchor: null }];
  const r = reports({ invoke: (cmd) => {
    if (cmd === "knowledge_links") return links;
    if (cmd !== "knowledge_link_remove") return undefined;
    return new Promise((resolve) => { release = () => { links = []; resolve(null); }; });
  } });
  try {
    await r.panel.open("reports"); r.press("Run on saved text"); await waitFor(() => r.status().includes("Report ready"));
    [...r.container.querySelectorAll<HTMLButtonElement>("#craft-knowledge button")].find((button) => button.textContent === "Remove")!.click();
    r.panel.close(); await r.panel.open("reports"); release(); await settle();
    r.press("Export as JSON…"); await settle();
    expect(r.exported).toEqual([]); expect(r.container.querySelector("#craft-report-outdated")).not.toBeNull();
    expect([...r.container.querySelectorAll("#craft-knowledge button")].map((button) => button.textContent)).not.toContain("Remove");
  } finally { r.end(); }
});

test("a scene that did not fit into a report still makes it outdated", async () => {
  const r = reports({ invoke: (cmd) => cmd === "doc_load" ? { body: prose("alpha beta"), rev: 1 } : undefined });
  try {
    await r.panel.open("reports"); r.container.querySelectorAll<HTMLInputElement>("#craft-reports input[type=number]")[1]!.value = "1";
    r.press("Run on saved text"); await waitFor(() => r.status().includes("Report ready"));
    r.panel.sourceChanged("elsewhere"); expect(r.status()).toContain("Report ready");
    r.panel.sourceChanged(scene.id); r.press("Export as JSON…"); await settle();
    expect(r.exported).toEqual([]);
  } finally { r.end(); }
});

test("a scene past the document or findings limit does not hold the report back", async () => {
  const items = [scene, { ...scene, id: "later", title: "Later" }];
  for (const limit of [0, 2]) {
    const r = reports({ items, invoke: (cmd) => cmd === "doc_load" ? { body: prose("one one two two"), rev: 1 } : undefined });
    try {
      await r.panel.open("reports"); r.container.querySelector<HTMLSelectElement>("#craft-reports select")!.value = "book";
      r.container.querySelectorAll<HTMLInputElement>("#craft-reports input[type=number]")[limit]!.value = "1";
      r.press("Run on saved text"); await waitFor(() => r.status().includes("Report ready"));
      r.panel.sourceChanged("later"); r.press("Export as JSON…"); await settle();
      expect([limit, r.exported.length]).toEqual([limit, 1]);
    } finally { r.end(); }
  }
});

test("the scene that met the findings limit still makes the report outdated", async () => {
  const r = reports({ invoke: (cmd) => cmd === "doc_load" ? { body: prose("one one two two"), rev: 1 } : undefined });
  try {
    await r.panel.open("reports"); r.container.querySelectorAll<HTMLInputElement>("#craft-reports input[type=number]")[2]!.value = "1";
    r.press("Run on saved text"); await waitFor(() => r.status().includes("Report ready"));
    expect(r.container.textContent).toContain("Stopped at the findings limit.");
    r.panel.sourceChanged(scene.id); r.press("Export as JSON…"); await settle();
    expect(r.exported).toEqual([]);
  } finally { r.end(); }
});

test("no more scenes are read than the document limit, and unreadable ones are counted and named", async () => {
  const items = ["a", "b", "c"].map((id) => ({ ...scene, id, title: id }));
  const loaded: string[] = [];
  const r = reports({ items, invoke: (cmd, args) => {
    if (cmd !== "doc_load") return undefined;
    loaded.push(String(args?.itemId));
    return { body: args?.itemId === "c" ? prose("alpha") : "{}", rev: 1 };
  } });
  try {
    await r.panel.open("reports"); r.container.querySelector<HTMLSelectElement>("#craft-reports select")!.value = "book";
    r.container.querySelectorAll<HTMLInputElement>("#craft-reports input[type=number]")[0]!.value = "2";
    r.press("Run on saved text"); await waitFor(() => r.status().includes("Report ready"));
    expect(loaded).toEqual(["a", "b"]);
    expect(r.container.textContent).toContain("Stopped at the document limit. 2 documents could not be read.");
  } finally { r.end(); }
});

test("link choices that share a title say which one they are", async () => {
  const container = document.createElement("span"); document.body.append(container);
  const row = (id: string, parent_id: string | null, title: string, type = "scene"): ProjectItem => ({ ...scene, id, parent_id, title, type });
  const items = [row("c1", null, "Arrival", "chapter"), row("s1", "c1", "Scene 1"), row("c2", null, "Return", "chapter"), row("s2", "c2", "Scene 1"),
    row("loose-aaaa", "c2", "Twin"), row("loose-bbbb", "c2", "Twin"), row("mara", null, "Mara")];
  const panel = createCraftPanel({ container, generation: 1, items: () => items, selectedId: () => "s1", openItemId: () => "s1",
    drain: async () => undefined, failed: () => false, anchor: () => null, openPassage: async () => false, openFinding: async () => false,
    onNotice: () => undefined, onDismiss: () => undefined,
    invoke: async (cmd) => cmd === "cast_list" ? [{ id: "m", name: "Mara", aliases: [] }]
      : cmd === "knowledge_links" ? [{ id: "l1", source: { kind: "item", id: "s1" }, target: { kind: "item", id: "s2" }, source_caption: "Scene 1", target_caption: "Scene 1",
        source_available: true, target_available: true, label: "", note: "", citation: "", anchor: null, anchor_stale: false }] : [] });
  try {
    await panel.open("knowledge");
    const select = [...container.querySelectorAll<HTMLSelectElement>("#craft-knowledge select")].find((field) => field.querySelector('option[value="item:s2"]'))!;
    expect([...select.options].map((option) => option.textContent)).toEqual(["Arrival", "Scene 1 (in Arrival)", "Return", "Scene 1 (in Return)",
      "Twin (in Return) (Document) [aaaa]", "Twin (in Return) (Document) [bbbb]", "Mara (Document)", "Mara (Cast entry)"]);
    expect(select.value).toBe("item:s1");
    expect(container.querySelector("#craft-knowledge")!.textContent).toContain("Scene 1 (in Return)");
  } finally { panel.destroy(); container.remove(); }
});

test("a Knowledge row says its passage changed without disturbing the form beside it", async () => {
  const link = { id: "l1", source: { kind: "item", id: scene.id }, target: { kind: "cast", id: "c1" }, source_caption: scene.title,
    target_caption: "Sam", source_available: true, target_available: true, label: "knows", note: "a note", citation: "",
    anchor: { item_id: scene.id, quote: "before", doc_rev: 1, from: 1, to: 2 }, anchor_stale: false };
  const asked: boolean[] = [];
  const r = reports({ openPassage: async (now) => { asked.push(now.anchor_stale); return false; }, invoke: (cmd) => cmd === "knowledge_links" ? [link, { ...link, id: "l2", anchor: { ...link.anchor, item_id: "other" } }] : undefined });
  try {
    await r.panel.open("knowledge");
    const rows = (): boolean[] => [...r.container.querySelectorAll("#craft-links > p")].map((row) => row.textContent!.includes("passage changed"));
    expect(rows()).toEqual([false, false]);
    const field = [...r.container.querySelectorAll<HTMLInputElement>("#craft-knowledge input")].find((input) => input.type === "text" || input.type === "")!;
    field.value = "half typed"; field.focus();
    r.panel.sourceChanged(scene.id);
    expect(rows()).toEqual([true, false]);
    expect([...r.container.querySelectorAll("#craft-links .craft-row-detail")].map((line) => line.textContent!.includes("a note"))).toEqual([true, true]);
    expect([document.activeElement === field, field.value]).toEqual([true, "half typed"]);
    r.container.querySelector<HTMLButtonElement>("#craft-links button")!.click();
    expect(asked).toEqual([true]);
  } finally { r.end(); }
});

test("a report limit out of range is refused in the catalog's words", async () => {
  const r = reports();
  try {
    await r.panel.open("reports");
    const limit = r.container.querySelector<HTMLInputElement>('#craft-reports input[type="number"]')!; limit.value = "9999";
    r.press(t("craft.run")); await waitFor(() => r.status().includes("200"));
    expect(r.status()).toContain(t("craft.limit.range", { name: t("craft.limit.documents"), max: "200" }));
    expect(r.status()).not.toContain("Error:");
  } finally { r.end(); }
});
