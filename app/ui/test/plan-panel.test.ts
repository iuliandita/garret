import { afterEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ProjectItem } from "../src/store/source";
import type { OutlineOutcome } from "../src/outline";
import { createPlanPanel, type PlanPanel } from "../src/plan-panel";
import { nestedSpot, planNodes, spotAfter } from "../src/plan-rows";

if (typeof globalThis.document === "undefined") GlobalRegistrator.register();
const live: PlanPanel[] = [];
afterEach(() => {
  for (const panel of live.splice(0)) panel.destroy();
  document.body.replaceChildren();
});

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

interface Rig {
  panel: PlanPanel;
  items: ProjectItem[];
  opened: string[];
  notices: string[];
  synopses: Map<string, string>;
  /** Writes wait here while it is set. */
  hold: Promise<void> | null;
  refuse: boolean;
  active: string;
  walk(): string[];
}

function item(id: string, parent: string | null, depth: number, type: string, title = id): ProjectItem {
  return { id, parent_id: parent, depth, type, title, position: id, state: null, rev: 1 };
}

/** A store that keeps the walk depth first, as the real one answers it. */
function rig(items: ProjectItem[]): Rig {
  const container = document.createElement("div");
  document.body.append(container);
  const r: Rig = {
    panel: null as never, items, opened: [], notices: [], synopses: new Map(), hold: null, refuse: false, active: "s1",
    walk: () => r.items.map((row) => `${"  ".repeat(row.depth)}${row.type}:${row.title}`),
  };
  let made = 0;
  const end = (at: number): number => {
    let to = at + 1;
    while (to < r.items.length && r.items[to]!.depth > r.items[at]!.depth) to += 1;
    return to;
  };
  const gate = async (): Promise<void> => { if (r.hold !== null) await r.hold; if (r.refuse) throw new Error("disk full"); };
  r.panel = createPlanPanel({
    container, items, counts: new Map([["s1", 12], ["s2", 0]]), activeId: () => r.active, firstType: "chapter",
    async addRow(row) {
      try { await gate(); } catch { return null; }
      const id = `made-${++made}`;
      const parent = r.items.findIndex((other) => other.id === row.parentId);
      const after = r.items.findIndex((other) => other.id === row.afterId);
      if (row.afterId !== null && r.items[after]?.parent_id !== row.parentId) return null;
      const at = after >= 0 ? end(after) : parent >= 0 ? end(parent) : r.items.length;
      r.items = [...r.items.slice(0, at), item(id, row.parentId, parent < 0 ? 0 : r.items[parent]!.depth + 1, row.itemType, row.title), ...r.items.slice(at)];
      r.panel.setItems(r.items);
      return id;
    },
    async rename(id, title): Promise<OutlineOutcome> {
      try { await gate(); } catch { return "failed"; }
      r.items = r.items.map((row) => row.id === id ? { ...row, title } : row);
      r.panel.setItems(r.items);
      return "applied";
    },
    move: async () => "applied",
    readSynopses: async (ids) => ids.filter((id) => r.synopses.has(id)).map((id) => ({ item_id: id, body: r.synopses.get(id)! })),
    async writeSynopsis(id, body) { await gate(); r.synopses.set(id, body); },
    openScene: (id) => r.opened.push(id),
    onNotice: (message) => r.notices.push(message),
    onDismiss: () => undefined,
  });
  live.push(r.panel);
  return r;
}

const book = (): ProjectItem[] => [item("c1", null, 0, "chapter"), item("s1", "c1", 1, "scene"), item("s2", "c1", 1, "scene")];
const field = (): HTMLInputElement => document.activeElement as HTMLInputElement;
const press = (key: string, init: KeyboardEventInit = {}): void => {
  document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
};
const rows = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>(".plan-row")];
const names = (): string[] => rows().map((row) => row.querySelector(".plan-name")!.textContent!);

describe("the plan beside the text", () => {
  test("shows length, an unwritten scene and the synopsis, and Enter on a row starts writing", async () => {
    const r = rig(book());
    r.synopses.set("s1", "She finds the chart.");
    r.panel.open();
    await settle();
    expect(rows().map((row) => row.querySelector(".plan-meta")!.textContent)).toEqual(["", "12 words", "Not written yet"]);
    expect(rows()[1]!.querySelector(".plan-synopsis")!.textContent).toBe("She finds the chart.");
    expect(document.activeElement!.closest<HTMLElement>(".plan-row")!.dataset.key).toBe("s1");
    press("ArrowDown");
    field().click();
    expect(r.opened).toEqual(["s2"]);
  });

  test("a plan typed faster than the store answers lands whole and in order", async () => {
    const r = rig([item("c1", null, 0, "chapter", "One")]);
    r.active = "c1";
    r.panel.open();
    let release!: () => void;
    r.hold = new Promise((resolve) => { release = resolve; });
    document.getElementById("plan-add")!.click();
    const type = (title: string, move?: "in" | "out"): void => {
      if (move !== undefined) press(move === "out" ? "Unidentified" : "Tab", { code: "Tab", shiftKey: move === "out" });
      field().value = title;
      press("Enter");
    };
    const want: string[] = ["chapter:One"];
    for (let chapter = 2; chapter <= 6; chapter += 1) {
      type(`Chapter ${chapter}`, chapter === 2 ? undefined : "out");
      want.push(`chapter:Chapter ${chapter}`);
      for (let scene = 1; scene <= 3; scene += 1) {
        type(`Scene ${chapter}.${scene}`, scene === 1 ? "in" : undefined);
        want.push(`  scene:Scene ${chapter}.${scene}`);
      }
    }
    expect(names().slice(0, 4)).toEqual(["One", "Chapter 2", "Scene 2.1", "Scene 2.2"]);
    expect(r.walk()).toEqual(["chapter:One"]);
    expect(r.panel.hasUnsaved()).toBe(true);
    release();
    await r.panel.settled();
    expect(r.walk()).toEqual(want);
    expect(r.panel.hasUnsaved()).toBe(false);
    expect(names()).toEqual(want.map((row) => row.trim().split(":")[1]!));
  });

  test("the field keeps its text and the keyboard while rows arrive around it", async () => {
    const r = rig(book());
    r.panel.open();
    document.getElementById("plan-add")!.click();
    const typing = field();
    typing.value = "Half a ti";
    r.items = [item("c0", null, 0, "chapter"), ...r.items];
    r.panel.setItems(r.items);
    expect(document.activeElement).toBe(typing);
    expect(typing.value).toBe("Half a ti");
    expect(rows().length).toBe(5);
  });

  test("an empty new row leaves nothing behind, and a scene takes no row under it", async () => {
    const r = rig(book());
    r.panel.open();
    document.getElementById("plan-add")!.click();
    press("Tab");
    expect(rows().at(-1)!.style.getPropertyValue("--plan-depth")).toBe("1");
    press("Enter");
    await r.panel.settled();
    expect(r.items.length).toBe(3);
    expect(document.activeElement!.closest<HTMLElement>(".plan-row")!.dataset.key).toBe("s2");
  });

  test("a refused write keeps the text, counts as unsaved and can be tried again", async () => {
    const r = rig(book());
    r.panel.open();
    await settle();
    r.refuse = true;
    document.getElementById("plan-add")!.click();
    field().value = "The storm";
    press("Enter");
    field().value = "The calm";
    press("Enter");
    press("Escape");
    rows()[2]!.querySelector<HTMLElement>(".plan-synopsis")!.click();
    field().value = "He waits.";
    r.panel.close();
    await r.panel.settled();
    expect(r.items.length).toBe(3);
    expect(r.panel.hasUnsaved()).toBe(true);
    expect(r.notices.length).toBe(1);
    r.refuse = false;
    r.panel.open();
    await settle();
    expect(names()).toEqual(["c1", "s1", "s2", "The storm", "The calm"]);
    for (const title of ["The calm", "The storm", "s2"]) {
      rows()[names().indexOf(title)]!.querySelector<HTMLElement>(".plan-title")!.click();
      expect(field().value).toBe(title === "s2" ? "He waits." : title);
      press("Enter");
      press("Escape");
      await r.panel.settled();
    }
    expect(r.walk().slice(-2)).toEqual(["  scene:The storm", "  scene:The calm"]);
    expect(r.synopses.get("s2")).toBe("He waits.");
    expect(r.panel.hasUnsaved()).toBe(false);
  });

  test("a renamed chapter is saved on leaving the field, and Escape gives a name up", async () => {
    const r = rig(book());
    r.panel.open();
    rows()[0]!.querySelector<HTMLElement>(".plan-title")!.click();
    field().value = "The Spring Tide";
    press("Escape");
    rows()[0]!.querySelector<HTMLElement>(".plan-title")!.click();
    expect(field().value).toBe("c1");
    field().value = "The Salt Marks";
    await r.panel.settled();
    expect(r.items[0]!.title).toBe("The Salt Marks");
  });

  test("a row under a new part is what the book keeps under its other parts", () => {
    const under = (items: ProjectItem[]): string | undefined => {
      const nodes = planNodes(items, []);
      return nestedSpot(nodes, spotAfter(nodes, "p2")!)?.type;
    };
    expect(under([item("p1", null, 0, "part"), item("s1", "p1", 1, "scene"), item("p2", null, 0, "part")])).toBe("scene");
    expect(under([item("p1", null, 0, "part"), item("p2", null, 0, "part")])).toBe("chapter");
  });
});
