import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterEach, beforeEach, describe, expect, jest, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

if (typeof globalThis.document === "undefined") GlobalRegistrator.register();

import { localDate } from "../src/goals";
import { t } from "../src/i18n";
import { reportSide } from "../src/side-layout";
import { IDLE_REFRESH_MS, RAIL_AUTO_KEY } from "../src/preview-rail";
import { mountProject, type MountDeps, type MountedProject } from "../src/project";
import type { FlushEntry } from "../src/store/flush";
import type { ProjectItem } from "../src/store/source";

interface Call {
  cmd: string;
  args: Record<string, unknown> | undefined;
}

const body = (text: string): string =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

/** A depth-first walk: part-0 > chapter-0 > scene-0, scene-1. The first row is
 *  a part on purpose - the mount must skip it and open the first SCENE. */
function walk(): ProjectItem[] {
  return [
    { id: "part-0", parent_id: null, type: "part", title: "Part One", position: "0000", rev: 1, state: null, depth: 0 },
    { id: "chapter-0", parent_id: "part-0", type: "chapter", title: "One", position: "0000", rev: 1, state: null, depth: 1 },
    { id: "scene-0", parent_id: "chapter-0", type: "scene", title: "Arrival", position: "0000", rev: 1, state: null, depth: 2 },
    { id: "scene-1", parent_id: "chapter-0", type: "scene", title: "Departure", position: "0001", rev: 1, state: null, depth: 2 },
  ];
}

interface Host {
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  calls: Call[];
  of: (cmd: string) => Call[];
  /** The entries of every doc_flush, flattened. */
  flushed: () => FlushEntry[];
}

interface HostOpts {
  preset?: string;
  items?: ProjectItem[];
  docRev?: number;
  /** Successive project_items answers. The boot walk is [0]; every outline
   *  mutation re-reads and takes the next one, so a test can make the store's
   *  tree actually change under the navigator. The last entry repeats. */
  walks?: ProjectItem[][];
  /** Commands that reject instead of answering. */
  reject?: readonly string[];
  /** Per-item document bodies. Every other item answers with the one-word
   *  default, so a test only names the scenes whose text it cares about. */
  bodies?: Record<string, string>;
  /** Per-item comment rows. Every other item answers with none. */
  comments?: Record<string, unknown[]>;
  /** The readable folder's change set. Empty by default: the mirror is off for
   *  every project until a writer turns it on, so an empty answer is what the
   *  shipped path produces for all but one of them. */
  mirrorRows?: unknown[];
  /** Per-item synopsis rows. Every other item answers with null, which is what
   *  the host sends for a row nobody has written about. */
  synopses?: Record<string, { body: string } | null>;
  /** The book's cast, for the cast panel and both appearance panels. Empty by
   *  default, which is the state every new project is in. */
  cast?: unknown[];
  /** Every tag in the project, by item id. Empty by default. */
  appearances?: Record<string, string[]>;
  /** What archive_status and mirror_status answer. Absent by default, and an
   *  absent answer REJECTS: the fixture predates both surfaces, every test so
   *  far took the negative each indicator opens on, and a content answer here
   *  would turn the status dot quiet under tests that never asked about it. */
  archive?: unknown;
  mirror?: unknown;
  /** Past states of the open scene, for the history panel. */
  versions?: unknown[];
  /** Whole-manuscript snapshots, for the history panel. */
  snapshots?: unknown[];
  /** `doc_restore`'s answer body, overriding the fixture's own
   *  `body("restored")` -- a timeline test needs a body that is never
   *  ProseMirror JSON, which the default never is. */
  restoreBody?: string;
  /** `mirror_accept`'s answer document body, overriding the fixture's own
   *  `body("taken in")`, for the same reason. */
  mirrorAcceptBody?: string;
  /** Whether this book's saved words are being measured. Collecting by
   *  default; the pause and reset commands move the host's copy. */
  collecting?: boolean;
}

/** What project_progress answers, once per ask. A moving number rather than a
 *  constant: a display that asked once at mount and never again would render the
 *  right figure forever against a fixed answer. */
const WORD_COUNT_STEP = 100;

/** The only seam to the host. Records everything so a test can assert on what
 *  was sent, not merely on what the page believes it sent. */
function host(opts: HostOpts = {}): Host {
  const calls: Call[] = [];
  const items = opts.items ?? walk();
  // Comment mutations update the host's stored rows. Copy each fixture row so a
  // resolve in one test cannot turn a later test's seed into resolved-only.
  const comments = Object.fromEntries(
    Object.entries(opts.comments ?? {}).map(([itemId, rows]) => [
      itemId,
      rows.map((row) => ({ ...(row as Record<string, unknown>) })),
    ]),
  );
  const docRev = opts.docRev ?? 7;
  const reject = new Set(opts.reject ?? []);
  let read = 0;
  let counted = 0;
  let collecting = opts.collecting ?? true;
  const invoke = async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
    calls.push({ cmd, args });
    if (reject.has(cmd)) throw new Error(`${cmd} refused`);
    // The total AND the day, from one call, which is what the bar takes.
    // `today` is a fixed slice of it rather than another moving number: the
    // tests here are about whether the page asks and repaints, and a second
    // moving figure would make a stale reading look like a fresh one.
    if (cmd === "endnote_context") return { offset: 0 };
    if (cmd === "project_preset") return opts.preset ?? "novel";
    if (cmd === "project_type") return opts.preset ?? "novel";
    if (cmd === "project_progress") return { total: ++counted * WORD_COUNT_STEP, today: 40 };
    if (cmd === "project_items") {
      if (opts.walks === undefined) return items;
      const at = Math.min(read, opts.walks.length - 1);
      read++;
      return opts.walks[at];
    }
    if (cmd === "doc_load") {
      const itemId = String(args?.itemId ?? "");
      return { body: opts.bodies?.[itemId] ?? body("alpha"), rev: docRev };
    }
    if (cmd === "doc_flush") {
      const entries = (args?.entries ?? []) as FlushEntry[];
      return entries.map((e) => ({ item_id: e.item_id, rev: e.base_rev + 1 }));
    }
    // The outline commands. The page never reads their return: every mutation is
    // command -> project_items -> reload, so the fresh walk is the only answer
    // that matters.
    // The store answers a create with the row it made, and the outline takes
    // the created id from THAT answer (never from a walk diff), so a fixture
    // that returned `{}` here silently disabled every onCreated path.
    if (cmd === "item_create") return { id: "scene-2", position: "0002", rev: 1, doc_rev: 1 };
    if (
      cmd === "item_rename" ||
      cmd === "item_move" ||
      cmd === "item_set_state"
    ) {
      return {};
    }
    // Every document open reads its notes. An empty list is the fixture's
    // ordinary answer; a test that wants rows overrides it.
    if (cmd === "comment_list") return comments[String(args?.itemId ?? "")] ?? [];
    if (cmd === "comment_set_resolved") {
      const id = Number(args?.id);
      for (const rows of Object.values(comments)) {
        const row = rows.find((candidate) => (candidate as { id?: number }).id === id) as
          | { resolved: boolean }
          | undefined;
        if (row !== undefined) row.resolved = args?.resolved === true;
      }
      return {};
    }
    // The synopsis. `null` is the fixture's ordinary answer: nobody has written
    // one, which is what every row in a fresh manuscript looks like.
    if (cmd === "synopsis_get") return opts.synopses?.[String(args?.itemId ?? "")] ?? null;
    if (cmd === "synopsis_set") return null;
    if (cmd === "project_export") return { path: "/exports/test.md" };
    // The recovery surface. The two times DISAGREE on purpose: the manifest's
    // newest verified point is five minutes old and the last attempt is one
    // minute old, so a page reading the attempt time for the verified one is
    // visible here rather than passing on a fixture where they coincide.
    if (cmd === "recovery_status") {
      const now = Date.now();
      return {
        slug: "project",
        status: {
          last_attempt_ms: now - 60_000,
          last_attempt_ok: true,
          last_error: null,
          last_verified_ms: now - 5 * 60_000,
          consecutive_failures: 0,
        },
        newest_verified_ms: now - 5 * 60_000,
        verified_points: 2,
      };
    }
    if (cmd === "project_backup_now") return { id: "2026-08-21T00-00-00Z", verified: true };
    if (cmd === "archive_status" && opts.archive !== undefined) return opts.archive;
    if (cmd === "mirror_status" && opts.mirror !== undefined) return opts.mirror;
    // The history panel. `doc_restore` answers with a body DIFFERENT from the
    // one doc_load gives, so a test can tell a restored document from the one
    // that was already open.
    if (cmd === "doc_versions") return opts.versions ?? [];
    if (cmd === "doc_restore") return { rev: docRev + 1, body: opts.restoreBody ?? body("restored") };
    if (cmd === "snapshot_list") return opts.snapshots ?? [];
    // The readable folder's change set and the accept it now offers.
    if (cmd === "mirror_changes") return opts.mirrorRows ?? [];
    if (cmd === "mirror_accept") {
      const ids = (args?.ids ?? []) as string[];
      return {
        report: {
          documents: ids.map((id) => ({ item_id: id, rev: docRev + 1, body: opts.mirrorAcceptBody ?? body("taken in"), version_id: 10 })),
          snapshot: {
            id: 9,
            label: "Before accepting 1 change from the readable folder",
            created_at: 0,
            documents: 4,
          },
          net_words: 2,
        },
        paths: ids.map(() => "0000-One/0000-Arrival.md"),
        underlined: 0,
      };
    }
    if (cmd === "mirror_undo_accept") return { rev: docRev + 2, body: body("undone") };
    if (cmd === "writing_time_today") return 0;
    if (cmd === "project_document_counts") return {};
    if (cmd === "project_source_words") {
      return {
        available: true, collecting, interrupted: false, started_at: 0, today_typing: 0, warning: null,
        totals: { typing: { added: 0, deleted: 0 }, pasted: { added: 0, deleted: 0 }, imported: { added: 0, deleted: 0 },
          restored: { added: 0, deleted: 0 }, unattributed: { added: 0, deleted: 0 } },
      };
    }
    if (cmd === "project_source_words_collecting") {
      collecting = args?.collecting === true;
      return null;
    }
    if (cmd === "project_source_words_reset") return null;
    if (cmd === "snapshot_restore") return { documents: 2, covered: 2 };
    // The cast and who appears where. Both empty by default: a fresh manuscript
    // has nobody in it, which is the state the empty-state sentences are for.
    if (cmd === "cast_list") return opts.cast ?? [];
    if (cmd === "appearances_list") return opts.appearances ?? {};
    if (cmd === "appearances_set") return args?.memberIds ?? [];
    throw new Error(`unexpected command ${cmd}`);
  };
  const of = (cmd: string): Call[] => calls.filter((c) => c.cmd === cmd);
  return {
    invoke,
    calls,
    of,
    flushed: () => of("doc_flush").flatMap((c) => (c.args?.entries ?? []) as FlushEntry[]),
  };
}

/** The page shell mountProject reads out of index.html. Sized here because
 *  happy-dom reports clientHeight 0, which would mount no rows at all. */
const SHELL_IDS = [
  "rename-controls",
  "scene-name",
  "word-count",
  "goal-bar",
  "status-controls",
  // No #export-controls: the export command has no element at all since the
  // retirement slice, so index.html carries no anchor for it and project.ts
  // looks none up. #prefs-controls is in the page but not here - mountProject
  // does not read it; the preferences panel is main.ts's. No #format-controls
  // either: the bubble toolbar mounts on document.body, which
  // mountProject reaches directly rather than through a shell anchor.
  "find-controls",
  "quick-open-controls",
  "history-controls",
  "stats-controls",
  "state-controls",
  "synopsis-controls",
  "plan-controls",
  "cast-controls",
  "craft-controls",
  "appears-controls",
  "appears-map-controls",
  "design-controls",
  "covers-controls",
  "identity-controls",
  "preflight-controls",
  "picture-viewer-controls",
  "preview-controls",
  "reference-controls",
  "comments-controls",
  "review-controls",
  "recovery-controls",
  "archive-controls",
  "mirror-controls",
  "mirror-changes-controls",
  "save-controls",
  "nav",
  "editor",
  // Not created as a sibling div by the loop below: it is #editor's first
  // child, the way index.html has it, so shell() builds it there instead.
  "scene-heading",
] as const;

/** The three copies' anchors live INSIDE the status popover, which is static
 *  markup under #status-controls in index.html. Built the same way here, so the
 *  dot's "mounted before the popover" claim is tested against the shape the
 *  page actually has rather than against three loose siblings. */
const POPOVER_IDS = ["recovery-controls", "archive-controls", "mirror-controls"] as const;

function shell(): void {
  for (const id of SHELL_IDS) {
    if ((POPOVER_IDS as readonly string[]).includes(id)) continue;
    if (id === "scene-heading") continue;
    const el = document.createElement(id === "craft-controls" ? "span" : "div");
    el.id = id;
    if (id === "nav") Object.defineProperty(el, "clientHeight", { value: 400, configurable: true });
    if (id === "status-controls") {
      const popover = document.createElement("div");
      popover.id = "status-popover";
      popover.hidden = true;
      for (const inner of POPOVER_IDS) {
        const span = document.createElement("span");
        span.id = inner;
        popover.appendChild(span);
      }
      el.appendChild(popover);
    }
    if (id === "editor") {
      const heading = document.createElement("h1");
      heading.id = "scene-heading";
      el.appendChild(heading);
    }
    document.body.appendChild(el);
  }
}

function tearDownShell(): void {
  for (const id of SHELL_IDS) document.getElementById(id)?.remove();
}

/** Drains the microtask chain behind an outline mutation (command -> re-read ->
 *  reload). A timer callback runs only once every pending microtask has. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Microtask-only settling. `settle` above is a real timer, and the tone tests
 *  below run under FAKE timers - where a setTimeout nobody advances never
 *  resolves and the test hangs rather than failing. */
const micro = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/** A banner's message, without the dismiss button's glyph. */
const labelOf = (id: string): string | undefined =>
  document.getElementById(id)?.querySelector(".app-banner-text")?.textContent ?? undefined;

/** Every banner in the page, by id. They are prepended to <body>, so one left
 *  standing leaks into every file that runs after this one. */
const bannerIds = (): string[] =>
  [...document.querySelectorAll<HTMLElement>(".app-banner")].map((el) => el.id);

/** How many dismiss controls a banner carries. A COUNT, never the element:
 *  `expect(node).not.toBeNull()` prints the whole happy-dom node on failure -
 *  megabytes of getters - which times the runner out and reads as a pass. */
const dismissCount = (id: string): number =>
  document.getElementById(id)?.querySelectorAll(".app-banner-dismiss").length ?? -1;

const deps = (over: Partial<MountDeps> & Pick<MountDeps, "invoke">): MountDeps => ({
  mode: "virtual",
  seed: "test",
  persistMode: "write",
  projectPath: "/tmp/project.db",
  generation: 1,
  ...over,
});

describe("the place the writer left", () => {
  const mountAt = async (place: unknown) => {
    shell();
    const h = host({ bodies: { "scene-1": body("the evening train") } });
    const saved: unknown[] = [];
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "writing_place") { if (place instanceof Error) throw place; return place; }
      if (cmd === "writing_place_set") { saved.push(args); return null; }
      return h.invoke(cmd, args);
    } }));
    return { mounted, saved, done: () => mounted.destroy() };
  };

  test("opens again at its scene and caret, and a visit that moves nothing saves nothing new", async () => {
    const { mounted, saved, done } = await mountAt({ scene: "scene-1", from: 5, to: 12 });
    try {
      expect(mounted.session!.activeDocId()).toBe("scene-1");
      expect(mounted.editor.selection()).toEqual({ from: 5, to: 12 });
      expect(await mounted.prepareToLeave()).toBe(true);
      expect(saved).toEqual([]);
    } finally { done(); }
  });

  test.each([
    ["a scene that is gone", { scene: "scene-9", from: 5, to: 5 }],
    ["an answer that is no place", { scene: 3 }],
    ["a place that cannot be read", new Error("refused")],
  ])("%s opens the first scene, and leaving keeps the new place", async (_, place) => {
    const { mounted, saved, done } = await mountAt(place);
    try {
      expect(mounted.session!.activeDocId()).toBe("scene-0");
      mounted.editor.restoreSelection(3, 3);
      expect(await mounted.prepareToLeave()).toBe(true);
      expect(saved).toEqual([{ generation: 1, place: { scene: "scene-0", from: 3, to: 3 } }]);
    } finally { done(); }
  });
});

test.each([false, true])("a newly inserted figure preview waits for its placement to finish saving (failure: %s)", async (failure) => {
  shell(); const h = host(); const asset = { id: crypto.randomUUID(), width_px: 1920, height_px: 1200, orientation: 1 };
  let release!: () => void;
  const saving = new Promise<void>(resolve => { release = resolve; });
  let saved = ""; let previews = 0;
  const observer = globalThis.IntersectionObserver;
  Object.defineProperty(globalThis, "IntersectionObserver", { configurable: true, writable: true, value: undefined });
  const invoke: Host["invoke"] = async (cmd, args) => {
    if (cmd === "figure_pick") return asset;
    if (cmd === "figure_details") return { asset, column_inches: 5, height_inches: 8 };
    if (cmd === "doc_flush") { await saving; if (failure) throw new Error("save unavailable"); saved = (args!.entries as FlushEntry[])[0]!.body; }
    if (cmd === "figure_preview") {
      previews++;
      if (!saved.includes(String(args!.instanceId))) throw new Error("figure placement changed");
      return { state: "present", data_uri: "data:image/png;base64,AAAA" };
    }
    return h.invoke(cmd, args);
  };
  const mounted = await mountProject(deps({ invoke }));
  try {
    mounted.editor.editFigure(); await settle();
    document.querySelector<HTMLTextAreaElement>("#figure-alt")!.value = "Earth above the Moon";
    const buttons = [...document.querySelectorAll<HTMLButtonElement>("#endnote-editor button")];
    buttons.find(button => button.textContent === "Save")!.click(); await settle();
    expect(previews).toBe(0);
    release(); await settle(); await settle();
    if (failure) {
      expect(previews).toBe(0);
      expect(document.querySelector("#editor figure")?.textContent).toContain("Figure preview unavailable because the book could not be saved");
      expect(document.querySelector("#editor figure")?.textContent).not.toContain("Figure original not included");
    } else {
      expect(previews).toBe(1);
      expect(document.querySelector("#editor figure img")?.getAttribute("alt")).toBe("Earth above the Moon");
    }
  } finally {
    release(); mounted.destroy();
    Object.defineProperty(globalThis, "IntersectionObserver", { configurable: true, writable: true, value: observer });
  }
});

describe("captured review integration", () => {
  const reviewSummary = { id: 7, author_name: "Mara", rev: 2, created_at: 1, pending: 1, conflicted: 0, accepted: 0, rejected: 0, messages: 0 };
  const reviewGroup = (itemId: string) => ({ id: 7, item_id: itemId, author_id: 3, author_name: "Mara", rev: 2, created_at: 1,
    hunks: [{ id: 10, state: "pending", original: { from: 1, to: 2, before: [{ kind: "text", text: "a" }], after: [{ kind: "text", text: "b" }] },
      mapped_from: 1, mapped_to: 2, conflicted_at: null, decided_at: null, decision_author_id: null, decision_author_name: null }] });
  function reviewHost() {
    const h = host({ bodies: { "scene-0": body("alpha"), "scene-1": body("other") } });
    const docs = new Map([["scene-0", body("alpha")], ["scene-1", body("other")]]);
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "doc_load") return { body: docs.get(String(args?.itemId)), rev: docs.get(String(args?.itemId)) === body("accepted") ? 8 : 7 };
      if (cmd === "review_state") return { document: { item_id: args?.itemId, body: docs.get(String(args?.itemId)), rev: 7 },
        authors: [{ id: 3, display_name: "Mara", created_at: 1 }], page: { groups: [reviewSummary], before_id: null } };
      if (cmd === "review_group") return reviewGroup("scene-0");
      if (cmd === "review_messages") return [];
      if (cmd === "review_decide") { docs.set("scene-0", body("accepted")); return { doc_rev: 8, body: body("accepted") }; }
      return h.invoke(cmd, args);
    };
    return { h, docs, invoke };
  }
  async function selectDecision() {
    document.querySelector<HTMLButtonElement>('[data-group="7"]')!.click(); await settle();
    const author = document.querySelector<HTMLSelectElement>("#review-author")!;
    author.value = "3"; author.dispatchEvent(new Event("change"));
    document.querySelector<HTMLInputElement>('[data-hunk="10"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-decision="accept"]')!.click();
    await settle(); await settle();
  }

  test("accept installs host prose in the captured active scene before the next edit", async () => {
    shell(); const r = reviewHost();
    const calls: Call[] = [];
    const invoke: Host["invoke"] = async (cmd, args) => { calls.push({ cmd, args }); return r.invoke(cmd, args); };
    const mounted = await mountProject(deps({ invoke, generation: 19 }));
    try {
      mounted.menuActions.openReviewProposals(); await settle();
      await selectDecision();
      const decision = calls.find((call) => call.cmd === "review_decide")!;
      expect(decision.args?.request).toEqual({ generation: 19, item_id: "scene-0", group_id: 7,
        expected_group_rev: 2, expected_doc_rev: 7, selected_ids: [10], decision: "accept", author_id: 3 });
      expect(mounted.editor.serialize()).toBe(body("accepted"));
      expect(calls.filter((call) => call.cmd === "comment_list").length).toBeGreaterThan(1);
      mounted.editor.typeChar("x"); await mounted.session!.flushPending();
      expect(r.h.flushed().at(-1)?.base_rev).toBe(8);
    } finally { mounted.destroy(); }
  });

  test("accept for captured scene leaves a different active editor untouched", async () => {
    shell(); const r = reviewHost(); const calls: Call[] = [];
    const invoke: Host["invoke"] = async (cmd, args) => { calls.push({ cmd, args }); return r.invoke(cmd, args); };
    const mounted = await mountProject(deps({ invoke }));
    try {
      mounted.menuActions.openReviewProposals(); await settle();
      expect(await mounted.session!.switchTo("scene-1")).toBe("switched");
      const before = mounted.editor.serialize();
      await selectDecision();
      expect((calls.find((call) => call.cmd === "review_decide")!.args?.request as Record<string, unknown>).item_id).toBe("scene-0");
      expect(mounted.session!.activeDocId()).toBe("scene-1");
      expect(mounted.editor.serialize()).toBe(before);
      expect(r.docs.get("scene-0")).toBe(body("accepted"));
    } finally { mounted.destroy(); }
  });

  test("accepted prose stays read-only until its remapped comments arrive", async () => {
    shell(); const r = reviewHost();
    let releaseComments = (): void => undefined;
    const commentsReady = new Promise<void>((resolve) => { releaseComments = resolve; });
    let commentReads = 0;
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "comment_list" && ++commentReads > 1) { await commentsReady; return []; }
      return r.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    try {
      mounted.menuActions.openReviewProposals(); await settle();
      await selectDecision();
      expect(mounted.editor.serialize()).toBe(body("accepted"));
      const before = mounted.editor.serialize(); mounted.editor.typeChar("x");
      expect(mounted.editor.serialize()).toBe(before);
      expect(mounted.reviewPending()).toBe(true);
      releaseComments(); await settle(); await settle();
      mounted.editor.typeChar("y");
      expect(mounted.editor.serialize()).toContain("y");
    } finally { releaseComments(); mounted.destroy(); }
  });

  test("opening review blocks scene navigation and a canceled leave cannot unlock it", async () => {
    shell(); const r = reviewHost();
    let releaseState = (): void => undefined;
    const stateReady = new Promise<void>((resolve) => { releaseState = resolve; });
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "review_state") await stateReady;
      return r.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    try {
      mounted.menuActions.openReviewProposals(); await settle();
      expect(mounted.reviewPending()).toBe(true);
      mounted.navigator.selectById("scene-1"); mounted.navigator.activate(); await settle();
      expect(mounted.session!.activeDocId()).toBe("scene-0");
      expect(await mounted.prepareToLeave()).toBe(false);
      mounted.cancelLeave();
      const before = mounted.editor.serialize(); mounted.editor.typeChar("x");
      expect(mounted.editor.serialize()).toBe(before);
      releaseState(); await settle(); await settle();
      mounted.editor.typeChar("y"); expect(mounted.editor.serialize()).toContain("y");
    } finally { releaseState(); mounted.destroy(); }
  });

  test("pending acceptance refuses departure until the host answers", async () => {
    shell(); const r = reviewHost();
    let releaseDecision = (): void => undefined;
    const decisionReady = new Promise<void>((resolve) => { releaseDecision = resolve; });
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "review_decide") await decisionReady;
      return r.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    try {
      mounted.menuActions.openReviewProposals(); await settle();
      await selectDecision();
      expect(mounted.reviewPending()).toBe(true);
      expect(await mounted.prepareToLeave()).toBe(false);
      mounted.cancelLeave();
      const before = mounted.editor.serialize(); mounted.editor.typeChar("x");
      expect(mounted.editor.serialize()).toBe(before);
      releaseDecision(); await settle(); await settle();
      expect(mounted.editor.serialize()).toBe(body("accepted"));
    } finally { releaseDecision(); mounted.destroy(); }
  });

  test("departure keeps unsent discussion until explicit discard and freezes the editor", async () => {
    shell(); const r = reviewHost(); const mounted = await mountProject(deps({ invoke: r.invoke }));
    try {
      mounted.menuActions.openReviewProposals(); await settle();
      document.querySelector<HTMLButtonElement>('[data-group="7"]')!.click(); await settle();
      const message = document.querySelector<HTMLTextAreaElement>("#review-message")!;
      message.value = "Unsent"; message.dispatchEvent(new Event("input"));
      const keeping = mounted.prepareToLeave();
      document.querySelector<HTMLButtonElement>("#review-leave button:first-of-type")!.click();
      expect(await keeping).toBe(false);
      expect(message.value).toBe("Unsent");
      const leaving = mounted.prepareToLeave();
      document.querySelector<HTMLButtonElement>("#review-leave button:last-of-type")!.click();
      expect(await leaving).toBe(true);
      const before = mounted.editor.serialize(); mounted.editor.typeChar("x");
      expect(mounted.editor.serialize()).toBe(before);
      expect(document.querySelector<HTMLButtonElement>("#review-close")?.disabled).toBe(true);
      mounted.cancelLeave();
      expect(document.querySelector<HTMLButtonElement>("#review-close")?.disabled).toBe(false);
    } finally { mounted.destroy(); }
  });

  test("departure asks about unsaved planning text and keeps it when the writer stays", async () => {
    shell(); const r = reviewHost(); const mounted = await mountProject(deps({ invoke: r.invoke }));
    const answer = (index: number): void =>
      document.querySelectorAll<HTMLButtonElement>("dialog.upgrade-prompt button")[index]!.click();
    try {
      mounted.menuActions.openRevisionState(); await settle();
      const field = document.querySelector<HTMLTextAreaElement>("#planning-task-body")!;
      field.value = "Strengthen the ending"; field.dispatchEvent(new Event("input"));
      expect(mounted.reviewPending()).toBe(true);
      const closed = (): boolean[] => ["state-panel", "cast-panel", "comments-panel"]
        .map((id) => document.getElementById(id)!.hasAttribute("inert"));
      const staying = mounted.prepareToLeave();
      expect(closed()).toEqual([true, true, true]);
      expect(document.querySelector("dialog.upgrade-prompt p")!.textContent).toContain("Revision plan");
      answer(0);
      expect(await staying).toBe(false);
      expect(field.value).toBe("Strengthen the ending");
      expect(closed()).toEqual([false, false, false]);
      const named = document.querySelector("#state-status")!.textContent;
      mounted.navigator.selectById("scene-1");
      expect(document.querySelector("#state-status")!.textContent).not.toBe(named);
      mounted.editor.typeChar("x"); expect(mounted.editor.serialize()).toContain("x");
      const leaving = mounted.prepareToLeave(); answer(1);
      expect(await leaving).toBe(true);
      expect(closed()).toEqual([true, true, true]);
    } finally { mounted.destroy(); }
  });

  const returnedPreview = { token: "opaque-return", item_id: "scene-0", scene_title: "Arrival", doc_rev: 7,
    decisions: [{ hunk_id: 10, decision: "accept", proposal_author: "Mara",
      before: [{ kind: "text", text: "alpha" }], after: [{ kind: "text", text: "accepted" }] }],
    new_hunks: [{ author_name: "Word Writer", hunk: { from: 1, to: 2,
      before: [{ kind: "text", text: "a" }], after: [{ kind: "text", text: "A" }] } }],
    new_messages: [], source_authors: ["Word Writer"] };
  async function openTransport(mounted: MountedProject): Promise<void> {
    mounted.menuActions.openReviewProposals(); await settle();
    document.querySelector<HTMLButtonElement>("#review-transport-tab")!.click();
  }
  function chooseReturnAuthors(): void {
    const actor = document.querySelector<HTMLSelectElement>("#review-transport [data-actor] select")!;
    actor.value = "existing:3"; actor.dispatchEvent(new Event("change"));
    const source = document.querySelector<HTMLSelectElement>('#review-transport [data-source="Word Writer"] select')!;
    source.value = "existing:3"; source.dispatchEvent(new Event("change"));
  }

  const one = <T extends HTMLElement = HTMLElement>(selector: string): T => {
    const found = document.querySelector<T>(selector);
    if (found === null) throw new Error(`nothing matches ${selector}`);
    return found;
  };
  const type = (selector: string, value: string): void => { one<HTMLTextAreaElement>(selector).value = value; };
  const pressIn = (root: string, label: string): void => {
    [...one(root).querySelectorAll("button")].find((entry) => entry.textContent === label)!.click();
  };
  const openScene = async (mounted: MountedProject, id: string): Promise<void> => {
    mounted.navigator.selectById(id); mounted.navigator.activate(); await settle();
  };
  const comment = (id: number, text: string) => ({ id, item_id: "scene-0", body: text, anchor_from: 1, anchor_to: 6,
    quote: "alpha", resolved: false, created_at: 1, updated_at: 1 });
  function gate(): { wait: Promise<void>; open: () => void } {
    let open!: () => void; const wait = new Promise<void>((resolve) => { open = resolve; }); return { wait, open };
  }

  test("an open endnote draft counts as work a locked quit would lose", async () => {
    shell(); const mounted = await mountProject(deps({ invoke: host().invoke }));
    try {
      expect(mounted.reviewPending()).toBe(false);
      mounted.menuActions.editEndnote();
      expect(mounted.reviewPending()).toBe(true);
      pressIn("#endnote-editor", "Discard"); await settle();
    } finally { mounted.destroy(); }
  });

  test("a scene break goes after the selected passage and keeps its endnote", async () => {
    shell(); const h = host(); const mounted = await mountProject(deps({ invoke: h.invoke }));
    try {
      mounted.editor.restoreSelection(3, 3); mounted.menuActions.editEndnote();
      type("#endnote-body", "kept"); pressIn("#endnote-editor", "Save"); await settle();
      mounted.editor.selectRange(1, 7); mounted.menuActions.insertSceneBreak();
      await mounted.session!.flushPending();
      const saved = JSON.parse(h.flushed().at(-1)!.body) as { content: { type: string }[] };
      expect(JSON.stringify(saved.content[0])).toContain("kept");
      expect(saved.content.map((node) => node.type)).toEqual(["paragraph", "scene_break", "paragraph"]);
    } finally { mounted.destroy(); }
  });

  test("a comment is never saved on a scene its words are not in", async () => {
    shell(); const h = host({ bodies: { "scene-1": body("omega") } });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    try {
      mounted.editor.selectRange(1, 6); mounted.menuActions.addComment(); await settle();
      type("#comments-compose", "change this name");
      await openScene(mounted, "scene-1");
      expect(one("#comments-compose-quote").textContent).toContain("no longer in the open scene");
      one("#comments-add").click(); await settle();
      expect(h.of("comment_create")).toHaveLength(0);
      expect(one<HTMLTextAreaElement>("#comments-compose").value).toBe("change this name");
    } finally { mounted.destroy(); }
  });

  test("a comment follows its words while it is being saved", async () => {
    shell(); const h = host(); const held = gate(); let made: Record<string, unknown> | undefined;
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "comment_create") {
        made = { ...comment(42, String(args?.body)), anchor_from: args?.anchorFrom, anchor_to: args?.anchorTo };
        await held.wait; return made;
      }
      if (cmd === "comment_list") return made === undefined ? [] : [made];
      return h.invoke(cmd, args);
    } }));
    try {
      await settle(); mounted.editor.selectRange(1, 6); mounted.menuActions.addComment(); await settle();
      type("#comments-compose", "change this name"); one("#comments-add").click(); await settle();
      mounted.editor.restoreSelection(1, 1); mounted.editor.typeChar("before ");
      // Saved while the store has not numbered the note: it owes one more save.
      await mounted.session!.flushPending();
      held.open(); await settle();
      expect(mounted.editor.commentAnchors()).toEqual([{ id: 42, from: 8, to: 13, resolved: false }]);
      await mounted.session!.flushPending();
      expect(JSON.stringify(h.flushed().at(-1))).toContain('"from":8');
    } finally { mounted.destroy(); }
  });

  for (const leave of [false, true]) test(`${leave ? "leaving" : "another scene"} waits for a comment being saved and its moved place`, async () => {
    shell(); const h = host(); const held = gate(); let made: Record<string, unknown> | undefined;
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "comment_create") {
        made = { ...comment(42, String(args?.body)), anchor_from: args?.anchorFrom, anchor_to: args?.anchorTo };
        await held.wait; return made;
      }
      if (cmd === "comment_list") return made === undefined || args?.itemId !== "scene-0" ? [] : [made];
      return h.invoke(cmd, args);
    } }));
    try {
      await settle(); mounted.editor.selectRange(1, 6); mounted.menuActions.addComment(); await settle();
      type("#comments-compose", "change this name"); one("#comments-add").click(); await settle();
      mounted.editor.restoreSelection(1, 1); mounted.editor.typeChar("before ");
      const gone = leave ? mounted.prepareToLeave() : openScene(mounted, "scene-1");
      await settle();
      held.open(); await settle(); await gone; await settle();
      await mounted.session!.flushPending();
      expect(mounted.session!.activeDocId()).toBe(leave ? "scene-0" : "scene-1");
      const saved = h.flushed().filter((entry) => entry.item_id === "scene-0").at(-1);
      expect(JSON.stringify(saved)).toContain('"from":8');
    } finally { mounted.destroy(); }
  });

  for (const covers of [true, false]) test(`a comment's place is not left behind the panel (covers ${covers})`, async () => {
    shell(); const h = host({ comments: { "scene-0": [comment(42, "note")] } });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    try {
      await settle(); mounted.menuActions.openComments(); await settle();
      reportSide("inspector", covers ? 2000 : null);
      one(".comment-quote").click(); await settle();
      expect(one("#comments-panel").hidden).toBe(covers);
    } finally { reportSide("inspector", null); mounted.destroy(); clearBanners(); }
  });

  test("saving one comment leaves the draft of the next alone", async () => {
    shell(); const h = host({ comments: { "scene-0": [comment(42, "note"), comment(43, "another")] } }); const held = gate();
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "comment_set_body") { await held.wait; return null; }
      return h.invoke(cmd, args);
    } }));
    try {
      await settle(); mounted.menuActions.openComments(); await settle();
      one('.comment-edit[data-comment-id="42"]').click(); type("#comments-compose", "changed"); one("#comments-add").click();
      one('.comment-edit[data-comment-id="43"]').click(); type("#comments-compose", "second draft");
      held.open(); await settle();
      expect(one<HTMLTextAreaElement>("#comments-compose").value).toBe("second draft");
    } finally { mounted.destroy(); }
  });

  const binned = (...ids: string[]): ProjectItem[] => [
    ...walk().filter((row) => !ids.includes(row.id)),
    { id: "bin", parent_id: null, type: "trash", title: "Bin", position: "0009", rev: 1, state: null, depth: 0 },
    ...walk().filter((row) => ids.includes(row.id)).map((row) => ({ ...row, parent_id: "bin", depth: 1 })),
  ];
  const selected = (mounted: MountedProject): string | undefined => mounted.navigator.rows()[mounted.navigator.activeIndex()]?.id;
  const notice = (): string => [...document.querySelectorAll(".app-banner")].map((el) => el.textContent).join(" ");

  for (const [what, items, opened, warned] of [
    ["a scene of the book before one in the trash", [binned("scene-0").at(-2)!, binned("scene-0").at(-1)!, ...binned("scene-0").slice(0, -2)], "scene-1", false],
    ["a scene in the trash when there is no other, and says so", binned("scene-0", "scene-1"), "scene-0", true],
  ] as const) {
    test(`a book opens on ${what}`, async () => {
      shell(); const mounted = await mountProject(deps({ invoke: host({ items: [...items] }).invoke }));
      try {
        expect(mounted.session!.activeDocId()).toBe(opened);
        expect(notice().includes("trash")).toBe(warned);
      } finally { mounted.destroy(); document.querySelectorAll(".app-banner").forEach((el) => el.remove()); }
    });
  }

  test("the outline table marks the row that Delete acts on", async () => {
    shell(); const mounted = await mountProject(deps({ invoke: host().invoke }));
    try {
      mounted.menuActions.showOutlineTable(); await settle(); await settle();
      mounted.navigator.selectById("scene-1");
      expect(one('.outline-view-row[data-selected="true"]').dataset.itemId).toBe(selected(mounted)!);
      expect(selected(mounted)).toBe("scene-1");
    } finally { mounted.destroy(); }
  });

  const withNew = (): ProjectItem[] => [...walk(), { ...walk()[3]!, id: "scene-2", title: "New", position: "0002" }];

  test("a scene made in a collapsed chapter is the one selected", async () => {
    shell(); const mounted = await mountProject(deps({ invoke: host({ walks: [walk(), withNew()] }).invoke }));
    try {
      mounted.navigator.selectById("chapter-0"); mounted.navigator.handleKey("ArrowLeft");
      expect(mounted.navigator.rows().some((row) => row.id === "scene-0")).toBe(false);
      mounted.menuActions.create("scene"); await settle(); await settle();
      expect(selected(mounted)).toBe("scene-2");
    } finally { mounted.destroy(); }
  });

  for (const left of [false, true]) {
    test(`a slow new scene ${left ? "leaves the writer where they went" : "opens"}`, async () => {
      shell(); const h = host({ walks: [walk(), withNew()] }); const held = gate();
      const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
        if (cmd === "item_create") await held.wait;
        return h.invoke(cmd, args);
      } }));
      try {
        mounted.menuActions.create("scene"); await settle();
        if (left) await openScene(mounted, "scene-1");
        held.open(); await settle(); await settle();
        const at = left ? "scene-1" : "scene-2";
        expect([mounted.session!.activeDocId(), selected(mounted)]).toEqual([at, at]);
      } finally { mounted.destroy(); }
    });
  }

  test("a place named in an older list is not opened once it is in the trash", async () => {
    shell(); const h = host({ walks: [walk(), binned("scene-1")], cast: [], appearances: {} }); const held = gate(); let hold = false;
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "doc_load" && hold) await held.wait;
      return h.invoke(cmd, args);
    } }));
    try {
      // Found while it was still there, deleted while it loads.
      hold = true; mounted.menuActions.openQuickOpen(); await settle();
      const query = one<HTMLInputElement>("#quick-open-query"); query.value = "Departure"; query.dispatchEvent(new Event("input"));
      query.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await settle();
      mounted.navigator.selectById("scene-1"); mounted.menuActions.removeOrRestore(); await settle(); await settle();
      held.open(); await settle(); await settle();
      expect(mounted.session!.activeDocId()).toBe("scene-0");
      expect(notice()).toContain("Departure is no longer in the book");
    } finally { mounted.destroy(); document.querySelectorAll(".app-banner").forEach((el) => el.remove()); }
  });

  for (const route of ["switching away", "the next save"] as const) {
    test(`notes that could not be read keep their places through ${route}`, async () => {
      shell(); let fail = true; const stored = { ...comment(42, "note") };
      const docs: Record<string, string> = { "scene-0": body("alpha"), "scene-1": body("other") };
      const h = host(); const sent: number[] = [];
      const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
        if (cmd === "comment_list" && args?.itemId === "scene-0") { if (fail) throw new Error("busy"); return [{ ...stored }]; }
        if (cmd === "doc_load") return { body: docs[String(args?.itemId)], rev: 7 };
        if (cmd === "doc_flush") for (const entry of args!.entries as (FlushEntry & { comments?: { from: number }[] })[]) {
          docs[entry.item_id] = entry.body;
          for (const note of entry.comments ?? []) sent.push(note.from);
        }
        return h.invoke(cmd, args);
      } }));
      try {
        await settle(); mounted.editor.restoreSelection(1, 1); mounted.editor.typeChar("before ");
        if (route === "switching away") {
          await openScene(mounted, "scene-1"); fail = false; await openScene(mounted, "scene-0");
        } else { fail = false; await mounted.session!.flushPending(); await settle(); }
        await mounted.session!.flushPending(); await settle();
        expect(mounted.editor.commentAnchors()).toEqual([{ id: 42, from: 8, to: 13, resolved: false }]);
        expect(sent.at(-1)).toBe(8);
      } finally { mounted.destroy(); document.querySelectorAll(".app-banner").forEach((el) => el.remove()); }
    });
  }

  /** Two scenes whose notes the store keeps and whose lists can be held or fail. */
  function noted(extra: ProjectItem[] = []) {
    const h = host({ items: [...walk(), ...extra], bodies: { "scene-0": body("alpha beta gamma") } });
    const docs: Record<string, { body: string; rev: number }> = {
      "scene-0": { body: body("alpha beta gamma"), rev: 7 }, "scene-1": { body: body("other"), rev: 7 },
      "timeline-0": { rev: 7, body: JSON.stringify({ kind: "timeline", version: 1,
        scale: { unit: "day", zero: "", calendar: null, eras: [] }, tracks: [], branches: [], events: [] }) } };
    const notes: Record<string, ReturnType<typeof comment>[]> = { "scene-0": [comment(42, "note")], "scene-1": [], "timeline-0": [] };
    const ctl = { fail: true as boolean | string, hold: null as Promise<void> | null, conflicts: 0 };
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "comment_list") {
        if (ctl.fail === true || ctl.fail === args?.itemId) throw new Error("busy");
        const rows = notes[String(args?.itemId)]!.map((row) => ({ ...row })); await ctl.hold; return rows;
      }
      if (cmd === "comment_create") {
        const made = { ...comment(50 + notes["scene-0"]!.length, String(args?.body)), item_id: String(args?.itemId),
          anchor_from: Number(args?.anchorFrom), anchor_to: Number(args?.anchorTo) };
        notes[made.item_id]!.push(made); return { ...made };
      }
      if (cmd === "doc_load") return { ...docs[String(args?.itemId)]! };
      if (cmd === "doc_versions") return [{ id: 1, created_at: 0, label: null, words: 1, bytes: 1 }];
      if (cmd === "doc_flush") return (args!.entries as (FlushEntry & { comments?: { id: number; from: number; to: number }[] })[]).map((entry) => {
        const doc = docs[entry.item_id]!;
        if (entry.base_rev !== doc.rev) { ctl.conflicts++; throw new Error("Conflict"); }
        doc.body = entry.body;
        for (const at of entry.comments ?? []) {
          const row = notes[entry.item_id]!.find((note) => note.id === at.id)!; row.anchor_from = at.from; row.anchor_to = at.to;
        }
        return { item_id: entry.item_id, rev: ++doc.rev };
      });
      return h.invoke(cmd, args);
    };
    const places = (id = "scene-0"): number[][] => notes[id]!.map((row) => [row.anchor_from, row.anchor_to]);
    return { h, invoke, ctl, docs, notes, places };
  }
  const bible: ProjectItem[] = [
    { ...walk()[0]!, id: "bible-0", type: "bible", title: "Bible", position: "0002" },
    { ...walk()[0]!, id: "timeline-0", parent_id: "bible-0", type: "timeline", title: "Timeline", depth: 1 },
  ];
  const quickOpen = async (mounted: MountedProject, title: string): Promise<void> => {
    mounted.menuActions.openQuickOpen(); await settle();
    const query = one<HTMLInputElement>("#quick-open-query"); query.value = title; query.dispatchEvent(new Event("input"));
    query.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await settle();
  };
  const clearBanners = (): void => document.querySelectorAll(".app-banner").forEach((el) => el.remove());
  const typeAt = (mounted: MountedProject, at: number, text: string): void => {
    mounted.editor.restoreSelection(at, at); mounted.editor.typeChar(text);
  };

  for (const readable of [true, false]) {
    test(`a note added while the others were unread ${readable ? "leaves them in place" : "waits for them"}`, async () => {
      shell(); const r = noted(); const mounted = await mountProject(deps({ invoke: r.invoke }));
      try {
        await settle(); typeAt(mounted, 1, "ZZ"); await mounted.session!.flushPending(); await settle();
        await openScene(mounted, "scene-1"); await openScene(mounted, "scene-0");
        mounted.editor.selectRange(9, 13); mounted.menuActions.addComment(); await settle();
        r.ctl.fail = !readable; type("#comments-compose", "second"); one("#comments-add").click(); await settle(); await settle();
        await mounted.session!.flushPending();
        expect(r.places()).toEqual(readable ? [[3, 8], [9, 13]] : [[1, 6]]);
        expect(one<HTMLTextAreaElement>("#comments-compose").value).toBe(readable ? "" : "second");
      } finally { mounted.destroy(); clearBanners(); }
    });
  }

  test("an older list does not take a new note out of the editor", async () => {
    shell(); const r = noted(); const mounted = await mountProject(deps({ invoke: r.invoke })); const held = gate();
    try {
      await settle(); r.ctl.fail = false; r.ctl.hold = held.wait; typeAt(mounted, 1, "Z"); await mounted.session!.flushPending(); await settle();
      r.ctl.hold = null; mounted.editor.selectRange(8, 12); mounted.menuActions.addComment(); await settle();
      type("#comments-compose", "second"); one("#comments-add").click(); await settle(); await settle();
      held.open(); await settle();
      expect(mounted.editor.commentAnchors().map((at) => at.id)).toEqual([42, 51]);
    } finally { mounted.destroy(); clearBanners(); }
  });

  test("an older list does not mark a note again that was just resolved", async () => {
    shell(); const held = gate(); let lists = 0; const h = host({ comments: { "scene-0": [comment(42, "note")] } });
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      const answer = await h.invoke(cmd, args);
      if (cmd === "comment_list") { const rows = structuredClone(answer); if (++lists === 1) await held.wait; return rows; }
      return answer;
    } }));
    try {
      mounted.menuActions.openComments(); await settle(); one(".comment-resolve").click(); await settle();
      held.open(); await settle();
      expect(mounted.editor.commentAnchors()[0]?.resolved).toBe(true);
    } finally { mounted.destroy(); clearBanners(); }
  });

  for (const asked of ["after a save", "by the comments panel"]) test(`notes read ${asked} while a restore runs do not bring the old text back`, async () => {
    shell(); const r = noted(); const list = gate(); const restore = gate();
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "doc_restore") { await restore.wait; r.docs["scene-0"] = { body: body("restored"), rev: r.docs["scene-0"]!.rev + 1 }; return { ...r.docs["scene-0"] }; }
      if (cmd === "doc_version_body") return body("restored");
      return r.invoke(cmd, args);
    } }));
    try {
      await settle(); const panel = asked !== "after a save"; r.ctl.fail = panel;
      r.ctl.hold = list.wait; typeAt(mounted, 1, "Z"); await mounted.session!.flushPending(); await settle();
      r.ctl.fail = false;
      if (panel) { mounted.menuActions.openComments(); await settle(); }
      mounted.menuActions.openHistory(); await settle(); await settle();
      one(".history-restore").click(); await settle(); await settle();
      list.open(); await settle(); restore.open(); await settle(); await settle(); await settle();
      typeAt(mounted, 1, "N"); await mounted.session!.flushPending();
      expect([r.ctl.conflicts, r.docs["scene-0"]!.body]).toEqual([0, body("Nrestored")]);
    } finally { mounted.destroy(); clearBanners(); }
  });

  for (const away of [true, false]) {
    test(`closing the book settles notes that were never read (${away ? "another scene open" : "same scene"})`, async () => {
      shell(); const r = noted(); const mounted = await mountProject(deps({ invoke: r.invoke }));
      try {
        await settle(); typeAt(mounted, 1, "ZZ"); await mounted.session!.flushPending(); await settle();
        if (away) await openScene(mounted, "scene-1");
        r.ctl.fail = false;
        expect(await mounted.prepareToLeave()).toBe(true); await mounted.session!.flushPending();
        expect([r.places(), r.ctl.conflicts]).toEqual([[[3, 8]], 0]);
      } finally { mounted.destroy(); clearBanners(); }
    });
  }

  for (const unread of [false, true]) test(`a comment sent while a restore runs waits for the restored text${unread ? ", the others being unread" : ""}`, async () => {
    shell(); const r = noted(); r.ctl.fail = unread; const restore = gate(); let made = 0;
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "comment_create") made++;
      if (cmd === "doc_restore") {
        const now = r.docs["scene-0"] = { body: body("restored"), rev: r.docs["scene-0"]!.rev + 1 }; await restore.wait; return { ...now };
      }
      if (cmd === "doc_version_body") return body("restored");
      return r.invoke(cmd, args);
    } }));
    try {
      await settle(); if (unread) { typeAt(mounted, 1, "Z"); await mounted.session!.flushPending(); await settle(); }
      mounted.editor.selectRange(1, 6); mounted.menuActions.addComment(); await settle(); type("#comments-compose", "second");
      mounted.menuActions.openHistory(); await settle(); await settle(); one(".history-restore").click(); await settle(); await settle();
      r.ctl.fail = false;
      one("#comments-add").click(); await settle(); await settle();
      expect([made, one<HTMLTextAreaElement>("#comments-compose").value]).toEqual([0, "second"]);
      expect(notice()).toContain("is being changed");
      restore.open(); await settle(); await settle(); await settle();
      typeAt(mounted, 1, "N"); await mounted.session!.flushPending();
      expect([r.ctl.conflicts, r.docs["scene-0"]!.body]).toEqual([0, body("Nrestored")]);
    } finally { mounted.destroy(); clearBanners(); }
  });

  test("a comment whose save a restore overtakes leaves the restored text alone", async () => {
    shell(); const r = noted(); const save = gate(); const restore = gate(); let hold = false;
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "doc_flush" && hold) { hold = false; const done = await r.invoke(cmd, args); await save.wait; return done; }
      if (cmd === "doc_restore") {
        const now = r.docs["scene-0"] = { body: body("restored"), rev: r.docs["scene-0"]!.rev + 1 }; await restore.wait; return { ...now };
      }
      if (cmd === "doc_version_body") return body("restored");
      return r.invoke(cmd, args);
    } }));
    try {
      await settle(); mounted.editor.selectRange(1, 6); mounted.menuActions.addComment(); await settle(); type("#comments-compose", "second");
      mounted.menuActions.openHistory(); await settle(); await settle(); const button = one(".history-restore");
      typeAt(mounted, 1, "Z"); hold = true; one("#comments-add").click(); await settle(); button.click(); await settle();
      r.ctl.fail = false; save.open(); await settle(); await settle(); restore.open(); await settle(); await settle(); await settle();
      typeAt(mounted, 1, "N"); await mounted.session!.flushPending();
      expect([r.ctl.conflicts, r.docs["scene-0"]!.body]).toEqual([0, body("Nrestored")]);
    } finally { mounted.destroy(); clearBanners(); }
  });

  for (const held of ["a leave the writer takes back", "a snapshot"] as const) {
    test(`a comment added during ${held} keeps the place its words moved to`, async () => {
      shell(); const r = noted(); r.ctl.fail = false; const create = gate(); const snapshot = gate(); let taken = false;
      const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
        if (cmd === "comment_create") { const made = await r.invoke(cmd, args); await create.wait; return made; }
        if (cmd === "snapshot_create") { taken = true; await snapshot.wait; return { id: 1, label: "before", documents: 2 }; }
        return r.invoke(cmd, args);
      } }));
      try {
        await settle(); mounted.editor.selectRange(7, 11); mounted.menuActions.addComment(); await settle();
        type("#comments-compose", "second"); one("#comments-add").click(); await settle();
        typeAt(mounted, 1, "ZZ"); await mounted.session!.flushPending();
        if (held === "a snapshot") {
          mounted.menuActions.openHistory(); await settle(); await settle(); type("#snapshot-name", "before"); one("#snapshot-take").click(); await settle(); await settle();
          expect(taken).toBe(true);
          create.open(); await settle(); await settle(); snapshot.open(); await settle(); await settle();
          await new Promise((done) => setTimeout(done, 350));
        } else {
          mounted.menuActions.openSynopsis(); await settle(); type("#synopsis-field", "draft");
          const staying = mounted.prepareToLeave(); await settle(); create.open(); await settle(); await settle();
          document.querySelectorAll<HTMLButtonElement>("dialog.upgrade-prompt button")[0]!.click(); expect(await staying).toBe(false);
        }
        await mounted.session!.flushPending(); await settle();
        expect([r.places(), r.ctl.conflicts]).toEqual([[[3, 8], [9, 13]], 0]);
      } finally { mounted.destroy(); clearBanners(); }
    });
  }

  /** Pen names and statistics, whose changes are answered when told to. */
  function departing(over: Partial<MountDeps> = {}) {
    const h = host({ cast: [], appearances: {} }); const sent: string[] = []; const answers: (() => void)[] = [];
    const held = new Set(["identity_save", "analytics_set_motivation", "cast_create"]);
    const view = { generation: 1, session_id: null, selected_category: null, custom_categories: [], tracking_on: true,
      structure: { parts: 0, chapters: 1, scenes: 1, revision_states: {}, revision_passes: 0, tasks_open: 0, tasks_done: 0, comments_open: 0, comments_resolved: 0 },
      report: { recording_enabled: false, metric_version: 1, motivation_since_ms: null, motivation_since_day: null, motivation_visible: false,
        forecast_goal_words: null, sessions: [], more_sessions: 0, source_definition: "", coverage_definition: "" } };
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (held.has(cmd)) { sent.push(cmd); await new Promise<void>((resolve) => { answers.push(resolve); }); }
      if (cmd.startsWith("identit")) return { identities: [], pinned: null, stale: false };
      if (cmd === "analytics_get") return structuredClone(view);
      if (cmd === "project_word_count") return 1;
      if (cmd === "analytics_set_motivation") return null;
      if (cmd === "cast_create") return { id: "m1", kind: "character", name: "Ilse", summary: "", fields: [], aliases: [] };
      if (cmd === "cast_deleted") return [];
      return h.invoke(cmd, args);
    };
    return { h, sent, answers, mount: () => mountProject(deps({ invoke, ...over })) };
  }
  const question = (): string => document.querySelector("dialog.upgrade-prompt p")?.textContent ?? "";
  const reply = (index: number): void => document.querySelectorAll<HTMLButtonElement>("dialog.upgrade-prompt button")[index]!.click();

  test("leaving asks about a pen name being written and keeps it beside other text", async () => {
    shell(); const mounted = await departing().mount();
    try {
      mounted.menuActions.openSynopsis(); await settle(); type("#synopsis-field", "what happens");
      mounted.menuActions.openIdentities(); await settle();
      one("#identity-new").click(); type("#identity-field-bio", "Born by the sea");
      expect(mounted.reviewPending()).toBe(true);
      const staying = mounted.prepareToLeave(); await settle();
      expect(question()).toContain("Pen names");
      reply(0);
      expect(await staying).toBe(false);
      expect(one<HTMLTextAreaElement>("#identity-field-bio").value).toBe("Born by the sea");
      const leaving = mounted.prepareToLeave(); await settle(); reply(1);
      expect(await leaving).toBe(true);
    } finally { mounted.destroy(); clearBanners(); }
  });

  test("leaving asks about a title typed in the header and waits for one being saved", async () => {
    shell(); let unsaved = true; let saving = false; let focused = 0; const ended = gate();
    const mounted = await departing({ titleDraft: () => ({ hasUnsaved: () => unsaved, saving: () => saving,
      settled: async () => { await ended.wait; saving = false; unsaved = false; }, focus: () => { focused += 1; } }) }).mount();
    try {
      expect(mounted.reviewPending()).toBe(true);
      const staying = mounted.prepareToLeave(); await settle(); reply(0);
      expect([await staying, focused]).toEqual([false, 1]);
      saving = true;
      let left: boolean | null = null; const leaving = mounted.prepareToLeave().then((answer) => { left = answer; }); await settle();
      expect([left, question()]).toEqual([null, ""]);
      ended.open(); await leaving;
      expect(left!).toBe(true);
    } finally { mounted.destroy(); clearBanners(); }
  });

  test("leaving waits for a pen name, a cast entry and a goal on their way", async () => {
    for (const start of [
      async (mounted: MountedProject) => { mounted.menuActions.openIdentities(); await settle(); one("#identity-new").click(); type("#identity-field-name", "Ada"); one("#identity-save").click(); },
      async (mounted: MountedProject) => { mounted.menuActions.openCast(); await settle(); document.getElementById("cast-new-toggle")?.click(); type("#cast-new-name", "Ilse"); one("#cast-new").click(); },
      async (mounted: MountedProject) => { mounted.menuActions.openAnalytics(); await settle(); type("#analytics-goal", "500"); one("#analytics-goal").dispatchEvent(new Event("change")); },
    ]) {
      shell(); const r = departing(); const mounted = await r.mount();
      try {
        await start(mounted); await settle();
        expect([r.sent.length, mounted.reviewPending()]).toEqual([1, true]);
        let left: boolean | null = null; const leaving = mounted.prepareToLeave().then((answer) => { left = answer; }); await settle();
        expect([left, question()]).toEqual([null, ""]);
        r.answers[0]!(); await leaving;
        expect(left!).toBe(true);
      } finally { mounted.destroy(); clearBanners(); tearDownShell(); }
    }
  });

  test("the comments panel drops a passage that a restore took out", async () => {
    shell(); const r = noted(); r.ctl.fail = false; const flush = gate(); let hold = true;
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "doc_flush" && hold) { hold = false; await flush.wait; }
      if (cmd === "doc_restore") {
        r.docs["scene-0"] = { body: body("restored"), rev: r.docs["scene-0"]!.rev + 1 };
        Object.assign(r.notes["scene-0"]![0]!, { anchor_from: 1, anchor_to: 1, orphaned: true }); return { ...r.docs["scene-0"] };
      }
      if (cmd === "doc_version_body") return body("restored");
      return r.invoke(cmd, args);
    } }));
    try {
      await settle(); typeAt(mounted, 1, "Z"); mounted.menuActions.openHistory(); await settle(); await settle();
      one(".history-restore").click(); await settle();
      mounted.menuActions.openComments(); await settle();
      const shown = (): string => one("#comments-list").innerHTML; const before = shown();
      flush.open(); await settle(); await settle(); await settle();
      expect(mounted.editor.serialize()).toBe(body("restored"));
      expect(shown() === before).toBe(false);
    } finally { mounted.destroy(); clearBanners(); }
  });

  test("the comments panel does not put back places from before a restore", async () => {
    shell(); const r = noted(); r.ctl.fail = false; const older = gate(); const newer = gate();
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "doc_restore") {
        r.docs["scene-0"] = { body: body("restored"), rev: r.docs["scene-0"]!.rev + 1 };
        Object.assign(r.notes["scene-0"]![0]!, { anchor_from: 1, anchor_to: 1 }); return { ...r.docs["scene-0"] };
      }
      if (cmd === "doc_version_body") return body("restored");
      return r.invoke(cmd, args);
    } }));
    try {
      await settle(); mounted.menuActions.openHistory(); await settle(); await settle();
      const restore = one(".history-restore"); r.ctl.hold = older.wait; mounted.menuActions.openComments(); await settle();
      r.ctl.hold = newer.wait; restore.click(); await settle(); await settle();
      older.open(); await settle(); newer.open(); await settle(); await settle();
      expect(mounted.editor.serialize()).toBe(body("restored"));
      expect(mounted.editor.commentAnchors()).toEqual([{ id: 42, from: 1, to: 1, resolved: false }]);
    } finally { mounted.destroy(); clearBanners(); }
  });

  test("notes given up during a restore that fails are read again", async () => {
    shell(); const r = noted(); const list = gate(); const restore = gate();
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "doc_restore") { await restore.wait; throw new Error("busy"); }
      if (cmd === "doc_version_body") return body("restored");
      return r.invoke(cmd, args);
    } }));
    try {
      await settle(); r.ctl.fail = false; r.ctl.hold = list.wait; typeAt(mounted, 1, "Z"); await mounted.session!.flushPending(); await settle();
      mounted.menuActions.openHistory(); await settle(); await settle(); one(".history-restore").click(); await settle(); await settle();
      r.ctl.hold = null; list.open(); await settle(); restore.open(); await settle(); await settle();
      await new Promise((done) => setTimeout(done, 350));
      expect(mounted.editor.commentAnchors()).toEqual([{ id: 42, from: 2, to: 7, resolved: false }]);
    } finally { mounted.destroy(); clearBanners(); }
  });

  test("leaving names the scenes whose notes cannot be placed and places the rest once", async () => {
    shell(); const r = noted(bible); r.notes["scene-1"] = [{ ...comment(43, "other"), item_id: "scene-1" }];
    const mounted = await mountProject(deps({ invoke: r.invoke }));
    const answer = async (at: number): Promise<void> => { await settle(); document.querySelectorAll<HTMLButtonElement>("dialog.upgrade-prompt button")[at]!.click(); };
    try {
      await settle(); expect(mounted.reviewPending()).toBe(false);
      for (const scene of ["scene-0", "scene-1"]) {
        await openScene(mounted, scene); typeAt(mounted, 1, "ZZ"); await mounted.session!.flushPending(); await settle();
      }
      await openScene(mounted, "timeline-0"); expect(mounted.reviewPending()).toBe(true);
      r.ctl.fail = "scene-0"; const staying = mounted.prepareToLeave(); await settle();
      const asked = one("dialog.upgrade-prompt p").textContent!;
      expect([asked.includes("Arrival"), asked.includes("Departure")]).toEqual([true, false]);
      await answer(0); expect(await staying).toBe(false);
      expect([r.places("scene-0"), r.places("scene-1")]).toEqual([[[1, 6]], [[3, 8]]]);
      // The scene behind the timeline is not moved a second time.
      await openScene(mounted, "scene-1"); await mounted.session!.flushPending(); await settle();
      expect([mounted.editor.commentAnchors()[0]?.from, r.places("scene-1")]).toEqual([3, [[3, 8]]]);
      const leaving = mounted.prepareToLeave(); await answer(1); expect(await leaving).toBe(true); mounted.cancelLeave();
      r.ctl.fail = false; expect(await mounted.prepareToLeave()).toBe(true);
      expect([r.places("scene-0"), r.ctl.conflicts]).toEqual([[[3, 8]], 0]);
    } finally { mounted.destroy(); clearBanners(); }
  });

  test("the comments panel over a timeline leaves the scene behind it alone", async () => {
    shell(); const r = noted(bible); const mounted = await mountProject(deps({ invoke: r.invoke }));
    try {
      await settle(); typeAt(mounted, 1, "ZZ"); await mounted.session!.flushPending(); await settle();
      await openScene(mounted, "timeline-0"); r.ctl.fail = false; mounted.menuActions.openComments(); await settle();
      await openScene(mounted, "scene-0"); await mounted.session!.flushPending(); await settle();
      expect(r.places()).toEqual([[3, 8]]);
    } finally { mounted.destroy(); clearBanners(); }
  });

  test("a timeline says nothing about the scene that was open before it", async () => {
    shell(); const r = noted(bible); r.ctl.fail = false; const mounted = await mountProject(deps({ invoke: r.invoke }));
    try {
      await settle(); mounted.menuActions.openComments(); await settle();
      const words = (): string => `${one("#word-count").getAttribute("aria-label")}|${one("#word-count-scene").hidden}`;
      expect(document.querySelectorAll(".comment-row")).toHaveLength(1);
      expect(words()).toContain("3 words in this scene");
      await openScene(mounted, "timeline-0"); await settle();
      expect(document.querySelectorAll(".comment-row")).toHaveLength(0);
      expect(words()).not.toContain("in this scene"); expect(words()).toEndWith("|true");
      await openScene(mounted, "scene-0"); await settle();
      expect(document.querySelectorAll(".comment-row")).toHaveLength(1);
      expect(words()).toContain("3 words in this scene"); expect(words()).toEndWith("|false");
    } finally { mounted.destroy(); clearBanners(); }
  });

  for (const documents of [0, 1]) test(`a book-wide replace is read again by open proposals, and its snapshot by History (${documents} changed)`, async () => {
    shell(); const r = reviewHost(); let reads = 0; let done = false;
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "review_state") reads++;
      if (cmd === "snapshot_list") return done ? [{ id: 1, label: "Before replacing", created_at: 0, documents: 2 }] : [];
      if (cmd === "project_replace") { done = true; return { replaced: documents, spanning: 0, documents, snapshot: { label: "Before replacing" } }; }
      return r.invoke(cmd, args);
    } }));
    const replace = async (): Promise<void> => {
      mounted.menuActions.openFind();
      one<HTMLInputElement>("#find-query").value = "alpha"; one<HTMLInputElement>("#find-replace").value = "omega";
      one("#find-replace-book").click(); one("#find-replace-book").click(); await settle(); await settle(); await settle();
    };
    try {
      await settle(); mounted.menuActions.openReviewProposals(); await settle(); await settle();
      const before = reads; await replace();
      expect(reads > before).toBe(documents > 0);
      done = false; mounted.menuActions.openHistory(); await settle(); await settle();
      expect(document.querySelectorAll(".snapshot-row")).toHaveLength(0);
      await replace();
      expect(document.querySelectorAll(".snapshot-row")).toHaveLength(1);
    } finally { mounted.destroy(); clearBanners(); }
  });

  for (const panel of ["openComments", "openHistory"] as const) test(`a book-wide replace shows in an open panel (${panel})`, async () => {
    shell(); const r = noted(); r.ctl.fail = false; let done = false;
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "snapshot_list") return done ? [{ id: 1, label: "Before replacing", created_at: 0, documents: 2 }] : [];
      if (cmd === "project_replace") {
        done = true; r.docs["scene-0"] = { body: body("omega beta gamma"), rev: 8 };
        Object.assign(r.notes["scene-0"]![0]!, { anchor_from: 1, anchor_to: 1 });
        return { replaced: 1, spanning: 0, documents: 1, snapshot: { label: "Before replacing" } };
      }
      return r.invoke(cmd, args);
    } }));
    try {
      await settle(); mounted.menuActions[panel](); await settle(); await settle();
      const shown = (): number => document.querySelectorAll(panel === "openComments" ? ".comment-row[data-orphaned]" : ".snapshot-row").length;
      expect(shown()).toBe(0);
      mounted.menuActions.openFind();
      one<HTMLInputElement>("#find-query").value = "alpha"; one<HTMLInputElement>("#find-replace").value = "omega";
      one("#find-replace-book").click(); one("#find-replace-book").click(); await settle(); await settle(); await settle();
      expect(shown()).toBe(1);
    } finally { mounted.destroy(); clearBanners(); }
  });

  test("panels closed over a timeline hand the keyboard to the timeline", async () => {
    shell(); const r = noted(bible); r.ctl.fail = false; const mounted = await mountProject(deps({ invoke: r.invoke }));
    try {
      await settle(); await openScene(mounted, "timeline-0"); await settle();
      const away = (): boolean => document.querySelector("#timeline-view")!.contains(document.activeElement);
      for (const [open, panel, key] of [["openComments", "#comments-panel", "Escape"], ["openHistory", "#history-panel", "F6"]] as const) {
        mounted.menuActions[open](); await settle(); one(panel).focus();
        expect(away()).toBe(false);
        one(panel).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        expect(away()).toBe(true);
      }
    } finally { mounted.destroy(); clearBanners(); }
  });

  test("a comment draft sent over a timeline leaves the scene behind it alone", async () => {
    shell(); const r = noted(bible); const mounted = await mountProject(deps({ invoke: r.invoke }));
    try {
      await settle(); mounted.editor.selectRange(1, 6); mounted.menuActions.addComment(); await settle(); type("#comments-compose", "second");
      typeAt(mounted, 1, "ZZ"); await mounted.session!.flushPending(); await settle();
      await openScene(mounted, "timeline-0"); r.ctl.fail = false; one("#comments-add").click(); await settle(); await settle();
      expect(notice()).toContain("no longer in the open scene");
      await openScene(mounted, "scene-0"); await mounted.session!.flushPending(); await settle();
      expect(r.places()).toEqual([[3, 8]]);
    } finally { mounted.destroy(); clearBanners(); }
  });

  test("leaving waits for a synopsis save and does not call it unsaved", async () => {
    shell(); const h = host(); const held = gate(); const sent: unknown[] = [];
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "synopsis_set") { await held.wait; sent.push(args); return null; }
      return h.invoke(cmd, args);
    } }));
    try {
      mounted.menuActions.openSynopsis(); await settle(); type("#synopsis-field", "one"); one("#synopsis-save").click();
      type("#synopsis-field", "two"); one("#synopsis-save").click();
      const leaving = mounted.prepareToLeave(); await settle(); held.open();
      expect(await leaving).toBe(true); expect(sent).toHaveLength(2);
    } finally { mounted.destroy(); clearBanners(); }
  });

  test("the later of two places asked for during a slow outline read opens", async () => {
    shell(); const h = host({ walks: [withNew(), withNew()] }); const held = gate(); let wait = false;
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "project_items" && wait) await held.wait;
      return h.invoke(cmd, args);
    } }));
    try {
      mounted.navigator.selectById("part-0"); wait = true; mounted.menuActions.removeOrRestore(); await settle(); await settle();
      await quickOpen(mounted, "Departure"); await quickOpen(mounted, "New");
      held.open(); await settle(); await settle(); await settle();
      expect([mounted.session!.activeDocId(), selected(mounted)]).toEqual(["scene-2", "scene-2"]);
    } finally { mounted.destroy(); clearBanners(); }
  });

  for (const reread of ["has not begun", "is still on its way", "failed once"] as const) {
    test(`a scene deleted while it loads does not open when the outline's read ${reread}`, async () => {
      shell(); const h = host({ walks: [binned(), binned("scene-1")] }); const load = gate(); const list = gate(); let deleted = false; let fail = false;
      const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
        if (cmd === "doc_load" && args?.itemId === "scene-1") await load.wait;
        if (cmd === "item_move" && reread === "has not begun") await list.wait;
        if (cmd === "project_items" && deleted && reread !== "has not begun") {
          if (fail) { fail = false; throw new Error("busy"); }
          await list.wait;
        }
        return h.invoke(cmd, args);
      } }));
      try {
        await openScene(mounted, "scene-1"); deleted = true; fail = reread === "failed once";
        mounted.menuActions.removeOrRestore(); await settle(); await settle();
        load.open(); await settle(); await settle(); list.open(); await settle(); await settle();
        expect(mounted.session!.activeDocId()).toBe("scene-0");
        expect(notice()).toContain("Departure is no longer in the book");
      } finally { mounted.destroy(); clearBanners(); }
    });
  }

  for (const act of ["nothing", "another row", "a field"] as const) {
    test(`a place looked up again respects ${act} chosen meanwhile`, async () => {
      shell(); const h = host({ walks: [walk(), walk()] }); const held = gate(); let wait = false; let fail = false;
      const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
        if (cmd === "project_items" && fail) { fail = false; throw new Error("busy"); }
        if (cmd === "project_items" && wait) await held.wait;
        return h.invoke(cmd, args);
      } }));
      try {
        mounted.menuActions.openSynopsis(); await settle();
        mounted.navigator.selectById("part-0"); fail = true; mounted.menuActions.removeOrRestore(); await settle(); await settle();
        wait = true; await quickOpen(mounted, "Departure");
        if (act === "another row") {
          const tree = document.querySelector<HTMLElement>('#nav [role="tree"]') ?? one("#nav");
          tree.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        }
        if (act === "a field") one("#synopsis-field").focus();
        held.open(); await settle(); await settle();
        expect(mounted.session!.activeDocId()).toBe(act === "another row" ? "scene-0" : "scene-1");
        if (act === "a field") expect(document.activeElement?.id).toBe("synopsis-field");
      } finally { mounted.destroy(); clearBanners(); }
    });
  }

  test("a count that fails for a scene back from the trash says nothing about the next one", async () => {
    shell(); const h = host(); const held = gate(); let back = false; let items = walk();
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "project_items") return items;
      if (cmd === "comment_list" && args?.itemId === "scene-0" && back) { await held.wait; throw new Error("busy"); }
      return h.invoke(cmd, args);
    } }));
    try {
      await settle(); mounted.navigator.selectById("scene-0"); items = binned("scene-0"); mounted.menuActions.removeOrRestore(); await settle(); await settle();
      back = true; items = walk(); mounted.menuActions.outlineUndo(); await settle(); await settle();
      await openScene(mounted, "scene-1"); clearBanners(); held.open(); await settle();
      expect([mounted.session!.activeDocId(), notice()]).toEqual(["scene-1", ""]);
    } finally { mounted.destroy(); clearBanners(); }
  });

  for (const act of ["nothing", "a caret", "another finding"] as const) {
    test(`a slow jump from a report gives way to ${act} chosen meanwhile`, async () => {
      shell(); const h = host({ bodies: { "scene-0": body("one one last last") } }); const held = gate(); let wait = false;
      const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
        if (cmd === "craft_watchlist_get" || cmd === "research_list" || cmd === "knowledge_links") return [];
        const answer = await h.invoke(cmd, args);
        if (cmd === "doc_load" && wait) { wait = act === "another finding"; await held.wait; }
        return answer;
      } }));
      try {
        mounted.menuActions.openCraftReports(); await settle(); await settle();
        pressIn("#craft-reports", "Run on saved text"); await new Promise((done) => setTimeout(done, 30)); await settle();
        const found = document.querySelectorAll<HTMLElement>(".craft-finding"); expect(found.length).toBe(2);
        wait = true; found[0]!.click(); await settle();
        if (act === "a caret") mounted.editor.restoreSelection(18, 18);
        if (act === "another finding") { found[1]!.click(); await settle(); await settle(); }
        held.open(); await settle(); await settle();
        const { from, to } = mounted.editor.selection();
        const at = { from, to };
        if (act === "nothing") expect(mounted.editor.textIn(from, to)).toContain("one");
        else if (act === "a caret") expect(at).toEqual({ from: 18, to: 18 });
        else expect(mounted.editor.textIn(from, to)).toContain("last");
        expect(one("#craft-status").textContent).not.toContain("changed");
      } finally { mounted.destroy(); clearBanners(); }
    });
  }

  test("the menu leaves a manuscript alone that a panel covers", async () => {
    const width = window.innerWidth; shell(); const h = host(); const mounted = await mountProject(deps({ invoke: h.invoke }));
    try {
      await settle(); typeAt(mounted, 1, "more "); const text = JSON.stringify(mounted.editor.serialize());
      reportSide("inspector", 2000); mounted.menuActions.undo();
      expect(JSON.stringify(mounted.editor.serialize())).toBe(text); expect(notice()).toContain("panel covers");
      reportSide("inspector", null);
      Object.assign(window, { innerWidth: 360 }); mounted.navigator.selectById("scene-1"); mounted.menuActions.openReference(); await settle();
      mounted.menuActions.undo(); expect(JSON.stringify(mounted.editor.serialize())).toBe(text);
      // The outline over one side and the reference over the other.
      const backdrop = document.createElement("button"); backdrop.id = "outline-backdrop"; document.body.append(backdrop);
      Object.assign(window, { innerWidth: 650 }); mounted.menuActions.undo(); backdrop.remove();
      expect(JSON.stringify(mounted.editor.serialize())).toBe(text);
      // Its source opens in front of the writer, not behind it.
      pressIn("#reference-rail", "Open source"); await settle(); expect(one("#reference-rail").hidden).toBe(false);
      Object.assign(window, { innerWidth: 360 }); mounted.navigator.selectById("scene-0"); mounted.menuActions.openReference(); await settle();
      pressIn("#reference-rail", "Open source"); await settle(); expect(one("#reference-rail").hidden).toBe(true);
      Object.assign(window, { innerWidth: 900 }); mounted.menuActions.undo();
      expect(JSON.stringify(mounted.editor.serialize())).not.toBe(text);
    } finally { Object.assign(window, { innerWidth: width }); reportSide("inspector", null); mounted.destroy(); clearBanners(); }
  });

  test("a finding keeps its selection when an earlier search result gives up", async () => {
    shell(); const h = host({ bodies: { "scene-0": body("one one last last") } }); const scene = gate(); const check = gate(); let wait = false;
    const hit = { item_id: "scene-1", title: "Departure", kind: "scene", snippet: "alpha", matches: 1, title_match: false, openable: true };
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "craft_watchlist_get" || cmd === "research_list" || cmd === "knowledge_links") return [];
      if (cmd === "project_find") return { results: [hit], total: 1, truncated: false, scanned: 2, skipped: 0 };
      const answer = await h.invoke(cmd, args);
      if (cmd === "doc_load" && wait) await (args!.itemId === "scene-1" ? scene : check).wait;
      return answer;
    } }));
    try {
      mounted.menuActions.openCraftReports(); await settle(); await settle();
      pressIn("#craft-reports", "Run on saved text"); await new Promise((done) => setTimeout(done, 30)); await settle();
      mounted.menuActions.openFind(); one<HTMLTextAreaElement>("#find-query").value = "alpha"; one("#find-run").click(); await settle(); await settle();
      mounted.editor.restoreSelection(1, 4); wait = true; one('#find-results [data-item-id="scene-1"]').click(); await settle();
      mounted.menuActions.openCraftReports(); await settle(); await settle();
      document.querySelectorAll<HTMLElement>(".craft-finding")[1]!.click(); await settle(); scene.open(); await settle(); await settle(); check.open(); await settle(); await settle(); await settle();
      const { from, to } = mounted.editor.selection(); expect(mounted.editor.textIn(from, to)).toContain("last");
    } finally { mounted.destroy(); clearBanners(); }
  });

  test("appearances saved from a closed panel leave the report out of date", async () => {
    shell(); const h = host({ bodies: { "scene-0": body("one one") } }); const landed = gate();
    const cast = [{ id: "m-ada", kind: "character", name: "Ada", summary: null, fields: [], aliases: [], picture_path: null, position: "0", rev: 1, deleted_at: null }];
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "craft_watchlist_get" || cmd === "research_list" || cmd === "knowledge_links") return [];
      if (cmd === "cast_list") return cast;
      if (cmd === "appearances_set") await landed.wait;
      return h.invoke(cmd, args);
    } }));
    try {
      mounted.menuActions.openCraftReports(); await settle(); await settle();
      pressIn("#craft-reports", "Run on saved text"); await new Promise((done) => setTimeout(done, 30)); await settle();
      expect(document.getElementById("craft-report-outdated")).toBeNull();
      mounted.menuActions.openAppearances(); await settle(); await settle();
      one<HTMLInputElement>("#appears-list input").checked = true; one("#appears-save").click();
      one("#appears-panel").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      mounted.menuActions.openCraftReports(); await settle(); await settle();
      landed.open(); await settle(); await settle();
      expect(document.getElementById("craft-report-outdated")).not.toBeNull();
    } finally { landed.open(); mounted.destroy(); clearBanners(); }
  });

  test("a finding pressed while a place is looked up again wins over that place", async () => {
    shell(); const h = host({ bodies: { "scene-0": body("one one last last") }, walks: [walk(), walk()] });
    const outline = gate(); const check = gate(); let wait = false; let fail = false;
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "craft_watchlist_get" || cmd === "research_list" || cmd === "knowledge_links") return [];
      if (cmd === "project_items" && fail) { fail = false; throw new Error("busy"); }
      if (cmd === "project_items" && wait) await outline.wait;
      const answer = await h.invoke(cmd, args);
      if (cmd === "doc_load" && wait && args!.itemId === "scene-0") await check.wait;
      return answer;
    } }));
    try {
      mounted.navigator.selectById("part-0"); fail = true; mounted.menuActions.removeOrRestore(); await settle(); await settle();
      mounted.menuActions.openCraftReports(); await settle(); await settle();
      pressIn("#craft-reports", "Run on saved text"); await new Promise((done) => setTimeout(done, 60)); await settle();
      wait = true; await quickOpen(mounted, "Departure"); await settle();
      [...document.querySelectorAll<HTMLElement>(".craft-finding")].find((row) => row.textContent!.includes("one"))!.click(); await settle();
      outline.open(); await settle(); await settle(); check.open(); await settle(); await settle(); await settle();
      expect(mounted.session!.activeDocId()).toBe("scene-0");
      const { from, to } = mounted.editor.selection(); expect(mounted.editor.textIn(from, to)).toContain("one");
    } finally { mounted.destroy(); clearBanners(); }
  });

  test("a finding pressed while another scene loads wins over that scene", async () => {
    shell(); const h = host({ bodies: { "scene-0": body("one one last last") } });
    const scene = gate(); const check = gate(); let wait = false;
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "craft_watchlist_get" || cmd === "research_list" || cmd === "knowledge_links") return [];
      const answer = await h.invoke(cmd, args);
      if (cmd === "doc_load" && wait) await (args!.itemId === "scene-1" ? scene : check).wait;
      return answer;
    } }));
    try {
      mounted.menuActions.openCraftReports(); await settle(); await settle();
      pressIn("#craft-reports", "Run on saved text"); await new Promise((done) => setTimeout(done, 30)); await settle();
      wait = true; await quickOpen(mounted, "Departure"); await settle();
      document.querySelector<HTMLElement>(".craft-finding")!.click(); await settle();
      scene.open(); await settle(); await settle(); check.open(); await settle(); await settle(); await settle();
      expect(mounted.session!.activeDocId()).toBe("scene-0");
      const { from, to } = mounted.editor.selection(); expect(mounted.editor.textIn(from, to)).toContain("one");
    } finally { mounted.destroy(); clearBanners(); }
  });

  test("the chrome does not fade under an outline lying over the page", async () => {
    shell(); const backdrop = document.createElement("button"); backdrop.id = "outline-backdrop"; document.body.append(backdrop);
    const mounted = await mountProject(deps({ invoke: host().invoke }));
    const enter = async (): Promise<void> => { document.documentElement.setAttribute("data-focus", "paragraph"); await settle(); };
    try {
      await enter(); expect(document.body.classList.contains("chrome-hidden")).toBe(false);
      document.documentElement.removeAttribute("data-focus"); await settle(); backdrop.hidden = true;
      await enter(); expect(document.body.classList.contains("chrome-hidden")).toBe(true);
    } finally { document.documentElement.removeAttribute("data-focus"); mounted.destroy(); backdrop.remove(); clearBanners(); }
  });

  test("the saved book is not searched while the text cannot be saved", async () => {
    shell(); const h = host({ reject: ["doc_flush"] }); const mounted = await mountProject(deps({ invoke: h.invoke }));
    try {
      await settle(); typeAt(mounted, 1, "more "); mounted.menuActions.openFind();
      one<HTMLTextAreaElement>("#find-query").value = "more"; one("#find-run").click(); await settle(); await settle();
      expect(h.of("project_find")).toHaveLength(0); expect(notice()).toContain("the book was not searched");
    } finally { mounted.destroy(); clearBanners(); }
  });

  test("figures are not exported or shown while the text cannot be saved", async () => {
    shell(); const h = host({ reject: ["doc_flush"] }); const mounted = await mountProject(deps({ invoke: h.invoke }));
    try {
      await settle(); typeAt(mounted, 1, "more "); mounted.menuActions.openStatistics(); await settle(); await settle();
      expect(one("#stats-status").textContent).toContain("could not be saved");
      const json = [...document.querySelectorAll<HTMLButtonElement>("#stats-panel button")].find((entry) => entry.textContent?.includes("JSON"))!;
      json.click(); await settle(); await settle();
      expect(h.of("statistics_export_as")).toHaveLength(0); expect(notice()).toContain("could not be saved");
    } finally { mounted.destroy(); clearBanners(); }
  });

  test("today's words are read again once the date has changed", async () => {
    shell(); const h = host(); const mounted = await mountProject(deps({ invoke: h.invoke }));
    try {
      await settle(); const before = h.of("project_progress").length;
      window.dispatchEvent(new Event("focus")); await settle(); expect(h.of("project_progress")).toHaveLength(before);
      const tomorrow = new Date(Date.now() + 86_400_000); setSystemTime(tomorrow); window.dispatchEvent(new Event("focus")); await settle();
      expect(h.of("project_progress")).toHaveLength(before + 1);
      expect(h.of("project_progress").at(-1)!.args).toEqual({ today: localDate(tomorrow) });
      mounted.menuActions.openStatistics(); await settle(); await settle();
      const asked = h.of("writing_time_today").length;
      setSystemTime(new Date(tomorrow.getTime() + 86_400_000)); window.dispatchEvent(new Event("focus")); await settle(); await settle();
      expect(h.of("writing_time_today").length).toBeGreaterThan(asked);
    } finally { setSystemTime(); mounted.destroy(); }
  });

  test("an automatic preview is made again when a scene is deleted", async () => {
    shell(); localStorage.setItem(RAIL_AUTO_KEY, "1"); const h = host({ walks: [walk(), binned("scene-1")] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    try {
      await settle(); mounted.menuActions.openEpubPreview(); await settle(); await settle(); const before = h.of("epub_preview").length;
      expect(before).toBe(1);
      mounted.navigator.selectById("scene-1"); mounted.menuActions.removeOrRestore(); await settle(); await settle();
      await new Promise((done) => setTimeout(done, 3100));
      expect(h.of("epub_preview")).toHaveLength(2);
    } finally { mounted.destroy(); localStorage.removeItem(RAIL_AUTO_KEY); clearBanners(); }
  });

  test("an automatic preview is made again when endnotes are numbered another way", async () => {
    shell(); localStorage.setItem(RAIL_AUTO_KEY, "1"); const h = host();
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => cmd === "endnote_numbering_set" ? null : h.invoke(cmd, args) })); let timers: ReturnType<typeof jest.spyOn> | undefined;
    try {
      await settle(); mounted.menuActions.openEpubPreview(); await settle(); await settle();
      timers = jest.spyOn(globalThis, "setTimeout");
      mounted.menuActions.setEndnoteNumbering("chapter"); await settle();
      expect(timers.mock.calls.filter((call: unknown[]) => call[1] === IDLE_REFRESH_MS)).not.toHaveLength(0);
    } finally { timers?.mockRestore(); mounted.destroy(); localStorage.removeItem(RAIL_AUTO_KEY); clearBanners(); }
  });

  test("a list that fails after another scene opened says nothing about that one", async () => {
    shell(); const r = noted(); r.ctl.fail = false; const held = gate();
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "comment_list" && args?.itemId === "scene-0") { await held.wait; throw new Error("busy"); }
      return r.invoke(cmd, args);
    } }));
    try { await openScene(mounted, "scene-1"); held.open(); await settle(); expect(notice()).toBe(""); }
    finally { mounted.destroy(); clearBanners(); }
  });

  test("a new scene taken back while it loads is not opened", async () => {
    shell(); const gone = [...withNew().slice(0, -1), ...binned().slice(-1), { ...withNew().at(-1)!, parent_id: "bin", depth: 1 }];
    const h = host({ walks: [walk(), withNew(), gone] }); const held = gate();
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "doc_load" && args?.itemId === "scene-2") await held.wait;
      return h.invoke(cmd, args);
    } }));
    try {
      mounted.menuActions.create("scene"); await settle(); mounted.menuActions.outlineUndo(); await settle(); await settle();
      held.open(); await settle(); await settle();
      expect(mounted.session!.activeDocId()).toBe("scene-0");
    } finally { mounted.destroy(); clearBanners(); }
  });

  test("a place is looked up again when the outline missed a change", async () => {
    shell(); const h = host({ walks: [walk(), binned("scene-1")] }); let fail = false;
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "project_items" && fail) { fail = false; throw new Error("busy"); }
      return h.invoke(cmd, args);
    } }));
    try {
      mounted.navigator.selectById("scene-1"); fail = true; mounted.menuActions.removeOrRestore(); await settle(); await settle();
      mounted.menuActions.openQuickOpen(); await settle();
      const query = one<HTMLInputElement>("#quick-open-query"); query.value = "Departure"; query.dispatchEvent(new Event("input"));
      query.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await settle(); await settle();
      expect(mounted.session!.activeDocId()).toBe("scene-0");
    } finally { mounted.destroy(); clearBanners(); }
  });

  for (const act of ["nothing", "a caret", "a finding in the open scene", "another scene"] as const) {
    test(`a jump to another scene gives way to ${act} chosen while it loads`, async () => {
      shell(); const h = host({ bodies: { "scene-0": body("one one last last"), "scene-1": body("two two") },
        walks: [[...walk(), { ...walk()[3]!, id: "scene-2", title: "Return", position: "0002" }]] });
      const held = gate(); const second = gate(); let loads = 0; let found: HTMLElement[] = [];
      const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
        if (cmd === "craft_watchlist_get" || cmd === "research_list" || cmd === "knowledge_links") return [];
        const answer = await h.invoke(cmd, args);
        // The first load checks the revision, the second is the one shown.
        if (cmd === "doc_load" && loads > 0 && args!.itemId === "scene-1" && --loads === 0) await held.wait;
        if (cmd === "doc_load" && act === "a finding in the open scene" && args!.itemId === "scene-0" && found.length > 0) await second.wait;
        return answer;
      } }));
      try {
        mounted.menuActions.openCraftReports(); await settle(); await settle();
        const scope = one<HTMLSelectElement>("#craft-reports select"); scope.value = "book";
        pressIn("#craft-reports", "Run on saved text"); await new Promise((done) => setTimeout(done, 60)); await settle();
        found = [...document.querySelectorAll<HTMLElement>(".craft-finding")];
        const there = found.find((row) => row.textContent!.includes("two"))!;
        loads = 2; there.click(); await settle(); await settle(); expect(loads).toBe(0);
        if (act === "a caret") mounted.editor.restoreSelection(7, 7);
        if (act === "a finding in the open scene") { found[1]!.click(); await settle(); await settle(); }
        if (act === "another scene") { mounted.navigator.selectById("scene-2"); mounted.navigator.activate(); await settle(); }
        held.open(); await settle(); await settle(); second.open(); await settle(); await settle();
        expect(mounted.session!.activeDocId()).toBe(act === "nothing" ? "scene-1" : act === "another scene" ? "scene-2" : "scene-0");
        const { from, to } = mounted.editor.selection();
        if (act === "nothing") expect(mounted.editor.textIn(from, to)).toContain("two");
        if (act === "a caret") expect({ from, to }).toEqual({ from: 7, to: 7 });
        if (act === "a finding in the open scene") expect(mounted.editor.textIn(from, to)).toContain("last");
        expect(one("#craft-status").textContent).not.toContain("changed");
      } finally { mounted.destroy(); clearBanners(); }
    });
  }
  test("a jump that has to read the outline again gives way to a caret placed meanwhile", async () => {
    shell(); const h = host({ bodies: { "scene-0": body("one one last last") }, walks: [walk(), walk()] }); const held = gate(); let wait = false; let fail = false;
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "craft_watchlist_get" || cmd === "research_list" || cmd === "knowledge_links") return [];
      if (cmd === "project_items" && fail) { fail = false; throw new Error("busy"); }
      if (cmd === "project_items" && wait) await held.wait;
      return h.invoke(cmd, args);
    } }));
    try {
      mounted.navigator.selectById("scene-1"); fail = true; mounted.menuActions.removeOrRestore(); await settle(); await settle();
      mounted.menuActions.openCraftReports(); await settle(); await settle();
      pressIn("#craft-reports", "Run on saved text"); await new Promise((done) => setTimeout(done, 30)); await settle();
      wait = true; document.querySelector<HTMLElement>(".craft-finding")!.click(); await settle(); await settle();
      mounted.editor.restoreSelection(18, 18);
      held.open(); await settle(); await settle(); await settle();
      const { from, to } = mounted.editor.selection(); expect({ from, to }).toEqual({ from: 18, to: 18 });
    } finally { mounted.destroy(); clearBanners(); }
  });
  for (const act of ["typing in a panel", "choosing a part"] as const) {
    test(`a slow new scene does not interrupt ${act}`, async () => {
      shell(); const h = host({ walks: [walk(), withNew()] }); const held = gate();
      const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
        if (cmd === "item_create") await held.wait;
        return h.invoke(cmd, args);
      } }));
      try {
        mounted.menuActions.create("scene"); await settle();
        if (act === "typing in a panel") { mounted.menuActions.openSynopsis(); await settle(); one("#synopsis-field").focus(); }
        else {
          mounted.menuActions.openQuickOpen(); await settle();
          const query = one<HTMLInputElement>("#quick-open-query"); query.value = "Part One"; query.dispatchEvent(new Event("input"));
          query.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await settle();
        }
        held.open(); await settle(); await settle();
        if (act === "typing in a panel") expect(document.activeElement?.id).toBe("synopsis-field");
        else expect(selected(mounted)).toBe("part-0");
      } finally { mounted.destroy(); clearBanners(); }
    });
  }

  test("an unsaved synopsis outlives another panel and holds the book open", async () => {
    shell(); const mounted = await mountProject(deps({ invoke: host().invoke }));
    try {
      mounted.menuActions.openSynopsis(); await settle(); type("#synopsis-field", "She leaves.");
      mounted.menuActions.openComments(); await settle();
      expect(one("#synopsis-panel").hidden).toBe(true);
      expect(mounted.reviewPending()).toBe(true);
      mounted.navigator.selectById("scene-0"); mounted.menuActions.openSynopsis(); await settle();
      expect(one<HTMLTextAreaElement>("#synopsis-field").value).toBe("She leaves.");
    } finally { mounted.destroy(); }
  });

  test("unsaved appearances outlive another panel and hold the book open until they land", async () => {
    shell(); const h = host(); const held = gate();
    const cast = [{ id: "m-ada", kind: "character", name: "Ada", summary: null, fields: [], aliases: [], picture_path: null, position: "0", rev: 1, deleted_at: null }];
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "cast_list") return cast;
      if (cmd === "appearances_set") await held.wait;
      return h.invoke(cmd, args);
    } }));
    try {
      mounted.menuActions.openAppearances(); await settle(); await settle();
      one<HTMLInputElement>("#appears-list input").checked = true;
      mounted.menuActions.openComments(); await settle();
      expect(one("#appears-panel").hidden).toBe(true);
      const asked = mounted.prepareToLeave(); await settle();
      expect(one("dialog.upgrade-prompt p").textContent).toContain("Who appears here");
      expect(one("#appears-panel").hasAttribute("inert")).toBe(true);
      document.querySelectorAll<HTMLButtonElement>("dialog.upgrade-prompt button")[0]!.click(); expect(await asked).toBe(false); await settle();
      expect(one("#appears-panel").hidden).toBe(false);
      expect(one<HTMLInputElement>("#appears-list input").checked).toBe(true);
      one("#appears-save").click();
      const leaving = mounted.prepareToLeave(); await settle(); held.open();
      expect(await leaving).toBe(true);
      expect(h.of("appearances_set")).toHaveLength(1);
    } finally { held.open(); mounted.destroy(); clearBanners(); }
  });

  test("a cast change that lands after the panel closed still reaches the page", async () => {
    shell(); const h = host({ cast: [{ id: "m1", kind: "character", name: "Mara", summary: "", fields: [], aliases: [], picture: "none" }] }); const held = gate();
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "cast_set") { await held.wait; return { id: "m1", ...args, picture: "none" }; }
      if (cmd === "cast_picture_view") return { state: "none", data_uri: null };
      if (cmd === "cast_deleted") return [];
      return h.invoke(cmd, args);
    } }));
    try {
      mounted.menuActions.openCast(); await settle(); one(".cast-entry").click(); await settle();
      one("#cast-edit").click(); type("#cast-name", "Maren"); one("#cast-save").click(); await settle();
      one("#cast-panel .panel-close").click(); await settle();
      const reads = h.of("cast_list").length; const marks = h.of("appearances_list").length;
      held.open(); await settle();
      expect(h.of("cast_list").length).toBeGreaterThan(reads);
      expect(h.of("appearances_list").length).toBeGreaterThan(marks);
    } finally { mounted.destroy(); }
  });

  test("focus mode leaves a header panel that has the keyboard on screen", async () => {
    shell(); const bar = document.createElement("div"); bar.id = "project-bar"; document.body.append(bar);
    bar.append(one("#quick-open-controls"));
    const mounted = await mountProject(deps({ invoke: host().invoke }));
    try {
      mounted.menuActions.openQuickOpen(); await settle(); one("#quick-open-query").focus();
      document.documentElement.setAttribute("data-focus", "paragraph"); await settle();
      expect(document.body.classList.contains("chrome-hidden")).toBe(false);
      document.documentElement.removeAttribute("data-focus"); await settle();
      mounted.editor.focus(); document.documentElement.setAttribute("data-focus", "paragraph"); await settle();
      expect(document.body.classList.contains("chrome-hidden")).toBe(true);
    } finally { document.documentElement.removeAttribute("data-focus"); mounted.destroy(); bar.remove(); }
  });

  test("the watchlist cannot be changed before it has been read", async () => {
    shell(); const h = host(); const held = gate(); let terms = [{ text: "saved term", mode: "literal" }];
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "research_list" || cmd === "knowledge_links") return [];
      if (cmd === "craft_watchlist_get") { await held.wait; return terms; }
      if (cmd === "craft_watchlist_set") { terms = args?.terms as typeof terms; return null; }
      return h.invoke(cmd, args);
    } }));
    try {
      mounted.menuActions.openCraftReports(); await settle(); type("#craft-watch-text", "second");
      const add = [...document.querySelectorAll("button")].find((entry) => entry.textContent === "Add to watchlist")!;
      add.click(); await settle();
      expect(terms).toHaveLength(1);
      held.open(); await settle(); add.click(); await settle();
      expect(terms.map((term) => term.text)).toEqual(["saved term", "second"]);
    } finally { mounted.destroy(); }
  });

  test("applying a returned review settles an open endnote draft first", async () => {
    shell(); const r = reviewHost(); let applied = 0;
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "review_return_preview") return returnedPreview;
      if (cmd === "review_return_apply") { applied++; r.docs.set("scene-0", body("accepted")); return { item_id: "scene-0", doc_rev: 8, body: body("accepted") }; }
      return r.invoke(cmd, args);
    } }));
    try {
      await openTransport(mounted); one("#review-transport-start-return").click(); await settle(); chooseReturnAuthors();
      mounted.menuActions.editEndnote(); type("#endnote-body", "draft");
      one("#review-transport-apply").click(); await settle();
      expect(applied).toBe(0);
      pressIn("#endnote-editor", "Discard"); await settle(); await settle();
      expect(applied).toBe(1);
      expect(mounted.editor.serialize()).toBe(body("accepted"));
    } finally { mounted.destroy(); }
  });

  test("an untouched proposal draft starts again from the current scene", async () => {
    shell(); const r = reviewHost();
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      const answer = await r.invoke(cmd, args);
      if (cmd === "review_state" && r.docs.get("scene-0") === body("accepted")) (answer as { document: { rev: number } }).document.rev = 8;
      return answer;
    } }));
    try {
      mounted.menuActions.openReviewProposals(); await settle();
      const author = one<HTMLSelectElement>("#review-author"); author.value = "3"; author.dispatchEvent(new Event("change"));
      const view = (at: number): void => { document.querySelectorAll<HTMLButtonElement>("#review-views button")[at]!.click(); };
      view(1); await settle(); view(0);
      one('[data-group="7"]').click(); await settle(); one('[data-hunk="10"]').click(); one('[data-decision="accept"]').click();
      await settle(); await settle(); view(1); await settle();
      expect(one("#review-draft-editor .ProseMirror").textContent).toBe("accepted");
    } finally { mounted.destroy(); }
  });

  for (const [what, note] of [["an endnote", true], ["a blank paragraph", false]] as const) {
    test(`a copied passage with ${what} pastes whole`, async () => {
      shell(); const mounted = await mountProject(deps({ invoke: host().invoke }));
      try {
        mounted.editor.restoreSelection(3, 3);
        if (note) {
          mounted.menuActions.editEndnote(); type("#endnote-body", "my note"); pressIn("#endnote-editor", "Save"); await settle();
        } else { mounted.editor.splitParagraph(); mounted.editor.splitParagraph(); }
        const end = note ? 7 : 10; mounted.editor.selectRange(1, end);
        const copied: Record<string, string> = {};
        const clip = { clearData: () => undefined, setData: (kind: string, text: string) => { copied[kind] = text; },
          getData: (kind: string) => copied[kind] ?? "", types: ["text/plain", "text/html"], files: [] };
        const send = (kind: string): void => {
          const event = new Event(kind, { bubbles: true, cancelable: true });
          Object.defineProperty(event, "clipboardData", { value: clip }); one("#editor .ProseMirror").dispatchEvent(event);
        };
        send("copy"); mounted.editor.restoreSelection(end, end); send("paste"); await settle();
        const saved = mounted.editor.serialize();
        if (note) {
          expect(saved.match(/my note/g)).toHaveLength(2);
          expect(new Set([...saved.matchAll(/"id":"([^"]+)"/g)].map((found) => found[1])).size).toBe(2);
          // Pasting over a note would delete it, and that stays refused.
          mounted.editor.selectRange(1, end); send("paste"); await settle();
          expect(mounted.editor.serialize()).toBe(saved);
        } else expect((JSON.parse(saved) as { content: unknown[] }).content).toHaveLength(5);
      } finally { mounted.destroy(); }
    });
  }

  test("returned accept installs only host prose and waits for remapped comments", async () => {
    shell(); const r = reviewHost(); const calls: Call[] = [];
    let releaseComments = (): void => undefined;
    const commentsReady = new Promise<void>((resolve) => { releaseComments = resolve; });
    let commentReads = 0;
    const invoke: Host["invoke"] = async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "review_return_preview") return returnedPreview;
      if (cmd === "review_return_apply") { r.docs.set("scene-0", body("accepted")); return { item_id: "scene-0", doc_rev: 8, body: body("accepted") }; }
      if (cmd === "comment_list" && ++commentReads > 1) { await commentsReady; return []; }
      return r.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke, generation: 19 }));
    try {
      await openTransport(mounted);
      document.querySelector<HTMLButtonElement>("#review-transport-start-return")!.click(); await settle();
      chooseReturnAuthors();
      document.querySelector<HTMLButtonElement>("#review-transport-apply")!.click(); await settle();
      expect(calls.find((call) => call.cmd === "review_return_preview")?.args).toEqual({ generation: 19, itemId: "scene-0" });
      expect(calls.find((call) => call.cmd === "review_return_apply")?.args).toEqual({ request: {
        token: "opaque-return", deciding_actor: { kind: "existing", id: 3 },
        sources: [{ source_name: "Word Writer", choice: { kind: "existing", id: 3 } }],
      } });
      expect(mounted.editor.serialize()).toBe(body("accepted"));
      const before = mounted.editor.serialize(); mounted.editor.typeChar("x");
      expect(mounted.editor.serialize()).toBe(before);
      expect(mounted.reviewPending()).toBe(true);
      releaseComments(); await settle(); await settle();
      mounted.editor.typeChar("y"); await mounted.session!.flushPending();
      expect(r.h.flushed().at(-1)?.base_rev).toBe(8);
    } finally { releaseComments(); mounted.destroy(); }
  });

  test("a committed return with failed view reconciliation clears pending status but keeps the editor frozen", async () => {
    shell(); const r = reviewHost();
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "review_return_preview") return returnedPreview;
      if (cmd === "review_return_apply") {
        r.docs.set("scene-0", body("accepted"));
        return { item_id: "scene-0", doc_rev: 8, body: "invalid body" };
      }
      return r.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    try {
      await openTransport(mounted);
      document.querySelector<HTMLButtonElement>("#review-transport-start-return")!.click(); await settle();
      chooseReturnAuthors();
      document.querySelector<HTMLButtonElement>("#review-transport-apply")!.click(); await settle(); await settle();
      expect(mounted.reviewPending()).toBe(false);
      expect(document.querySelector<HTMLButtonElement>("#review-transport-apply")).toBeNull();
      const before = mounted.editor.serialize(); mounted.editor.typeChar("x");
      expect(mounted.editor.serialize()).toBe(before);
      expect(await mounted.prepareToLeave()).toBe(true);
      mounted.cancelLeave();
      mounted.editor.typeChar("y");
      expect(mounted.editor.serialize()).toBe(before);
    } finally { mounted.destroy(); }
  });

  test("return for a captured background scene leaves the active editor alone", async () => {
    shell(); const r = reviewHost(); const calls: Call[] = [];
    const invoke: Host["invoke"] = async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "review_return_preview") return returnedPreview;
      if (cmd === "review_return_apply") { r.docs.set("scene-0", body("accepted")); return { item_id: "scene-0", doc_rev: 8, body: body("accepted") }; }
      return r.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    try {
      await openTransport(mounted);
      expect(await mounted.session!.switchTo("scene-1")).toBe("switched");
      const before = mounted.editor.serialize();
      document.querySelector<HTMLButtonElement>("#review-transport-start-return")!.click(); await settle();
      chooseReturnAuthors(); document.querySelector<HTMLButtonElement>("#review-transport-apply")!.click(); await settle(); await settle();
      expect(calls.find((call) => call.cmd === "review_return_preview")?.args?.itemId).toBe("scene-0");
      expect(mounted.session!.activeDocId()).toBe("scene-1");
      expect(mounted.editor.serialize()).toBe(before);
      expect(r.docs.get("scene-0")).toBe(body("accepted"));
    } finally { mounted.destroy(); }
  });

  test("prepared return protects departure until explicit discard cancels its token", async () => {
    shell(); const r = reviewHost(); const calls: Call[] = [];
    const invoke: Host["invoke"] = async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "review_return_preview") return returnedPreview;
      if (cmd === "review_transport_cancel") return null;
      return r.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    try {
      await openTransport(mounted);
      document.querySelector<HTMLButtonElement>("#review-transport-start-return")!.click(); await settle();
      const keep = mounted.prepareToLeave();
      document.querySelector<HTMLButtonElement>("#review-leave button:first-of-type")!.click();
      expect(await keep).toBe(false);
      expect(mounted.reviewPending()).toBe(true);
      const leave = mounted.prepareToLeave();
      document.querySelector<HTMLButtonElement>("#review-leave button:last-of-type")!.click();
      expect(await leave).toBe(true);
      expect(calls.find((call) => call.cmd === "review_transport_cancel")?.args).toEqual({ token: "opaque-return" });
      mounted.cancelLeave();
    } finally { mounted.destroy(); }
  });

  test("privacy invalidation removes a prepared return before unlock", async () => {
    shell(); const r = reviewHost(); const calls: Call[] = [];
    const invoke: Host["invoke"] = async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "review_return_preview") return returnedPreview;
      if (cmd === "review_transport_cancel") return null;
      return r.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    try {
      await openTransport(mounted);
      document.querySelector<HTMLButtonElement>("#review-transport-start-return")!.click(); await settle();
      expect(document.querySelector<HTMLButtonElement>("#review-transport-apply")).not.toBeNull();
      mounted.reviewPrivacyChanged(); await settle();
      expect(document.querySelector<HTMLButtonElement>("#review-transport-apply")).toBeNull();
      expect(calls.find((call) => call.cmd === "review_transport_cancel")?.args).toEqual({ token: "opaque-return" });
      expect(mounted.reviewPending()).toBe(false);
    } finally { mounted.destroy(); }
  });

  test("export preview drains the captured scene before asking the host and passes no path", async () => {
    shell(); const r = reviewHost(); const calls: Call[] = [];
    const invoke: Host["invoke"] = async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "review_export_preview") return { token: "opaque-export", item_id: "scene-0", scene_title: "Arrival",
        doc_rev: 8, authors: ["Mara"], messages: [{ author_name: "Mara", body: "Discussion" }] };
      if (cmd === "review_transport_cancel") return null;
      return r.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    try {
      await openTransport(mounted);
      mounted.editor.typeChar("x");
      document.querySelector<HTMLButtonElement>("#review-transport-start-export")!.click(); await settle(); await settle();
      const flushed = calls.findIndex((call) => call.cmd === "doc_flush");
      const preview = calls.findIndex((call) => call.cmd === "review_export_preview");
      expect(flushed).toBeGreaterThan(-1);
      expect(preview).toBeGreaterThan(flushed);
      expect(calls[preview]?.args).toEqual({ generation: 1, itemId: "scene-0" });
      expect(document.querySelector<HTMLElement>("#review-transport-preview")?.textContent).toContain("Discussion");
      mounted.reviewPrivacyChanged(); await settle();
    } finally { mounted.destroy(); }
  });

  test("the native return picker blocks scene opening and departure until it resolves", async () => {
    shell(); const r = reviewHost();
    let release = (): void => undefined;
    const picker = new Promise<void>((resolve) => { release = resolve; });
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "review_return_preview") { await picker; return null; }
      return r.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    try {
      await openTransport(mounted);
      document.querySelector<HTMLButtonElement>("#review-transport-start-return")!.click(); await settle();
      expect(mounted.reviewPending()).toBe(true);
      expect(await mounted.prepareToLeave()).toBe(false);
      mounted.navigator.selectById("scene-1"); mounted.navigator.activate(); await settle();
      expect(mounted.session!.activeDocId()).toBe("scene-0");
      const before = mounted.editor.serialize(); mounted.editor.typeChar("x");
      expect(mounted.editor.serialize()).toBe(before);
      release(); await settle(); await settle();
      expect(mounted.reviewPending()).toBe(false);
    } finally { release(); mounted.destroy(); }
  });
  for (const command of ["review_state", "review_decide", "review_return_preview"] as const) {
    test(`History cannot steal ownership from pending ${command}`, async () => {
      shell(); const r = reviewHost(); const calls: Call[] = [];
      let release = (): void => undefined;
      const reply = new Promise<void>((resolve) => { release = resolve; });
      let entered = (): void => undefined;
      const entry = new Promise<void>((resolve) => { entered = resolve; });
      const invoke: Host["invoke"] = async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === command) { entered(); await reply; if (cmd === "review_return_preview") return null; }
        if (cmd === "doc_versions") return [{ id: 3, created_at: 0, words: 1, snapshot_label: null, snapshot_id: null }];
        return r.invoke(cmd, args);
      };
      const mounted = await mountProject(deps({ invoke }));
      try {
        if (command === "review_return_preview") {
          await openTransport(mounted);
          document.querySelector<HTMLButtonElement>("#review-transport-start-return")!.click();
        } else {
          mounted.menuActions.openReviewProposals(); await settle();
          if (command === "review_decide") await selectDecision();
        }
        await entry;
        mounted.menuActions.openHistory(); await settle(); await settle();
        document.querySelector<HTMLButtonElement>(".history-restore")!.click(); await settle();
        expect(calls.filter((call) => call.cmd === "doc_restore")).toHaveLength(0);
        const before = mounted.editor.serialize(); mounted.editor.typeChar("x");
        expect(mounted.editor.serialize()).toBe(before);
        expect(await mounted.prepareToLeave()).toBe(false); mounted.cancelLeave();
        mounted.editor.typeChar("y"); expect(mounted.editor.serialize()).toBe(before);
        release(); await settle(); await settle();
      } finally { release(); mounted.destroy(); }
    });
  }
});

afterEach(() => {
  tearDownShell();
  document.body.replaceChildren();
});

describe("mountProject store path", () => {
  test.each([["Bible", "Reference notes", "Add to reference notes"], ["Research archive", "Research archive", "Add to Research archive"]])("the mounted nonfiction book displays %s without renaming it", async (title, displayed, creationLabel) => {
    shell();
    const items: ProjectItem[] = [...walk(),
      { id: "reference", parent_id: null, type: "bible", title, position: "0001", rev: 1, state: null, depth: 0 },
    ];
    const h = host({ preset: "nonfiction", items });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    try {
      expect(mounted.preset).toBe("nonfiction");
      expect(document.getElementById("nav")?.textContent).toContain(displayed);
      expect(document.getElementById("bible-create")?.getAttribute("aria-label")).toBe("Add to reference notes");
      mounted.menuActions.openCreation();
      expect(document.body.textContent).toContain(creationLabel);
      expect(document.querySelector(".creation-destination")?.textContent).toContain(displayed);
      // Renaming starts from the name on the row, and keeping it changes nothing.
      mounted.navigator.selectById("reference"); mounted.menuActions.beginRename();
      expect(document.querySelector<HTMLInputElement>("#rename-field")!.value).toBe(displayed);
      document.getElementById("rename-commit")!.click(); await settle();
      expect(h.of("item_rename")).toEqual([]);
      expect(items.at(-1)?.title).toBe(title);
    } finally { mounted.destroy(); }
  });

  test("continuous chapter writes two scene ids through the one editor and preserves active undo on exit", async () => {
    shell();
    const h = host();
    const saved = new Map([["scene-0", body("first")], ["scene-1", body("second")]]);
    const flushed: FlushEntry[] = [];
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "doc_load") return { body: saved.get(String(args?.itemId)) ?? body("alpha"), rev: 7 + flushed.filter((entry) => entry.item_id === args?.itemId).length };
      if (cmd === "doc_flush") {
        const entries = args?.entries as FlushEntry[];
        for (const entry of entries) { saved.set(entry.item_id, entry.body); flushed.push(entry); }
        return entries.map((entry) => ({ item_id: entry.item_id, rev: entry.base_rev + 1 }));
      }
      return h.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    try {
      const node = document.querySelector("#editor .ProseMirror");
      mounted.menuActions.showContinuousChapter();
      await settle();
      expect(mounted.menuActions.outlineViewMode()).toBe("continuous");
      expect(document.querySelectorAll("#editor .ProseMirror")).toHaveLength(1);
      mounted.editor.typeChar("X");
      document.querySelector<HTMLButtonElement>('.continuous-scene[data-item-id="scene-1"] button')?.click();
      await settle();
      expect(mounted.session?.activeDocId()).toBe("scene-1");
      expect(saved.get("scene-0")).toContain("X");
      expect(document.querySelector('.continuous-scene[data-item-id="scene-0"]')?.textContent).toContain("X");
      expect(document.querySelector("#editor .ProseMirror")).toBe(node);
      mounted.editor.typeChar("Y");
      await mounted.session?.flushPending();
      expect(saved.get("scene-1")).toContain("Y");
      expect(flushed.map((entry) => entry.item_id)).toEqual(["scene-0", "scene-1"]);
      mounted.menuActions.showManuscript();
      expect(mounted.menuActions.outlineViewMode()).toBe("manuscript");
      mounted.menuActions.undo();
      expect(mounted.editor.serialize()).not.toContain("Y");
      mounted.menuActions.showContinuousChapter();
      const chord = new KeyboardEvent("keydown", { key: "PageUp", altKey: true, bubbles: true, cancelable: true });
      node?.dispatchEvent(chord);
      await settle();
      expect(chord.defaultPrevented).toBe(true);
      expect(mounted.session?.activeDocId()).toBe("scene-0");
      expect(mounted.editor.serialize()).toContain("X");
      expect(h.of("comment_list").map((call) => call.args?.itemId)).toContain("scene-1");
    } finally { mounted.destroy(); }
  });

  const sessionFigures = (): (string | null | undefined)[] => ["added", "deleted"].map((key) =>
    document.querySelector(`[data-stat="${key}"] .stat-value`)?.textContent);

  test("session statistics follow saved text and not the edits between saves", async () => {
    shell();
    const h = host({ bodies: { "scene-0": body("a b c") } });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    try {
      mounted.editor.caretToParagraph(0);
      mounted.editor.erasePrev();
      mounted.editor.typeChar("c");
      // Past the scene count's throttle, short of the save.
      await Bun.sleep(310);
      expect(h.of("doc_flush")).toHaveLength(0);
      mounted.menuActions.openStatistics();
      await settle();
      await settle();
      expect(h.of("doc_flush")).toHaveLength(1);
      expect(sessionFigures()).toEqual(["0", "0"]);
      mounted.editor.typeChar(" d");
      await mounted.session!.flushPending();
      mounted.menuActions.openStatistics();
      await settle();
      expect(sessionFigures()).toEqual(["1", "0"]);
    } finally { mounted.destroy(); }
  });

  async function slowCounts(): Promise<{ mounted: MountedProject; replies: ((counts: Record<string, number>) => void)[] }> {
    shell();
    const h = host({ bodies: { "scene-0": body("a b c") } });
    const replies: ((counts: Record<string, number>) => void)[] = [];
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "project_word_counts") return new Promise((resolve) => { replies.push(resolve); });
      if (cmd === "project_replace") return { replaced: 1, spanning: 0, documents: 1, snapshot: { label: "Before" } };
      return h.invoke(cmd, args);
    } }));
    expect(replies).toHaveLength(1);
    return { mounted, replies };
  }

  test("a book count asked for before a save does not change the session", async () => {
    const { mounted, replies } = await slowCounts();
    try {
      mounted.editor.typeChar("new ");
      await mounted.session!.flushPending();
      mounted.navigator.selectById("scene-1"); mounted.navigator.activate();
      await settle(); await settle();
      expect(mounted.session!.activeDocId()).toBe("scene-1");
      replies[0]!({ "scene-0": 3 }); await settle();
      mounted.menuActions.openStatistics(); await settle(); await settle();
      expect(sessionFigures()).toEqual(["1", "0"]);
    } finally { mounted.destroy(); }
  });

  test("an older book count does not replace a newer one in the outline", async () => {
    const { mounted, replies } = await slowCounts();
    const painted = jest.spyOn(mounted.navigator, "setCounts");
    try {
      for (const id of ["find-query", "find-replace"]) (document.getElementById(id) as HTMLInputElement).value = "word";
      const all = document.getElementById("find-replace-book")!;
      all.click(); all.click(); await settle(); await settle();
      expect(replies).toHaveLength(2);
      replies[1]!({ "scene-0": 4 }); await settle();
      replies[0]!({ "scene-0": 3 }); await settle();
      expect(painted.mock.calls.map(([counts]) => counts.get("scene-0"))).toEqual([4]);
    } finally { painted.mockRestore(); mounted.destroy(); }
  });

  test("the book total and daily goal come back after an unlock", async () => {
    shell();
    const h = host();
    let locked = false;
    const invoke: typeof h.invoke = async (command, args) => {
      if (command === "project_progress" && locked) throw new Error("locked");
      return h.invoke(command, args);
    };
    const mounted = await mountProject(deps({ invoke, dailyTarget: () => "500" }));
    try {
      await settle();
      const figures = (): (string | null | undefined)[] => ["project", "today"].map((id) =>
        document.getElementById(`word-count-${id}`)?.textContent);
      expect(figures()).toEqual(["100 in the book", "40 of 500 typed today"]);
      locked = true;
      mounted.editor.typeChar("x");
      await mounted.session!.flushPending();
      await settle();
      expect(figures()[1]).toBe("");
      locked = false;
      const folderReads = h.of("mirror_status").length;
      mounted.refreshProgress();
      await settle();
      // The host double answers a larger total each time it is asked.
      expect(figures()).toEqual(["200 in the book", "40 of 500 typed today"]);
      // So does the readable folder's state, which the lock refused as well.
      expect(h.of("mirror_status").length).toBe(folderReads + 1);
    } finally { mounted.destroy(); }
  });

  test("continuous selection guards edits without trapping panel input or keyboard navigation", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    try {
      mounted.menuActions.showContinuousChapter();
      await settle();
      const editor = document.querySelector<HTMLElement>("#editor .ProseMirror")!;
      const first = editor.querySelector("p")!.firstChild!;
      const neighbor = document.querySelector(".continuous-prose p")!.firstChild!;
      const selection = document.getSelection()!;
      const range = document.createRange();
      range.setStart(first, 0);
      range.setEnd(neighbor, 1);
      // ProseMirror normalizes happy-dom's synthetic cross-editor range.
      // Supply the browser selection endpoints to test the document handler.
      const selected = jest.spyOn(document, "getSelection").mockReturnValue({
        isCollapsed: false, anchorNode: first, focusNode: neighbor,
        rangeCount: 1, getRangeAt: () => range,
      } as unknown as Selection);
      try {
      // The menu acts on the editor's own selection, which is not this one.
      const before = mounted.editor.serialize();
      for (const run of ["insertSceneBreak", "deleteSelectedAtom", "editEndnote", "editFigure"] as const) mounted.menuActions[run]();
      expect([mounted.editor.serialize(), mounted.editor.atomDraftPending()]).toEqual([before, false]);
      const cut = new Event("cut", { bubbles: true, cancelable: true });
      editor.dispatchEvent(cut);
      expect(cut.defaultPrevented).toBe(true);
      // The browser copies what is selected; the editor knows only its own part.
      const copied = jest.fn(); editor.addEventListener("copy", copied);
      const copy = new Event("copy", { bubbles: true, cancelable: true });
      editor.dispatchEvent(copy);
      expect([copy.defaultPrevented, copied.mock.calls.length]).toEqual([false, 0]);
      const note = new KeyboardEvent("keydown", { key: "n", ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
      editor.dispatchEvent(note);
      expect([note.defaultPrevented, mounted.editor.atomDraftPending()]).toEqual([true, false]);
      const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
      editor.dispatchEvent(tab);
      expect(tab.defaultPrevented).toBe(false);
      for (const [key, held] of [["Backspace", true], ["Delete", true], ["d", false], ["f", false], ["Alt", false]] as const) {
        const alt = new KeyboardEvent("keydown", { key, altKey: true, bubbles: true, cancelable: true });
        editor.dispatchEvent(alt); expect([key, alt.defaultPrevented]).toEqual([key, held]);
      }
      const platform = Object.getOwnPropertyDescriptor(navigator, "platform");
      Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
      try {
        // Option+D deletes there, and types another letter.
        const option = new KeyboardEvent("keydown", { key: "\u2202", keyCode: 68, altKey: true, bubbles: true, cancelable: true } as KeyboardEventInit);
        editor.dispatchEvent(option); expect(option.defaultPrevented).toBe(true);
      } finally {
        if (platform === undefined) Reflect.deleteProperty(navigator, "platform");
        else Object.defineProperty(navigator, "platform", platform);
      }
      const input = document.createElement("input");
      document.body.append(input);
      const typing = new KeyboardEvent("keydown", { key: "x", bubbles: true, cancelable: true });
      input.dispatchEvent(typing);
      expect(typing.defaultPrevented).toBe(false);
      const paste = new Event("paste", { bubbles: true, cancelable: true });
      input.dispatchEvent(paste);
      expect(paste.defaultPrevented).toBe(false);
      } finally { selected.mockRestore(); selection.removeAllRanges(); }
    } finally { mounted.destroy(); }
  });

  test("continuous chapter keeps the active draft when a switch cannot save", async () => {
    shell();
    const h = host({ reject: ["doc_flush"] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    try {
      mounted.menuActions.showContinuousChapter();
      mounted.editor.typeChar("X");
      document.querySelector<HTMLButtonElement>('.continuous-scene[data-item-id="scene-1"] button')?.click();
      await settle();
      expect(mounted.session?.activeDocId()).toBe("scene-0");
      expect(mounted.editor.serialize()).toContain("X");
      expect(mounted.menuActions.outlineViewMode()).toBe("continuous");
    } finally { mounted.destroy(); }
  });
  test("opens the first scene, not row 0", async () => {
    // idAt(0) is a part. A mount that opened it would ask the store for a
    // document row that only scenes have.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    expect(mounted.activeDocId).toBe("scene-0");
    expect(h.of("doc_load")[0]?.args).toEqual({ itemId: "scene-0" });
    expect(mounted.activeDocRev).toBe(7);
    mounted.destroy();
  });

  test("marks the opened scene as the current row in the navigator", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    const row = document.querySelector('[data-item-id="scene-0"]');
    expect(row?.getAttribute("aria-current")).toBe("true");
    mounted.destroy();
  });

  test("reference source opens through the visible editor and close focuses the reading view", async () => {
    shell();
    const h = host({ bodies: { "scene-1": body("second scene") } });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    mounted.navigator.selectById("scene-1");
    mounted.menuActions.openReference();
    await settle();
    expect(document.querySelector("#reference-rail .reference-body")?.textContent).toBe("second scene");
    mounted.menuActions.showReadThrough();
    await settle();
    expect(document.getElementById("editor")?.hidden).toBe(true);
    document.querySelector<HTMLButtonElement>("#reference-close")?.click();
    expect(document.activeElement).toBe(document.querySelector("#outline-view h1"));
    mounted.menuActions.openReference();
    await settle();
    document.querySelector<HTMLButtonElement>("#reference-open-source")?.click();
    await settle();
    expect(document.getElementById("editor")?.hidden).toBe(false);
    expect(document.getElementById("outline-view")?.hidden).toBe(true);
    expect(mounted.session?.activeDocId()).toBe("scene-1");
    expect(document.getElementById("editor")?.contains(document.activeElement)).toBe(true);
    mounted.destroy();
  });

  test("the main navigator is the only Bible region and opens and refreshes a note", async () => {
    shell();
    const items = [
      ...walk(),
      { id: "bible", parent_id: null, type: "bible", title: "Bible", position: "0002", rev: 1, state: null, depth: 0 },
      { id: "note", parent_id: "bible", type: "note", title: "World", position: "0000", rev: 1, state: null, depth: 1 },
    ];
    const changed = items.map((item) => item.id === "note" ? { ...item, title: "Updated world" } : item);
    const h = host({ items, walks: [items, changed], bodies: { note: body("world") } });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    try {
      expect(document.querySelectorAll('#nav [data-item-id="bible"]')).toHaveLength(1);
      expect(document.getElementById("bible-section") === null).toBe(true);
      expect(document.querySelector("[data-bible-id]") === null).toBe(true);
      mounted.navigator.selectById("note");
      mounted.navigator.activate();
      await settle();
      expect(h.of("doc_load").at(-1)?.args).toEqual({ itemId: "note" });
      expect(document.querySelector('[data-item-id="note"]')?.getAttribute("aria-current")).toBe("true");
      await mounted.outline?.rename("note", "Updated world");
      expect(mounted.navigator.activeTitle()).toBe("Updated world");
    } finally {
      mounted.destroy();
    }
  });

  test("Bible folders expand through navigator keys and nested notes open through Enter", async () => {
    shell();
    const items = [
      ...walk(),
      { id: "bible", parent_id: null, type: "bible", title: "Bible", position: "0002", rev: 1, state: null, depth: 0 },
      { id: "folder", parent_id: "bible", type: "bible-folder", title: "Worldbuilding", position: "0000", rev: 1, state: null, depth: 1 },
      { id: "note", parent_id: "folder", type: "note", title: "World", position: "0000", rev: 1, state: null, depth: 2 },
    ];
    const h = host({ items, bodies: { note: body("world") } });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    try {
      mounted.navigator.selectById("folder");
      mounted.navigator.handleKey("ArrowLeft");
      expect(mounted.navigator.rows().some((row) => row.id === "note")).toBe(false);
      mounted.navigator.handleKey("ArrowRight");
      expect(mounted.navigator.rows().some((row) => row.id === "note")).toBe(true);
      mounted.navigator.handleKey("ArrowDown");
      document.getElementById("nav")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await settle();
      expect(mounted.session?.activeDocId()).toBe("note");
      expect(document.querySelector('[data-item-id="note"]')?.getAttribute("aria-current")).toBe("true");
    } finally {
      mounted.destroy();
    }
  });

  test("References paragraphs use left alignment and a hanging indent only while that page is open", async () => {
    shell();
    const rows = [...walk(),
      { ...walk()[0]!, id: "back", parent_id: null, type: "back", title: "Back matter", depth: 0 },
      { ...walk()[0]!, id: "refs", parent_id: "back", type: "matter", title: "References", depth: 1 },
    ];
    const h = host({ walks: [rows] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    try {
      mounted.navigator.revealAndSelectById!("refs");
      document.getElementById("nav")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await settle();
      expect(document.getElementById("editor")?.classList.contains("references-open")).toBe(true);
      const css = readFileSync(join(import.meta.dir, "../style.css"), "utf8");
      const rule = css.match(/#editor\.references-open \.ProseMirror p \{([^}]+)\}/)?.[1];
      expect(rule).toContain("text-align: left");
      expect(rule).toContain("padding-left: 1.5em");
      expect(rule).toContain("text-indent: -1.5em");
      mounted.navigator.revealAndSelectById!("scene-0");
      document.getElementById("nav")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await settle();
      expect(document.getElementById("editor")?.classList.contains("references-open")).toBe(false);
    } finally { mounted.destroy(); }
  });

  test("the open scene's title is painted as the page's heading", async () => {
    shell();
    const h = host({ walks: [walk()] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    const heading = document.getElementById("scene-heading");
    expect(heading?.textContent).toBe(document.getElementById("scene-name")?.textContent);
    expect(heading?.textContent).not.toBe("");
    mounted.destroy();
    expect(heading?.textContent).toBe("");
  });

  test("typing in focus mode arms the chrome fade; teardown wakes it", async () => {
    shell();
    document.documentElement.setAttribute("data-focus", "paragraph");
    let mounted: MountedProject | null = null;
    try {
      const h = host({ walks: [walk()] });
      mounted = await mountProject(deps({ invoke: h.invoke }));
      mounted.editor.typeChar("a");
      // The fade arms a real 1500 ms timer here; what this test pins is the
      // wiring, so it waits for it with the real clock rather than a fake
      // one project.ts exposes none of.
      await new Promise((res) => setTimeout(res, 1600));
      expect(document.body.classList.contains("chrome-hidden")).toBe(true);
    } finally {
      // Inside finally, not the last statement: a failing assertion above
      // must not skip teardown, which is the only thing that removes the
      // fade's document listeners -- a leaked fade broke a later test's own
      // assertions this way once already.
      mounted?.destroy();
      document.documentElement.removeAttribute("data-focus");
    }
    expect(document.body.classList.contains("chrome-hidden")).toBe(false);
  }, 5000);

  test("throws its exact message when the project has no scene", async () => {
    // A rig matches on this string.
    shell();
    const h = host({ items: [walk()[0]!] });
    await expect(mountProject(deps({ invoke: h.invoke }))).rejects.toThrow(
      "project has no scene: nothing to open in the editor",
    );
  });

  test("throws when the page shell is missing", async () => {
    const h = host();
    await expect(mountProject(deps({ invoke: h.invoke }))).rejects.toThrow(
      "page shell is missing #nav or #editor",
    );
  });

  test("throws when a project path is set but the bridge is absent", async () => {
    shell();
    await expect(mountProject(deps({ invoke: undefined }))).rejects.toThrow(
      "APP_PROJECT is set but the Tauri bridge is absent",
    );
  });
});

describe("mountProject flush contract", () => {
  test("every flush carries the mount's generation", async () => {
    // The host refuses a flush whose generation does not match the project it
    // holds, so a page that dropped this would have every save rejected.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke, generation: 42 }));
    mounted.flusher?.markDirty("scene-0", body("edited"));
    await mounted.flusher?.drain();
    expect(h.of("doc_flush")).toHaveLength(1);
    expect(h.of("doc_flush")[0]?.args?.generation).toBe(42);
    mounted.destroy();
  });

  test("the first flush's base_rev is the rev the document loaded at", async () => {
    // Without the boot-time register the scheduler falls back to base_rev 0 and
    // the store rejects the first save of every session as a conflict.
    shell();
    const h = host({ docRev: 7 });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    mounted.flusher?.markDirty("scene-0", body("edited"));
    await mounted.flusher?.drain();
    expect(h.flushed()).toEqual([{ item_id: "scene-0", body: body("edited"), base_rev: 7 }]);
    mounted.destroy();
  });

  test("a typed character reaches the scheduler through the session", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    mounted.editor.typeChar("x");
    expect(mounted.flusher?.dirtyCount()).toBe(1);
    mounted.destroy();
  });

  test("in verify mode a typed character does not arm a flush", async () => {
    // Verify mode reads the store back; typing into it would rewrite the very
    // body the restart check is comparing against.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke, persistMode: "verify" }));
    mounted.editor.typeChar("x");
    expect(mounted.flusher?.dirtyCount()).toBe(0);
    mounted.destroy();
  });
});

describe("mountProject failure surface", () => {
  test("raiseFailure shows a persist banner and latches", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    mounted.raiseFailure("disk is full");
    mounted.raiseFailure("something else");
    const banner = document.getElementById("persist-error");
    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.textContent).toContain("disk is full");
    expect(banner?.textContent).not.toContain("something else");
    expect(mounted.persistError()).toBe("disk is full");
    mounted.destroy();
  });

  test("a failed save can be tried again until it lands", async () => {
    shell();
    const h = host();
    let refusal: string | null = "database is locked";
    const mounted = await mountProject(deps({
      invoke: (async (command: string, args?: Record<string, unknown>) => {
        if (command === "doc_flush" && refusal !== null) throw new Error(refusal);
        return h.invoke(command, args);
      }) as typeof h.invoke,
    }));
    const button = () => document.querySelector<HTMLButtonElement>("#persist-error button");
    const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    mounted.flusher!.markDirty("scene-0", body("edited"));
    await mounted.flusher!.drain();
    expect(button()?.textContent).toBe("Try again");

    button()!.click();
    expect(button()?.textContent).toBe("Saving\u2026");
    await settle();
    expect(button()?.textContent).toBe("Try again");
    expect(document.activeElement).toBe(button());
    expect(mounted.persistError()).not.toBeNull();

    refusal = null;
    button()!.click();
    await settle();
    expect(document.getElementById("persist-error")).toBeNull();
    expect(mounted.persistError()).toBeNull();
    expect(h.flushed()).toEqual([{ item_id: "scene-0", body: body("edited"), base_rev: 7 }]);
    expect(labelOf("open-error")).toBe("Saved. Automatic saving is on again.");
    mounted.destroy();
  });

  test("a conflict offers no second try, which could only be refused again", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({
      invoke: (async (command: string, args?: Record<string, unknown>) => {
        if (command === "doc_flush") throw new Error("conflict: scene-0 changed underneath this flush");
        return h.invoke(command, args);
      }) as typeof h.invoke,
    }));
    mounted.flusher!.markDirty("scene-0", body("edited"));
    await mounted.flusher!.drain();
    expect(document.getElementById("persist-error")).not.toBeNull();
    expect(document.querySelector("#persist-error button")).toBeNull();
    mounted.destroy();
  });

  test("raiseNotice does not latch the persist error", async () => {
    // A failed OPEN is not a failed save. If it latched, the first unopenable
    // document would suppress the banner for a genuine autosave failure after
    // it - the one case the surface exists for.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    mounted.raiseNotice("could not open that document");
    // The LABEL, not the banner's whole textContent: a dismissible banner
    // carries the button's glyph too, and asserting on the concatenation would
    // make the dismiss control's presence a property of this test.
    expect(labelOf("open-error")).toBe("could not open that document");
    expect(mounted.persistError()).toBeNull();
    mounted.raiseFailure("disk is full");
    expect(mounted.persistError()).toBe("disk is full");
    mounted.destroy();
  });
});

describe("mountProject destroy", () => {
  test("a second notice replaces the first rather than stacking a duplicate id", async () => {
    // raiseFailure is latched so it can only fire once; raiseNotice is not.
    // Two failed opens used to leave two elements sharing #open-error, and
    // destroy()'s getElementById teardown removes exactly one - so the survivor
    // carried a dead project's error into the next mount, by a different route
    // than the one the teardown loop was written for.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    mounted.raiseNotice("first");
    mounted.raiseNotice("second");
    expect(document.querySelectorAll("#open-error").length).toBe(1);
    expect(labelOf("open-error")).toBe("second");

    mounted.destroy();

    expect(document.querySelectorAll("#open-error").length).toBe(0);
  });

  test("removes both banners", async () => {
    // A banner surviving a remount tells the writer their NEW manuscript failed
    // to save, and the latch means the next mount could never replace it.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    mounted.raiseFailure("disk is full");
    mounted.raiseNotice("could not open that document");
    expect(document.getElementById("persist-error")).not.toBeNull();
    expect(document.getElementById("open-error")).not.toBeNull();

    mounted.destroy();

    expect(document.getElementById("persist-error")).toBeNull();
    expect(document.getElementById("open-error")).toBeNull();
  });

  test("stops the flush scheduler", async () => {
    // Held across destroy on purpose: mounted.flusher is nulled, but the
    // session closes over the same scheduler, so dropping the field proves
    // nothing about the armed debounce timer.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    const flusher = mounted.flusher;
    if (flusher === null) throw new Error("the store path must build a scheduler");

    // Control: while mounted, a change does arm the scheduler.
    mounted.session?.noteChange();
    expect(flusher.dirtyCount()).toBe(1);

    mounted.destroy();

    mounted.session?.noteChange();
    // Asserted on the scheduler's own state rather than by waiting out the
    // 1000 ms debounce: a stopped scheduler accepts no work, so nothing is
    // pending and no timer can fire into a store these item ids no longer
    // describe.
    expect(flusher.dirtyCount()).toBe(0);
    expect(h.of("doc_flush")).toHaveLength(0);
    // A drain cannot resurrect it either.
    await flusher.drain();
    expect(h.of("doc_flush")).toHaveLength(0);
  });

  test("does not flush", async () => {
    // The caller drains first, deliberately: a teardown must never be the thing
    // that decides whether the user's text was saved.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    mounted.editor.typeChar("x");
    expect(mounted.flusher?.dirtyCount()).toBe(1);

    mounted.destroy();
    await Promise.resolve();

    expect(h.of("doc_flush")).toHaveLength(0);
  });

  test("drops the scheduler reference and empties the navigator", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    expect(document.querySelector('[data-item-id="scene-0"]')).not.toBeNull();
    mounted.destroy();
    expect(mounted.flusher).toBeNull();
    expect(document.querySelector('[data-item-id="scene-0"]')).toBeNull();
  });
});

describe("mountProject outline editing", () => {
  /** The boot walk plus one more scene, as the store would report it after a
   *  create. */
  function grownWalk(): ProjectItem[] {
    return [
      ...walk(),
      {
        id: "scene-2",
        parent_id: "chapter-0",
        type: "scene",
        title: "Untitled scene",
        position: "0002",
        rev: 1,
        state: null,
        depth: 2,
      },
    ];
  }

  test("Alt+ArrowDown on the navigator routes to the outline unit", async () => {
    // The navigator reports the intent only; the move arithmetic and the IPC
    // belong to the outline. Driven as a real keydown because the wiring under
    // test is the onMove option, not handleKey - the synthetic workload calls
    // handleKey directly and must never reach a mutation.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    // Boot selects the open scene, which is scene-0 with scene-1 below it.
    expect(mounted.navigator.rows()[mounted.navigator.activeIndex()]?.id).toBe("scene-0");

    document
      .getElementById("nav")
      // bubbles AND cancelable, matching navigator-move-keys: a non-cancelable
      // event reports defaultPrevented false however many times preventDefault
      // was called, so a handler that stopped preventing would still pass.
      ?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowDown",
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    await settle();

    expect(h.of("item_move")).toHaveLength(1);
    expect(h.of("item_move")[0]?.args).toEqual({ generation: 1,
      id: "scene-0",
      newParentId: "chapter-0",
      afterId: "scene-1",
      baseRev: 1,
    });
    mounted.destroy();
  });

  test("Ctrl+Z on the navigator undoes the last outline change", async () => {
    // The same wiring shape as Alt+ArrowDown above, and driven the same way:
    // a real keydown on #nav, not handleKey, and the outline unit's own undo
    // stack decides what happens - the page only routes the chord to it.
    // scene-1 now comes FIRST in the walk, matching the store's own reorder -
    // outline.ts reads sibling order off the ARRAY, not off `position`.
    const afterMove: ProjectItem[] = walk().map((i) => (i.id === "scene-0" ? { ...i, rev: 2 } : i));
    [afterMove[2], afterMove[3]] = [afterMove[3]!, afterMove[2]!];
    shell();
    const h = host({ walks: [walk(), afterMove, walk()] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));

    const nav = document.getElementById("nav");
    nav?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true }),
    );
    await settle();
    expect(h.of("item_move")).toHaveLength(1);

    const event = new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true });
    nav?.dispatchEvent(event);
    await settle();

    expect(event.defaultPrevented).toBe(true);
    expect(h.of("item_move")).toHaveLength(2);
    // The row's ORIGINAL parent and sibling, read live from the walk the
    // move's own re-read left behind - not the rev the move itself sent.
    expect(h.of("item_move")[1]?.args).toEqual({ generation: 1,
      id: "scene-0",
      newParentId: "chapter-0",
      afterId: null,
      baseRev: 2,
    });
    mounted.destroy();
  });

  test("a created item reaches the navigator without remounting the editor", async () => {
    // The whole point of the slice: command -> project_items -> navigator.reload.
    // A mount that rebuilt the page instead would show the new row too, and
    // would silently discard the writer's unsaved keystrokes and undo history
    // doing it - so the row count alone proves nothing.
    shell();
    const h = host({ walks: [walk(), grownWalk()] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    const before = mounted.navigator.rows().length;
    // .ProseMirror, not firstElementChild: #scene-heading is the
    // editor's first child, so the identity that proves "no remount" is the
    // mount node itself.
    const editorNode = document.querySelector("#editor .ProseMirror");
    expect(editorNode).not.toBeNull();
    mounted.editor.typeChar("Z");
    const typed = mounted.editor.serialize();
    expect(typed).toContain("Z");

    mounted.menuActions.create("scene");
    await settle();

    expect(h.of("item_create")).toHaveLength(1);
    // BESIDE the selected scene, inside its chapter -- not inside the scene.
    //
    // This assertion used to read `parentId: "scene-0"` and carried a comment
    // saying it was "not a mistake waiting to be tightened", because product
    // spec section 6 makes the hierarchy arbitrary and the outline-editing
    // design placed a new item as the last child of the selection. THAT WAS
    // OVERTURNED after a scene swallowed a part: the
    // hierarchy is still arbitrary and nothing is forbidden, but where a new
    // item LANDS is now type-aware. See `placement.ts` and the write-back.
    expect(h.of("item_create")[0]?.args).toEqual({ generation: 1,
      parentId: "chapter-0",
      afterId: "scene-0",
      itemType: "scene",
      title: "Scene 1",
    });
    expect(mounted.navigator.rows().length).toBe(before + 1);
    expect(mounted.navigator.rows().some((r) => r.id === "scene-2")).toBe(true);
    // Same editor node: no remount. The DOCUMENT is now the new scene, by the
    // rule that a create opens what it made, so the typed
    // text is gone from the editor and was flushed on the way out rather than
    // discarded.
    expect(document.querySelector("#editor .ProseMirror")).toBe(editorNode ?? null);
    expect(h.of("doc_load").map((c) => c.args?.itemId)).toContain("scene-2");
    expect(mounted.editor.serialize()).not.toContain("Z");
    expect(h.of("doc_flush").length).toBeGreaterThan(0);
    mounted.destroy();
  });

  test("a create OPENS the created scene, so typing lands in it", async () => {
    // Before 2026-09-01 a create selected the row and left the previous scene
    // open, so New scene followed by typing wrote into the OLD scene. The rig
    // gate outline_created_scene_opens still clicks the row and still passes:
    // clicking an already-open row is the "same" outcome and only moves focus.
    shell();
    const h = host({ walks: [walk(), grownWalk()] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));

    mounted.menuActions.create("scene");
    await settle();

    expect(h.of("doc_load").map((c) => c.args?.itemId)).toContain("scene-2");
    expect(
      document.querySelector('[data-item-id="scene-2"]')?.getAttribute("aria-current"),
    ).toBe("true");
    expect(document.getElementById("open-error")).toBeNull();
    mounted.destroy();
  });

  test("a scene created AFTER boot can be opened", async () => {
    // The headline loop of this slice: New scene -> click the new row -> the
    // editor shows it. A `typeOf` built once from the boot walk reports
    // undefined for scene-2, and undefined takes the same silent early return
    // as a part or a chapter - the row appears, the click does nothing, and
    // nothing anywhere says so.
    shell();
    const h = host({ walks: [walk(), grownWalk()] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));

    mounted.menuActions.create("scene");
    await settle();
    expect(mounted.navigator.rows().some((r) => r.id === "scene-2")).toBe(true);

    document
      .querySelector('[data-item-id="scene-2"]')
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();

    expect(h.of("doc_load").map((c) => c.args?.itemId)).toContain("scene-2");
    expect(
      document.querySelector('[data-item-id="scene-2"]')?.getAttribute("aria-current"),
    ).toBe("true");
    // Silence would be the defect; so would a banner.
    expect(document.getElementById("open-error")).toBeNull();
    mounted.destroy();
  });

  test("activating an id that is in no walk at all is reported, not swallowed", async () => {
    // A page bug, not a writer action. It reached the opener from somewhere, so
    // "nothing happened" is the one outcome that must not be possible.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    const row = document.querySelector('[data-item-id="scene-1"]');
    if (!(row instanceof HTMLElement)) throw new Error("scene-1 is not mounted");
    row.dataset.itemId = "ghost";
    row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();

    expect(document.getElementById("open-error")?.textContent).toContain("ghost");
    expect(h.of("doc_load").map((c) => c.args?.itemId)).not.toContain("ghost");
    mounted.destroy();
  });

  test("a failed mutation raises an UNLATCHED notice", async () => {
    // An outline failure must go through raiseNotice. raiseFailure latches, so
    // one refused rename would suppress the banner for every genuine autosave
    // failure after it - the one case that surface exists for.
    shell();
    const h = host({ reject: ["item_rename"] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    const outline = mounted.outline;
    if (outline === null) throw new Error("the store path must build an outline");

    expect(await outline.rename("scene-0", "First light")).toBe("failed");
    expect(document.getElementById("open-error")?.textContent).toContain("item_rename");
    expect(mounted.persistError()).toBeNull();

    // Clear it by hand, then fail again. Replacing an existing banner would
    // satisfy a latched implementation too; only a banner raised from nothing
    // proves the latch is not set.
    document.getElementById("open-error")?.remove();
    expect(await outline.rename("scene-1", "Last light")).toBe("failed");
    expect(document.getElementById("open-error")).not.toBeNull();
    expect(mounted.persistError()).toBeNull();
    mounted.destroy();
  });

  test("an outline op in flight across destroy leaves the shell untouched", async () => {
    // Click New scene, then switch projects before the item_create +
    // project_items round trip returns - comfortably longer than a click. The
    // reload lands on a destroyed navigator, which does not throw and whose
    // container is still #nav: the element the next project mounts into.
    shell();
    const h = host({ walks: [walk(), grownWalk()] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));

    mounted.menuActions.create("scene");
    mounted.destroy();
    await settle();

    const nav = document.getElementById("nav");
    expect(nav?.children.length).toBe(0);
    expect(nav?.getAttribute("aria-activedescendant")).toBeNull();
    expect(mounted.outline).toBeNull();
  });

  test("destroy tears the rename panel down", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    expect(document.getElementById("rename-controls")?.children.length).toBeGreaterThan(0);

    mounted.destroy();

    expect(document.getElementById("rename-controls")?.children.length).toBe(0);
  });

  test("the header names the open scene, and follows a rename", async () => {
    // The rename goes the way a writer's does: the menu opens the panel on the
    // selected row, Enter commits it, and the outline re-reads the walk. The
    // fixture's second walk is what the store answers after that rename.
    const renamed = walk().map((item) =>
      item.id === "scene-1" ? { ...item, title: "Departure, renamed" } : item,
    );
    shell();
    const h = host({ walks: [walk(), renamed] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    const name = document.getElementById("scene-name");
    expect(name?.textContent).toBe("Arrival");

    const row = document.querySelector('[data-item-id="scene-1"]');
    if (!(row instanceof HTMLElement)) throw new Error("scene-1 is not mounted");
    row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    expect(name?.textContent).toBe("Departure");

    mounted.menuActions.beginRename();
    const field = document.getElementById("rename-field");
    if (!(field instanceof HTMLInputElement)) throw new Error("the rename panel did not open");
    field.value = "Departure, renamed";
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect(h.of("item_rename")[0]?.args).toEqual({ generation: 1, id: "scene-1", title: "Departure, renamed", baseRev: 1 });
    expect(name?.textContent).toBe("Departure, renamed");

    mounted.destroy();
    expect(name?.textContent).toBe("");
  });

  test("throws its exact message when the rename anchor is missing from the shell", async () => {
    shell();
    document.getElementById("rename-controls")?.remove();
    const h = host();
    await expect(mountProject(deps({ invoke: h.invoke }))).rejects.toThrow(
      "page shell is missing #rename-controls",
    );
  });
});

describe("mountProject word count", () => {
  const shown = (id: string): string =>
    document.querySelector(`#word-count ${id}`)?.textContent ?? "";

  test("the mount asks the store for the project total", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();

    expect(h.of("project_progress")).toHaveLength(1);
    // The seeded scene is one word ("alpha"), counted from the live document
    // rather than from anything the host said.
    expect(shown("#word-count-scene")).toBe("1 word");
    expect(shown("#word-count-project")).toBe("100 in the book");
    mounted.destroy();
  });

  test("the first keystroke of a burst repaints the scene figure without asking the store", async () => {
    shell();
    // "a b c", so ONE Backspace changes the count: deleting the last character
    // takes it to "a b " and from three words to two. A keystroke that left the
    // count unchanged would make this pass against a display that never
    // repaints at all.
    const h = host({ bodies: { "scene-0": body("a b c") } });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    expect(shown("#word-count-scene")).toBe("3 words");
    const asked = h.of("project_progress").length;

    mounted.editor.caretToParagraph(0); // A caret jump: no document change.
    mounted.editor.erasePrev();

    // The leading edge of the throttle: the first edit after an idle moment
    // shows immediately, so the number never reads as stuck.
    expect(shown("#word-count-scene")).toBe("2 words");
    // The scene half is computed in the page. A keystroke that asked the host
    // would put a scan of every document on the typing path.
    expect(h.of("project_progress")).toHaveLength(asked);
    mounted.destroy();
  });

  test("a keystroke inside the throttle window does not recount the document", async () => {
    // THE MEASURED REGRESSION. Counting the scene synchronously from onChange
    // put a whole-document textBetween and a Unicode scan inside every typed
    // character: 111 and 116 frames in the 40-100 ms bucket across the two
    // graded stress runs, where the same runs had ZERO before the count
    // existed. p95 and the stall gate are both blind to it.
    //
    // Asserted through the DISPLAY rather than by counting calls, because the
    // display is what a synchronous implementation would keep in step. The
    // trailing repaint that follows is word-count.test.ts's claim, where the
    // timer is injected and the window can be closed by hand.
    shell();
    const h = host({ bodies: { "scene-0": body("a b c") } });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    mounted.editor.caretToParagraph(0);

    mounted.editor.erasePrev(); // "a b " - painted, and arms the window.
    expect(shown("#word-count-scene")).toBe("2 words");
    mounted.editor.erasePrev(); // "a b"
    mounted.editor.erasePrev(); // "a " - one word, and the display must not know yet.

    expect(mounted.editor.wordCount()).toBe(1);
    expect(shown("#word-count-scene")).toBe("2 words");
    mounted.destroy();
  });

  test("opening another scene repaints the scene figure at once, throttle or not", async () => {
    // The defect this pins: refreshScene was called from the editor's onChange
    // and nowhere else, but a switch reaches the editor through replaceDoc,
    // which uses updateState specifically so onChange does NOT fire. So the bar
    // kept the previous scene's number until the writer typed, and a writer who
    // opened a scene only to read it never saw a correct one.
    //
    // The typing below is not scenery: it arms the keystroke throttle, so a
    // switch routed through the coalesced path would leave the OUTGOING scene's
    // number under the incoming document until the window closed. The switch
    // takes refreshSceneNow for exactly that reason.
    shell();
    const h = host({ bodies: { "scene-1": body("one two three four") } });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    expect(shown("#word-count-scene")).toBe("1 word");
    mounted.editor.typeChar("x");

    const row = document.querySelector('[data-item-id="scene-1"]');
    if (!(row instanceof HTMLElement)) throw new Error("scene-1 is not mounted");
    row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();

    expect(mounted.session?.activeDocId()).toBe("scene-1");
    expect(shown("#word-count-scene")).toBe("4 words");
    mounted.destroy();
  });

  test("a successful flush refreshes the project figure", async () => {
    // The scheduler has no success hook; the refresh hangs off the flush
    // closure the page passes it, after the await, so a rejected flush throws
    // past it.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    expect(shown("#word-count-project")).toBe("100 in the book");

    mounted.flusher?.markDirty("scene-0", body("edited"));
    await mounted.flusher?.drain();
    await settle();

    expect(h.of("doc_flush")).toHaveLength(1);
    expect(shown("#word-count-project")).toBe("200 in the book");
    mounted.destroy();
  });

  test("an outline mutation refreshes the project figure", async () => {
    // A created scene carries a document row, so the total the store would
    // answer with is no longer the one on screen.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    expect(shown("#word-count-project")).toBe("100 in the book");

    mounted.menuActions.create("scene");
    await settle();

    expect(h.of("item_create")).toHaveLength(1);
    expect(shown("#word-count-project")).toBe("200 in the book");
    mounted.destroy();
  });

  test("a store that cannot count raises no banner and keeps the scene figure", async () => {
    // Routing this through raiseFailure would tell a writer their manuscript
    // was not being saved, which would be false: nothing about the count
    // touches the store's contents.
    shell();
    const h = host({ reject: ["project_progress"] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();

    expect(shown("#word-count-project")).toBe("— in the book");
    expect(document.getElementById("persist-error")).toBeNull();
    expect(mounted.persistError()).toBeNull();
    expect(document.getElementById("open-error")).toBeNull();
    expect(shown("#word-count-scene")).toBe("1 word");
    mounted.destroy();
  });

  test("destroy empties the count", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    expect(document.getElementById("word-count")?.children.length).toBe(5);

    mounted.destroy();

    expect(document.getElementById("word-count")?.children.length).toBe(0);
  });

  test("throws its exact message when the word count is missing from the shell", async () => {
    shell();
    document.getElementById("word-count")?.remove();
    const h = host();
    await expect(mountProject(deps({ invoke: h.invoke }))).rejects.toThrow(
      "page shell is missing #word-count",
    );
  });
});

describe("mountProject appearances", () => {
  const CAST = [
    { id: "m-ada", kind: "character", name: "Ada", summary: "", fields: [], aliases: [] },
    { id: "m-harbour", kind: "place", name: "The harbour", summary: "", fields: [], aliases: [] },
  ];

  test("Who appears here opens on the row the navigator has selected", async () => {
    shell();
    const h = host({ cast: CAST });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    const readsBeforeOpen = h.of("appearances_list").length;

    mounted.menuActions.openAppearances();
    await settle();

    expect(document.querySelector<HTMLElement>("#appears-panel")?.hidden).toBe(false);
    // The boot selection is the open scene, not row 0.
    expect(document.querySelector("#appears-status")?.textContent).toContain("Arrival");
    // The navigator reads once for its marks at mount; the panel makes one
    // additional whole-project read and takes its row from that answer.
    expect(h.of("appearances_list")).toHaveLength(readsBeforeOpen + 1);
    mounted.destroy();
  });

  test("Save reaches the store under the row the panel was OPENED on", async () => {
    // The capture, end to end. `openAppearances` reads the selection ONCE and
    // hands it to the panel; moving the selection afterwards must not move
    // where the writer's answer lands.
    shell();
    const h = host({ cast: CAST });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();

    mounted.menuActions.openAppearances();
    await settle();
    const box = document.querySelector<HTMLInputElement>("#appears-list input[value='m-ada']");
    if (box === null) throw new Error("no box for Ada");
    box.checked = true;
    mounted.navigator.handleKey("ArrowDown");
    document.querySelector<HTMLButtonElement>("#appears-save")?.click();
    await settle();

    expect(h.of("appearances_set").map((c) => c.args)).toEqual([
      { itemId: "scene-0", memberIds: ["m-ada"] },
    ]);
    mounted.destroy();
  });

  test("Who appears where reads NO selection and rolls the live walk up", async () => {
    shell();
    const h = host({ cast: CAST, appearances: { "scene-0": ["m-ada"] } });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();

    mounted.menuActions.openAppearancesMap();
    await settle();

    expect(document.querySelector<HTMLElement>("#appears-map-panel")?.hidden).toBe(false);
    const rows = [...document.querySelectorAll<HTMLElement>(".appears-map-row")];
    // The scene the tag is on, plus every ancestor the union reached -- which is
    // the rollup, derived here, from the walk the page already holds.
    expect(rows.map((r) => r.dataset.id)).toContain("scene-0");
    expect(rows.length).toBeGreaterThan(1);
    mounted.destroy();
  });

  test("a scene opened from the map is not left behind it", async () => {
    shell(); const h = host({ cast: CAST, appearances: { "scene-1": ["m-ada"] } });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    try {
      await settle(); mounted.menuActions.openAppearancesMap(); await settle();
      reportSide("inspector", 2000);
      document.querySelector<HTMLButtonElement>('.appears-map-member-scene[data-id="scene-1"]')!.click(); await settle(); await settle();
      expect(mounted.session!.activeDocId()).toBe("scene-1");
      expect(document.querySelector<HTMLElement>("#appears-map-panel")!.hidden).toBe(true);
    } finally { reportSide("inspector", null); mounted.destroy(); }
  });

  test("both panels leave the page when the project is torn down", async () => {
    // Each registers a document-level outside-click listener, so a mount that
    // did not destroy them would accumulate two live closures per project
    // switch AND leave two more panels in the page for the next mount to fight
    // with. The leak itself is unobservable; the elements are not.
    shell();
    const h = host({ cast: CAST });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    expect(document.querySelector("#appears-panel")).not.toBeNull();
    expect(document.querySelector("#appears-map-panel")).not.toBeNull();

    mounted.destroy();

    expect(document.querySelector("#appears-panel")).toBeNull();
    expect(document.querySelector("#appears-map-panel")).toBeNull();
  });
});

describe("mountProject synopsis", () => {
  const panel = (): HTMLElement => {
    const found = document.querySelector<HTMLElement>("#synopsis-panel");
    if (found === null) throw new Error("no synopsis panel in the page");
    return found;
  };

  test("the menu opens the panel on the row the navigator has selected", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();

    expect(panel().hidden).toBe(true);
    mounted.menuActions.openSynopsis();
    await settle();

    expect(panel().hidden).toBe(false);
    // The boot selection is the open scene, not row 0.
    expect(document.querySelector("#synopsis-status")?.textContent).toBe("About Arrival");
    expect(h.of("synopsis_get").map((c) => c.args)).toEqual([{ itemId: "scene-0" }]);
    mounted.destroy();
  });

  test("Save reaches the store under the row the panel was OPENED on", async () => {
    // The capture, end to end. `openSynopsis` reads the selection ONCE and
    // hands it to the panel; moving the selection afterwards must not move
    // where the writer's paragraphs land.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();

    mounted.menuActions.openSynopsis();
    await settle();
    const field = document.querySelector<HTMLTextAreaElement>("#synopsis-field");
    if (field === null) throw new Error("no synopsis field");
    field.value = "she burns the letter";
    mounted.navigator.handleKey("ArrowDown");
    document.querySelector<HTMLButtonElement>("#synopsis-save")?.click();
    await settle();

    expect(h.of("synopsis_set").map((c) => c.args)).toEqual([
      { itemId: "scene-0", body: "she burns the letter" },
    ]);
    mounted.destroy();
  });

  test("the body reaches the host VERBATIM: the store owns the trim", async () => {
    // Two places deciding one thing is how they drift. The store trims, refuses
    // an empty body and deletes the row for one; a page that trimmed first
    // would be a second implementation of the first of those three, free to
    // disagree with the other two the day any of them changes.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();

    mounted.menuActions.openSynopsis();
    await settle();
    const field = document.querySelector<HTMLTextAreaElement>("#synopsis-field");
    if (field === null) throw new Error("no synopsis field");
    field.value = "  padded on both sides  ";
    document.querySelector<HTMLButtonElement>("#synopsis-save")?.click();
    await settle();

    expect(h.of("synopsis_set").map((c) => c.args?.body)).toEqual([
      "  padded on both sides  ",
    ]);
    mounted.destroy();
  });

  test("the panel leaves the page when the project is torn down", async () => {
    // It registers a document-level outside-click listener, so a mount that did
    // not destroy it would accumulate one live closure per project switch AND
    // leave a second #synopsis-panel in the page for the next mount to fight
    // with. The leak itself is unobservable; the element is not.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    expect(document.querySelector("#synopsis-panel")).not.toBeNull();

    mounted.destroy();

    expect(document.querySelector("#synopsis-panel")).toBeNull();
  });
});

describe("mountProject revision state", () => {
  const panel = (): HTMLElement => {
    const found = document.querySelector<HTMLElement>("#state-panel");
    if (found === null) throw new Error("no revision-state panel in the page");
    return found;
  };

  test("the menu opens the panel on the row the navigator has selected", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();

    expect(panel().hidden).toBe(true);
    mounted.menuActions.openRevisionState();

    expect(panel().hidden).toBe(false);
    // The boot selection is the open scene, not row 0.
    expect(document.querySelector("#state-status")?.textContent).toBe("Arrival");
    mounted.destroy();
  });

  test("a choice reaches the store with the selected row's own rev", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();

    mounted.menuActions.openRevisionState();
    document.querySelector<HTMLButtonElement>('[data-state-value="draft"]')?.click();
    await settle();

    expect(h.of("item_set_state").map((c) => c.args)).toEqual([
      { generation: 1, id: "scene-0", state: "draft", baseRev: 1 },
    ]);
    mounted.destroy();
  });

  test("the panel follows the selection while it is open", async () => {
    // Read live at every open, never captured: an arrow key still reaches the
    // navigator with the panel up, and a captured row would mark one the writer
    // is no longer looking at.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();

    mounted.menuActions.openRevisionState();
    expect(document.querySelector("#state-status")?.textContent).toBe("Arrival");
    mounted.navigator.handleKey("ArrowDown");
    mounted.menuActions.openRevisionState();

    expect(document.querySelector("#state-status")?.textContent).toBe("Departure");
    mounted.destroy();
  });

  test("the mark reaches the navigator when the store reports it", async () => {
    // The walk is the only source of tree truth: the page paints what the
    // re-read says and never what it asked for.
    shell();
    const marked = walk().map((i) =>
      i.id === "scene-0" ? { ...i, state: "revising", rev: 2 } : i,
    );
    const h = host({ walks: [walk(), marked] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();

    mounted.menuActions.openRevisionState();
    document.querySelector<HTMLButtonElement>('[data-state-value="revising"]')?.click();
    await settle();

    const row = [...document.querySelectorAll<HTMLElement>("#nav [role='treeitem']")].find(
      (r) => r.querySelector(".nav-title")?.textContent === "Arrival",
    );
    expect(row?.dataset.state).toBe("revising");
    mounted.destroy();
  });

  test("destroy takes the panel out of the page", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    mounted.destroy();

    expect(document.querySelector("#state-panel") === null).toBe(true);
  });
});

describe("the Outline menu's one context item", () => {
  /** A manuscript with a bin, and one scene inside it. The Trash root comes
   *  FIRST because liveItemsIn is one forward pass carrying a set of excluded
   *  ids: a row is only dropped once its bin ancestor has gone by. */
  function binnedWalk(): ProjectItem[] {
    return [
      { id: "trash", parent_id: null, type: "trash", title: "Trash", position: "9999", rev: 1, state: null, depth: 0 },
      { id: "scene-9", parent_id: "trash", type: "scene", title: "Binned", position: "0000", rev: 1, state: null, depth: 1 },
      ...walk(),
    ];
  }

  test("it deletes a live row and restores a binned one", async () => {
    shell();
    const h = host({ items: binnedWalk() });
    const mounted = await mountProject(deps({ invoke: h.invoke }));

    mounted.navigator.selectById("scene-1");
    expect(mounted.menuActions.selectedTrashed()).toBe(false);
    mounted.menuActions.removeOrRestore();
    await settle();
    expect(h.of("item_move")).toHaveLength(1);
    expect(h.of("item_move")[0]?.args?.newParentId).toBe("trash");

    mounted.navigator.selectById("scene-9");
    expect(mounted.menuActions.selectedTrashed()).toBe(true);
    mounted.menuActions.removeOrRestore();
    await settle();
    // ONE more move, not two: a restore lands after the last manuscript root
    // and never touches the bin, which was never displaced.
    expect(h.of("item_move")).toHaveLength(2);
    expect(h.of("item_move")[1]?.args).toMatchObject({ id: "scene-9", newParentId: null });
    mounted.destroy();
  });

  test("it takes the action the writer READ, not the one the selection now implies", async () => {
    // The outline bar held this in an `offering` field and the retirement moved
    // it into project.ts. The label is painted from selectedTrashed and the item
    // runs later; deriving the action again at run time lets a selection change
    // in between turn a Restore into a Delete, silently, in the writer's
    // manuscript.
    //
    // Graded BY EFFECT: `remove` is inert on a row already in the bin and
    // `restore` is inert on a live one, so a held Restore fired at a live row
    // reaches no IPC at all - and the re-deriving implementation deletes it.
    shell();
    const h = host({ items: binnedWalk() });
    const mounted = await mountProject(deps({ invoke: h.invoke }));

    // The menu paints its label against the binned row: the writer reads
    // "Restore".
    mounted.navigator.selectById("scene-9");
    expect(mounted.menuActions.selectedTrashed()).toBe(true);
    // ...and the selection moves before they press it.
    mounted.navigator.selectById("scene-1");

    mounted.menuActions.removeOrRestore();
    await settle();

    expect(h.of("item_move")).toHaveLength(0);
    mounted.destroy();
  });
});

describe("mountProject export", () => {
  // File > Export manuscript, which is the ONLY route now that the bar's
  // button is retired. It goes through `menuActions` rather than a captured
  // reference for the reason that field exists: the menu bar outlives a project
  // switch and must reach whichever project is open.
  const runExport = (mounted: MountedProject): void => {
    mounted.menuActions.exportProject();
  };

  test("the export drains pending edits BEFORE asking the host to export", async () => {
    // `project_export` reads the STORE. The flush debounce is a second, so
    // without the drain the file is missing whatever the writer typed last -
    // and `settled()` would not do it either: it awaits only a flush already in
    // flight, and this edit has one merely ARMED.
    shell();
    const h = host({ bodies: { "scene-0": body("a b c") } });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    mounted.editor.caretToParagraph(0);
    mounted.editor.erasePrev();
    expect(h.of("doc_flush")).toHaveLength(0);

    runExport(mounted);
    await settle();

    expect(h.flushed()).toHaveLength(1);
    const order = h.calls.map((c) => c.cmd).filter((c) => c === "doc_flush" || c === "project_export");
    expect(order).toEqual(["doc_flush", "project_export"]);
    mounted.destroy();
  });

  test("the written path is reported to the writer", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    runExport(mounted);
    await settle();

    const el = document.getElementById("open-error");
    expect(el?.textContent).toContain("/exports/test.md");
    // AND THE TONE, because the id alone is what let the defect ship: this
    // message arrived in the same element as a failed open, and was painted and
    // announced as one. Same id, different tone - and a regression that put it
    // back in the failure surface would keep this test green without these two
    // lines.
    expect(el?.dataset.tone).toBe("success");
    expect(el?.getAttribute("role")).toBe("status");
    mounted.destroy();
  });

  test("a failed export is a notice, and does NOT latch the save banner", async () => {
    // raiseFailure latches persistError and returns early on every later call,
    // so one failed export would suppress the banner for a genuine autosave
    // failure afterwards - the only case that surface exists for.
    shell();
    const h = host({ reject: ["project_export"] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    runExport(mounted);
    await settle();

    const failed = document.getElementById("open-error");
    expect(failed?.textContent).toContain("project_export refused");
    // A problem, not an emergency: it is polite and dismissible, and it is NOT
    // the info tone - a failed export announced as good news is the mirror of
    // the defect this split fixed.
    expect(failed?.dataset.tone).toBe("problem");
    expect(failed?.getAttribute("role")).toBe("status");
    expect(document.getElementById("persist-error")).toBeNull();
    expect(mounted.persistError()).toBeNull();
    // Retryable. There is no button left to read `disabled` off, and the latch
    // that guard stood in for is the unit's own `running` flag - so the claim
    // is made where it now lives: a second export after a failure still reaches
    // the host. A latch left set would swallow it silently.
    runExport(mounted);
    await settle();
    expect(h.of("project_export")).toHaveLength(2);
    mounted.destroy();
  });

  test("a second export while one is in flight does not reach the host twice", async () => {
    // The failing direction for the retry claim above: without a latch the
    // first assertion would pass for a unit that exports on every call, in
    // flight or not, and two writers' worth of clicking would write two files.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));

    runExport(mounted);
    runExport(mounted);
    await settle();

    expect(h.of("project_export")).toHaveLength(1);
    mounted.destroy();
  });
});

describe("the project bar's strip after the retirement slice", () => {
  // The bar carries STATE - the project's name, the word count, the saved
  // indicator - and the application menu carries commands. Export, Find and
  // Preferences were each reachable from both, and two routes to one operation
  // is one route too many to keep evidence for.
  //
  // Also a geometry guard. The bar's 39px is a click-geometry constant restated
  // in five rigs; a button put back in the strip changes its line box and every
  // one of them goes on pressing coordinates it computed rather than rows a
  // writer sees, silently, reporting plausible numbers.
  // Comments stripped FIRST. The strip's own comments explain at length why
  // #export-controls is gone and where the buttons went, so a raw search finds
  // every string this test is asserting the absence of - the theme.test.ts
  // parse-the-prose trap, one file over.
  const html = readFileSync(join(import.meta.dir, "..", "index.html"), "utf8").replace(
    /<!--[\s\S]*?-->/g,
    "",
  );

  test("the panel anchors hold no command buttons, and export has no anchor at all", async () => {
    shell();
    // In the page but not in SHELL_IDS: mountProject does not read it, and this
    // test is about the strip rather than about what mountProject requires.
    const prefs = document.createElement("span");
    prefs.id = "prefs-controls";
    document.body.appendChild(prefs);
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));

    // A direct child, which is what a re-added toggle would be: #find-panel is
    // a child here too and its Search button is inside it, one level down.
    for (const id of ["find-controls", "prefs-controls"]) {
      const el = document.getElementById(id);
      if (el === null) throw new Error(`no #${id} in the shell`);
      expect(el.querySelectorAll(":scope > button")).toHaveLength(0);
    }
    expect(document.getElementById("export-controls")).toBeNull();

    mounted.destroy();
    prefs.remove();
  });

  test("index.html declares no export anchor and no button in the bar", () => {
    // The DOM half above can only see what mountProject builds; the preferences
    // panel is main.ts's and a toggle re-added to the markup would be invisible
    // to it. #menu-controls is filled at runtime, so a static <button> anywhere
    // in this strip is a bar control by construction.
    const bar = html.slice(html.indexOf('<div id="project-bar">'), html.indexOf('<div id="nav">'));
    expect(bar).toContain('id="find-controls"');
    expect(bar).toContain('id="prefs-controls"');
    expect(bar).not.toContain("export-controls");
    // The one static button is the scene's name, which opens Go to:
    // what the writer is looking at, not a retired toggle come back.
    const scene = '<button id="scene-name" type="button" hidden></button>';
    expect(bar).toContain(scene);
    expect(bar.replace(scene, "")).not.toMatch(/<button\b/);
  });
});

describe("the bubble toolbar", () => {
  test("mounts on the body, hidden, and is gone after destroy()", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));

    const bubble = document.getElementById("format-bubble");
    expect(bubble).not.toBeNull();
    expect(bubble?.parentElement).toBe(document.body);
    expect((bubble as HTMLElement).hidden).toBe(true);

    mounted.destroy();
    expect(document.getElementById("format-bubble")).toBeNull();
  });
  // A "selection while unfocused never shows it" test lived here and was
  // deleted: it awaited one microtask against a real 250ms debounce and
  // selectionRect() is always null under happy-dom, so it passed for an
  // implementation that ignored `focused` entirely. The focus half of
  // bubbleWanted is pinned by bubble-placement.test.ts's own bubbleWanted
  // test, and by format-bubble.test.ts's null-rect and blur/focusout tests,
  // all of which exercise it without a vacuous timing assumption.
});

describe("a document this build cannot read", () => {
  // THE OTHER HALF OF THE SCHEMA CHANGE. `underline` is a mark this build
  // writes and an older one has no type for, so a file can now be legal here
  // and unreadable there -- and the same shape reaches THIS build the day a
  // newer one adds a mark of its own. `schema.nodeFromJSON` answers with a
  // RangeError, and every load site used to hand a parsed body straight in.
  const FUTURE = JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: "alpha", marks: [{ type: "highlight" }] }],
      },
    ],
  });

  test("the mount refuses it by name instead of throwing a schema error", async () => {
    shell();
    const h = host({ bodies: { "scene-0": FUTURE } });
    let message = "";
    try {
      await mountProject(deps({ invoke: h.invoke }));
    } catch (error: unknown) {
      message = error instanceof Error ? error.message : String(error);
    }
    // The document is NAMED, and the sentence says what is wrong rather than
    // naming a ProseMirror type nobody can act on. A blank window with
    // "There is no mark type highlight in this schema" behind it is what this
    // replaces.
    expect(message).toContain("scene-0");
    expect(message).not.toContain("nodeFromJSON");
    expect(message.length).toBeGreaterThan(0);
  });

  test("an ordinary body still mounts (the control)", async () => {
    // Without this the test above passes for a page that refuses every
    // document, which is a worse application than the one that crashes on one.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    mounted.destroy();
  });

  test("every replaceDoc in this file asks before it swaps", () => {
    // A STRUCTURAL GUARD, and it is here because the other two load sites are
    // not reachable from a test: they are called from a snapshot restore and
    // from a manuscript-wide replace, both behind panels this file does not
    // build. `readableBody` is unit-tested in editor-marks.test.ts; what this
    // asserts is that project.ts USES it at every swap, which is the half a
    // mutation would otherwise delete unnoticed.
    //
    // Comments are stripped first: this file's prose names `JSON.parse` and
    // `replaceDoc` repeatedly, and a guard reading raw text would find its
    // target in the sentence explaining the target.
    const source = readFileSync(join(import.meta.dir, "..", "src", "project.ts"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    const bare = source
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");
    const swaps = [...bare.matchAll(/replaceProse\(([^;]*)\)/g)].map((m) => m[1] ?? "");
    // VACUITY GUARD: a regex that matched nothing would pass this file while
    // proving the opposite of what it claims.
    expect(swaps.length).toBeGreaterThanOrEqual(2);
    // Every swap goes through the one place that counts them.
    expect(bare.match(/editor\.replaceDoc\(/g)).toHaveLength(1);
    for (const argument of swaps) {
      expect(argument).not.toContain("JSON.parse");
    }
    expect(bare).toContain("readableBody");
  });
});

describe("banner tone", () => {
  // EVERY SUCCESS MESSAGE WAS PAINTED IN THE FAILURE SURFACE until this split.
  // One `banner()` raised a full-width red role="alert" div with no dismiss
  // control and no timeout, and raiseNotice used it for good news as well as
  // problems - so "Exported to /path/book.md" interrupted a screen reader as an
  // alert, was painted the same red as a save failure, and sat across the top of
  // the application for the rest of the session. Three shipped features reported
  // success that way.
  //
  // The three tones are the contract. These tests read the ATTRIBUTES the page
  // and the accessibility tree key on - `role` and `data-tone` - because that is
  // what a screen reader and the stylesheet each act on, and because happy-dom
  // does no layout, so nothing here can honestly assert on colour.

  /** `announce` is exposed on MountedProject for units mounted outside this
   *  function (the switcher, in main.ts), but the export bar's own onDone is
   *  the shipped path a unit mounted BY mountProject actually takes, so it is
   *  the one worth driving here. */
  const announceViaExport = async (mounted: MountedProject): Promise<void> => {
    mounted.menuActions.exportProject();
    await micro();
  };

  afterEach(() => {
    // Banners are prepended to <body>, not into the shell, so tearDownShell
    // does not reach them and one left standing leaks into every later file.
    for (const el of [...document.querySelectorAll(".app-banner")]) el.remove();
    jest.useRealTimers();
  });

  test("a success renders as success and status, never as an alert", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await announceViaExport(mounted);

    const el = document.getElementById("open-error");
    expect(el?.dataset.tone).toBe("success");
    expect(el?.getAttribute("role")).toBe("status");
    // Stated as its own assertion rather than left implicit in the line above:
    // "role is status" and "role is not alert" read the same only while there
    // are exactly two roles in play, and a third would break that quietly.
    expect(el?.getAttribute("role")).not.toBe("alert");
    expect(el?.className).toBe("app-banner");
    mounted.destroy();
  });

  test("a failure renders as failure and alert", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    mounted.raiseFailure("disk is full");

    const el = document.getElementById("persist-error");
    expect(el?.dataset.tone).toBe("failure");
    expect(el?.getAttribute("role")).toBe("alert");
    expect(el?.className).toBe("app-banner");
    mounted.destroy();
  });

  test("pen name checks save first and refuse to judge a book that did not save", async () => {
    for (const fail of [false, true]) {
      shell();
      const h = host();
      const calls: string[] = [];
      const mounted = await mountProject(deps({ invoke: async (command, args) => {
        calls.push(command);
        if (command === "doc_flush" && fail) throw new Error("disk full");
        if (command === "identities_get") return { identities: [], pinned: null, stale: false };
        if (command === "preflight_get") return { format: "markdown", identity: null, fields: [], checks: [], skipped: [], findings: [],
          surfaces_checked: [], surfaces_unchecked: [], blockers: 0, warning_tokens: [], reason_history: { state: "available", entries: [] } };
        return h.invoke(command, args);
      } }));
      try {
        mounted.menuActions.openIdentities(); await settle();
        mounted.editor.typeChar("unsaved");
        calls.length = 0;
        document.querySelector<HTMLElement>("[data-identity-action=checks]")!.click();
        await settle(); await settle();
        expect(calls.filter((call) => call === "doc_flush" || call === "preflight_get")).toEqual(fail ? ["doc_flush"] : ["doc_flush", "preflight_get"]);
        if (fail) expect(labelOf("open-error")).toContain("could not be saved");
      } finally { mounted.destroy(); tearDownShell(); document.body.replaceChildren(); }
    }
  });

  test("a format refusal names the scene and retains the unsaved editor", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: async (command, args) => {
      if (command === "doc_flush") throw new Error("document format refused: scene-0: new document nodes are disabled; nothing was changed");
      return h.invoke(command, args);
    } }));
    try {
      mounted.editor.typeChar("unsaved");
      const before = mounted.editor.serialize();
      await mounted.session!.flushPending();
      expect(labelOf("persist-error")).toContain("Scene Arrival");
      expect(labelOf("persist-error")).toContain("copy your text");
      expect(await mounted.session!.switchTo("scene-1")).not.toBe("switched");
      expect(mounted.editor.serialize()).toBe(before);
    } finally { mounted.destroy(); }
  });

  test("a problem renders as problem and status", async () => {
    // A failed open is not a failed save. It is polite - it must not interrupt
    // what a screen reader is reading - and it is not good news either.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    mounted.raiseNotice("could not open that document");

    const el = document.getElementById("open-error");
    expect(el?.dataset.tone).toBe("problem");
    expect(el?.getAttribute("role")).toBe("status");
    expect(el?.getAttribute("role")).not.toBe("alert");
    mounted.destroy();
  });

  test("the three tones are the whole set, and each id carries the one it should", async () => {
    // One mount, all three raised, so a page that hard-coded a single tone
    // somewhere central cannot satisfy this by satisfying the tests above one
    // at a time.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));

    await announceViaExport(mounted);
    expect(document.getElementById("open-error")?.dataset.tone).toBe("success");
    mounted.raiseNotice("could not open that document");
    expect(document.getElementById("open-error")?.dataset.tone).toBe("problem");
    mounted.raiseFailure("disk is full");
    expect(document.getElementById("persist-error")?.dataset.tone).toBe("failure");

    expect(bannerIds().sort()).toEqual(["open-error", "persist-error"]);
    mounted.destroy();
  });

  test("a problem carries a dismiss button, and clicking it removes the banner", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    mounted.raiseNotice("could not open that document");

    const close = document
      .getElementById("open-error")
      ?.querySelector<HTMLButtonElement>("button.app-banner-dismiss");
    // A COUNT, never the node: printing a happy-dom element on failure is
    // megabytes of getters and times the runner out, which the harness reads as
    // a passing mutation. Recorded gotcha; every assertion in this block obeys
    // it, including the ones that pass today.
    expect(dismissCount("open-error")).toBe(1);
    // A control with no accessible name is a control a screen-reader user
    // cannot use, and the visible glyph is punctuation.
    expect(close?.getAttribute("aria-label")).toBe("dismiss this message");
    // type=button, or a banner raised inside a form would submit it.
    expect(close?.getAttribute("type")).toBe("button");

    close?.click();
    expect(bannerIds()).not.toContain("open-error");
    mounted.destroy();
  });

  test("an info banner carries a dismiss button, and clicking it removes the banner", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await announceViaExport(mounted);

    const close = document
      .getElementById("open-error")
      ?.querySelector<HTMLButtonElement>("button.app-banner-dismiss");
    expect(dismissCount("open-error")).toBe(1);

    close?.click();
    expect(bannerIds()).not.toContain("open-error");
    mounted.destroy();
  });

  test("a FAILURE carries no dismiss control at all", async () => {
    // Automatic saving has stopped. Dismissing this would hide the one
    // warning that the writer's work is not being saved.
    //
    // WRITTEN SO RE-ADDING ONE FAILS. Not `querySelector(".app-banner-dismiss")
    // is null` alone: that passes the moment someone adds a dismiss control
    // under a different class, or an <a>, or a click handler on the banner
    // itself. The banner must hold NO clickable descendant, and clicking every
    // element in it must leave it standing.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    mounted.raiseFailure("disk is full");

    const el = document.getElementById("persist-error");
    expect(bannerIds()).toContain("persist-error");
    expect(el?.querySelectorAll(".app-banner-dismiss")).toHaveLength(0);
    expect(el?.querySelectorAll("button, a, [role='button']")).toHaveLength(0);

    for (const child of [...el!.querySelectorAll<HTMLElement>("*")]) child.click();
    el!.click();
    expect(bannerIds()).toContain("persist-error");
    expect(document.getElementById("persist-error")?.dataset.tone).toBe("failure");
    mounted.destroy();
  });

  test("an info banner takes itself away, and a problem does not", async () => {
    // Good news goes away on its own; a problem is something the writer has to
    // read, and may need in front of them while they work out what happened.
    //
    // FAKE TIMERS, installed only around the raise. `settle()` is a real
    // setTimeout and would never resolve under them - so this block settles by
    // microtask (`micro`) and the mount happens first, on real timers.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));

    jest.useFakeTimers();
    await announceViaExport(mounted);
    expect(document.getElementById("open-error")?.dataset.tone).toBe("success");
    // Just short of the timeout: still standing. Without this the test would
    // pass against a banner removed synchronously, which is a different
    // behaviour and a worse one.
    jest.advanceTimersByTime(5999);
    expect(bannerIds()).toContain("open-error");
    jest.advanceTimersByTime(2);
    expect(bannerIds()).not.toContain("open-error");

    mounted.raiseNotice("could not open that document");
    jest.advanceTimersByTime(60_000);
    expect(document.getElementById("open-error")?.dataset.tone).toBe("problem");

    jest.useRealTimers();
    mounted.destroy();
  });

  test("a failure does not take itself away either", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    jest.useFakeTimers();
    mounted.raiseFailure("disk is full");
    jest.advanceTimersByTime(60_000);
    expect(document.getElementById("persist-error")?.dataset.tone).toBe("failure");
    jest.useRealTimers();
    mounted.destroy();
  });

  test("a second banner on the same id cannot be removed by the first one's timer", async () => {
    // THE REAL HAZARD. The pending timer closes over the element it was armed
    // for, and `banner()` clears `noticeTimer` before raising anything - so a
    // replacement is safe twice over. Pinned because the obvious wrong
    // implementation (a timer that removes by id) would take the SECOND banner
    // away at the first one's deadline, and the writer would watch a problem
    // they had not read disappear.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));

    jest.useFakeTimers();
    await announceViaExport(mounted);
    expect(document.getElementById("open-error")?.dataset.tone).toBe("success");

    // Most of the way to the first banner's deadline, then replace it.
    jest.advanceTimersByTime(5000);
    mounted.raiseNotice("could not open that document");
    expect(document.getElementById("open-error")?.dataset.tone).toBe("problem");

    // Past the moment the FIRST banner would have gone.
    jest.advanceTimersByTime(2000);
    expect(document.getElementById("open-error")?.dataset.tone).toBe("problem");
    expect(labelOf("open-error")).toBe("could not open that document");
    // And past the deadline it would have had if raising it re-armed one.
    jest.advanceTimersByTime(60_000);
    expect(document.getElementById("open-error")?.dataset.tone).toBe("problem");
    expect(document.querySelectorAll("#open-error")).toHaveLength(1);

    jest.useRealTimers();
    mounted.destroy();
  });

  test("a failure raised while an info is pending does NOT strand the info banner", async () => {
    // The timers are keyed by banner id. A single shared one was cleared on
    // EVERY raise, including a raise for a different id - so a failure arriving
    // while a piece of good news was counting down took that news's timer away
    // and left it on screen until the project was destroyed. A smaller version
    // of the defect the tones were introduced to fix: a success message that
    // will not go away.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));

    jest.useFakeTimers();
    await announceViaExport(mounted);
    mounted.raiseFailure("disk is full");
    // The info banner's own timer is untouched by the failure's raise.
    jest.advanceTimersByTime(60_000);

    expect(document.getElementById("open-error")).toBeNull();
    // Automatic saving has stopped, so this warning has no timer.
    expect(document.getElementById("persist-error")?.dataset.tone).toBe("failure");

    jest.useRealTimers();
    mounted.destroy();
    expect(bannerIds()).toEqual([]);
  });

  test("destroy() clears a pending info timer, so it cannot fire into the next project", async () => {
    // The element is prepended to <body>, not to anything this project owns, so
    // a timer left running would fire after the next project mounted and remove
    // whatever IT had raised under the same id. The comment on noticeTimers
    // claimed this was done long before it was.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));

    jest.useFakeTimers();
    await announceViaExport(mounted);
    mounted.destroy();
    // A second project's banner, under the same id, raised after the teardown.
    const survivor = document.createElement("div");
    survivor.id = "open-error";
    document.body.prepend(survivor);
    jest.advanceTimersByTime(60_000);
    expect(document.getElementById("open-error")).not.toBeNull();

    jest.useRealTimers();
    survivor.remove();
  });

  test("destroy removes a banner of every tone", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await announceViaExport(mounted);
    mounted.raiseFailure("disk is full");
    expect(bannerIds()).toHaveLength(2);

    mounted.destroy();

    expect(bannerIds()).toEqual([]);
  });
});

describe("a banner's message survives to the accessibility layer", () => {
  test("the message is the element's accessible name, not only its text", async () => {
    // MEASURED, not assumed: once the text moved into a child span to make room
    // for the dismiss button, an AT-SPI subtree walk of this element yielded
    // only "dismiss this message". WebKitGTK prunes untyped generic containers,
    // so the span carrying the news was dropped and a screen-reader user got a
    // live region announcing the control and not the content. happy-dom cannot
    // see that; what it can see is whether the name is set at all.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    mounted.raiseNotice("Could not open that document: gone");
    const el = document.getElementById("open-error");
    expect(el?.getAttribute("aria-label")).toBe("Could not open that document: gone");
    // And the dismiss control's own name is NOT the banner's.
    expect(el?.getAttribute("aria-label")).not.toContain("dismiss");
    mounted.destroy();
  });

  test("a failure's message is its accessible name too", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    mounted.raiseFailure("disk is full");
    expect(document.getElementById("persist-error")?.getAttribute("aria-label")).toContain(
      "disk is full",
    );
    mounted.destroy();
  });
});

describe("navigation history", () => {
  /** Opens a scene the way a writer does: a real click on its navigator row. */
  async function clickRow(itemId: string): Promise<void> {
    const row = document.querySelector(`[data-item-id="${itemId}"]`);
    if (!(row instanceof HTMLElement)) throw new Error(`${itemId} is not mounted`);
    row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
  }

  /** The chord, dispatched from wherever focus is. `target` is the element the
   *  keystroke is aimed at, because the whole rule is about where the caret is:
   *  the outline and any text field keep these two keys for themselves. */
  async function chord(key: "ArrowLeft" | "ArrowRight", target?: Element): Promise<void> {
    const event = new KeyboardEvent("keydown", { key, altKey: true, bubbles: true, cancelable: true });
    (target ?? document.body).dispatchEvent(event);
    await settle();
  }

  /** Which scenes were loaded, in order. The store is the only honest witness:
   *  the page's own account of which document is open is what is under test. */
  const loaded = (h: Host): string[] => h.of("doc_load").map((c) => String(c.args?.itemId));

  test("Alt+Left goes back to the scene the writer came from", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await clickRow("scene-1");
    expect(loaded(h)).toEqual(["scene-0", "scene-1"]);

    await chord("ArrowLeft");
    expect(loaded(h)).toEqual(["scene-0", "scene-1", "scene-0"]);
    mounted.destroy();
  });

  test("Alt+Right returns to where Back was pressed from", async () => {
    // The end-to-end shape of the rule the pure module's own test pins: the open
    // that Back causes must not push an entry, or Forward has nowhere to go.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await clickRow("scene-1");
    await chord("ArrowLeft");
    await chord("ArrowRight");
    expect(loaded(h)).toEqual(["scene-0", "scene-1", "scene-0", "scene-1"]);
    mounted.destroy();
  });

  test("Back at the start of the trail says so instead of doing nothing", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await chord("ArrowLeft");
    expect(loaded(h)).toEqual(["scene-0"]);
    expect(labelOf("open-error")).toBe("Nothing earlier to go back to.");
    mounted.destroy();
  });

  test("Forward at the end of the trail says so instead of doing nothing", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await clickRow("scene-1");
    await chord("ArrowRight");
    expect(loaded(h)).toEqual(["scene-0", "scene-1"]);
    expect(labelOf("open-error")).toBe("Nothing further forward.");
    mounted.destroy();
  });

  test("the chord is ignored while the caret is in a text field", async () => {
    // Alt+Left in a rename field or a find query is caret movement. Taking the
    // writer to another scene from under a field they are typing in is not what
    // they asked for, and they cannot undo having left.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await clickRow("scene-1");
    const field = document.createElement("input");
    document.body.append(field);
    try {
      await chord("ArrowLeft", field);
      expect(loaded(h)).toEqual(["scene-0", "scene-1"]);
      // And nothing was said either: a refusal to act is different from a trail
      // with nothing behind it.
      expect(bannerIds()).not.toContain("open-error");
    } finally {
      field.remove();
      mounted.destroy();
    }
  });

  test("the chord is left to the outline while the outline has focus", async () => {
    // The navigator has bound Alt+Left and Alt+Right to outdent and indent since
    // the outline slice. There they reshape a row; everywhere else they walk the
    // trail. Whichever one you get is decided by where the caret is.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await clickRow("scene-1");
    const row = document.querySelector('[data-item-id="scene-1"]');
    if (!(row instanceof HTMLElement)) throw new Error("scene-1 is not mounted");
    await chord("ArrowLeft", row);
    expect(loaded(h)).toEqual(["scene-0", "scene-1"]);

    // AND NOT ONLY BECAUSE THE NAVIGATOR CALLED preventDefault. It only does so
    // when it has a row to act on, and a rule that reads "the outline owns these
    // keys" must not be an accident of whether the outline happened to move
    // something. A non-cancelable press is the one input that tells the two
    // guards apart.
    row.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true, cancelable: false }),
    );
    await settle();
    expect(loaded(h)).toEqual(["scene-0", "scene-1"]);
    mounted.destroy();
  });

  test("the menu is told whether either direction can act", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    // One entry: nowhere to go in either direction.
    expect(mounted.menuActions.canNavBack()).toBe(false);
    expect(mounted.menuActions.canNavForward()).toBe(false);

    await clickRow("scene-1");
    expect(mounted.menuActions.canNavBack()).toBe(true);
    expect(mounted.menuActions.canNavForward()).toBe(false);

    mounted.menuActions.navBack();
    await settle();
    expect(mounted.menuActions.canNavBack()).toBe(false);
    expect(mounted.menuActions.canNavForward()).toBe(true);
    mounted.destroy();
  });

  test("a scene that has left the manuscript is skipped, not a dead end", async () => {
    // The trail names item ids and the walk decides which of them still exist.
    // Here scene-1 goes into the bin while the writer is somewhere else, so Back
    // must step straight over it rather than reporting that there is nothing
    // behind them.
    shell();
    // The Trash root FIRST in the walk, because liveItemsIn is one forward pass
    // carrying a set of excluded ids: a row is only dropped if its bin ancestor
    // has already gone by.
    const binned: ProjectItem[] = [
      { id: "trash", parent_id: null, type: "trash", title: "Trash", position: "9999", rev: 1, state: null, depth: 0 },
      ...walk(),
      { id: "scene-2", parent_id: "chapter-0", type: "scene", title: "Return", position: "0002", rev: 1, state: null, depth: 2 },
    ];
    const h = host({ items: binned });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await clickRow("scene-1");
    await clickRow("scene-2");
    expect(loaded(h)).toEqual(["scene-0", "scene-1", "scene-2"]);

    // scene-1 is now under the Trash root, so liveItemsIn drops it.
    const row = binned.find((item) => item.id === "scene-1");
    if (row === undefined) throw new Error("scene-1 left the fixture");
    row.parent_id = "trash";
    await chord("ArrowLeft");
    expect(loaded(h)).toEqual(["scene-0", "scene-1", "scene-2", "scene-0"]);
    mounted.destroy();
  });

  test("destroy removes the document listener the chord is bound to", async () => {
    // On the document, so it outlives every element this mount owns. A leaked
    // copy answers Alt+Left after a project switch by opening an item id from
    // the manuscript the writer left, in the navigator the next project has
    // mounted - and nothing in the DOM would show it. Counting is what finds it,
    // as it was for the menu bar.
    shell();
    const realAdd = document.addEventListener.bind(document);
    const realRemove = document.removeEventListener.bind(document);
    let live = 0;
    document.addEventListener = ((...args: Parameters<typeof realAdd>) => {
      if (args[0] === "keydown") live += 1;
      return realAdd(...args);
    }) as typeof document.addEventListener;
    document.removeEventListener = ((...args: Parameters<typeof realRemove>) => {
      if (args[0] === "keydown") live -= 1;
      return realRemove(...args);
    }) as typeof document.removeEventListener;
    try {
      const h = host();
      const before = live;
      const mounted = await mountProject(deps({ invoke: h.invoke }));
      expect(live).toBeGreaterThan(before);
      mounted.destroy();
      expect(live).toBe(before);
    } finally {
      document.addEventListener = realAdd;
      document.removeEventListener = realRemove;
    }
  });
});

describe("comments reach the editor and the flush", () => {
  const noteRow = {
    id: 7,
    item_id: "scene-0",
    body: "does she know yet?",
    anchor_from: 1,
    anchor_to: 4,
    quote: "alp",
    orphaned: false,
    resolved: false,
    created_at: 0,
    updated_at: 0,
  };

  test("the open scene's notes are read at mount", async () => {
    // The underlines are the surface a writer sees WITHOUT asking, so a scene
    // that opened with none of them would say there are none.
    shell();
    const h = host({ comments: { "scene-0": [noteRow] } });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();

    expect(h.of("comment_list").map((c) => c.args?.itemId)).toContain("scene-0");
    expect(document.getElementById("scene-notes")?.textContent).toBe("1");

    mounted.destroy();
  });

  test("the fixed count opens the existing list and follows a resolved row", async () => {
    shell();
    const h = host({ comments: { "scene-0": [noteRow] } });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();

    const notes = document.querySelector<HTMLButtonElement>("#scene-notes");
    notes?.click();
    await settle();
    expect(document.getElementById("comments-panel")?.hidden).toBe(false);

    document.querySelector<HTMLButtonElement>(".comment-resolve")?.click();
    await settle();
    expect(document.querySelector<HTMLButtonElement>("#scene-notes")?.hidden).toBe(true);

    mounted.destroy();
    expect(document.getElementById("scene-notes")).toBeNull();
  });

  test("binning the open scene clears its count without a document activation", async () => {
    shell();
    const trash: ProjectItem = {
      id: "trash",
      parent_id: null,
      type: "trash",
      title: "Trash",
      position: "9999",
      rev: 1,
      state: null,
      depth: 0,
    };
    const initial = [...walk(), trash];
    const binned = [
      ...walk().filter((item) => item.id !== "scene-0"),
      trash,
      { ...walk()[2]!, parent_id: "trash", depth: 1 },
    ];
    const h = host({ items: initial, comments: { "scene-0": [noteRow] } });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    expect(document.querySelector<HTMLButtonElement>("#scene-notes")?.hidden).toBe(false);

    initial.splice(0, initial.length, ...binned);
    await mounted.outline?.remove("scene-0");
    await settle();
    expect(document.querySelector<HTMLButtonElement>("#scene-notes")?.hidden).toBe(true);

    mounted.destroy();
  });

  test("a held listing cannot restore the count after its scene is binned", async () => {
    shell();
    const trash: ProjectItem = {
      id: "trash", parent_id: null, type: "trash", title: "Trash", position: "9999", rev: 1, state: null, depth: 0,
    };
    const initial = [...walk(), trash];
    const binned = [...walk().filter((item) => item.id !== "scene-0"), trash, { ...walk()[2]!, parent_id: "trash", depth: 1 }];
    const h = host({ items: initial, comments: { "scene-0": [noteRow] } });
    const release: { fn: (() => void) | null } = { fn: null };
    const held = new Promise<void>((resolve) => { release.fn = resolve; });
    const invoke = async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
      if (cmd === "comment_list" && args?.itemId === "scene-0") await held;
      return h.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    await settle();

    initial.splice(0, initial.length, ...binned);
    await mounted.outline?.remove("scene-0");
    release.fn?.();
    await settle();

    expect(document.querySelector<HTMLButtonElement>("#scene-notes")?.hidden).toBe(true);
    mounted.destroy();
  });

  test("typing saved before the notes arrive is saved again with their moved positions", async () => {
    shell();
    const h = host({ comments: { "scene-0": [noteRow] } });
    const release: { fn: (() => void) | null } = { fn: null };
    const held = new Promise<void>((resolve) => { release.fn = resolve; });
    const invoke = async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
      if (cmd === "comment_list") await held;
      return h.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    await settle();

    mounted.editor.selectRange(1, 1);
    mounted.editor.typeChar("x");
    await mounted.session!.flushPending();
    expect(h.flushed().at(-1)?.comments).toBeUndefined();

    release.fn?.();
    await settle();
    await mounted.session!.flushPending();
    expect(h.flushed().at(-1)?.comments).toEqual([{ id: 7, from: 2, to: 5 }]);
    mounted.destroy();
  });

  test("opening another scene reads that scene's notes", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    const before = h.of("comment_list").length;

    const row = document.querySelector('[data-item-id="scene-1"]');
    (row as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();

    const asked = h.of("comment_list").slice(before).map((c) => c.args?.itemId);
    expect(asked).toContain("scene-1");

    mounted.destroy();
  });

  test("restoring a version reloads the open scene's notes", async () => {
    // `applyRestored` calls replaceDoc, which builds a fresh EditorState and
    // drops the comment plugin's anchors. Without a reload the underlines are
    // gone until the writer switches scenes and back -- and after the store
    // began collapsing anchors on a restore, this is also how the writer is
    // told which notes the restore orphaned.
    shell();
    const h = host({
      comments: { "scene-0": [noteRow] },
      versions: [{ id: 3, created_at: 0, words: 12, snapshot_label: null, snapshot_id: null }],
    });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    mounted.menuActions.openReference();
    await settle();
    mounted.menuActions.openHistory();
    await settle();
    await settle();
    const before = h.of("comment_list").length;
    const totals = h.of("project_progress").length;

    const restore = document.querySelector<HTMLButtonElement>(".history-restore");
    expect(restore).not.toBeNull();
    restore?.click();
    await settle();
    await settle();

    // THE CALL, not the editor's anchors: the fake holds whatever the last
    // setCommentAnchors left it, which is the mount's, so an end-state
    // assertion passes whether or not the reload ran.
    expect(h.of("doc_restore").length).toBe(1);
    // Nothing is saved after a restore, so the footer has to ask for itself.
    expect(h.of("project_progress").length).toBeGreaterThan(totals);
    const asked = h.of("comment_list").slice(before).map((c) => c.args?.itemId);
    expect(asked).toContain("scene-0");
    // History is the inspector and shares the column, so opening it
    // closed the reference rail the restore would otherwise have marked stale.
    expect(document.querySelector<HTMLElement>("#reference-rail")?.hidden).toBe(true);

    mounted.destroy();
  });

  test("ACCEPTING A CHANGE FROM THE READABLE FOLDER RELOADS THE OPEN SCENE'S NOTES", async () => {
    // THE FOURTH `replaceDoc` PATH. An earlier plan's write-back ends "THERE ARE NOW
    // THREE `replaceDoc` PATHS. A fourth is where this comes back", and this is
    // it: the host has rewritten a body and collapsed that document's comment
    // anchors in the same transaction, so the underlines the plugin is holding
    // describe prose that no longer exists.
    //
    // THE CALL, NOT AN END STATE, for the reason the two tests above record:
    // the editor fake holds whatever the last setCommentAnchors left it, so an
    // assertion on its anchors passes whether or not the reload ran. And it is
    // driven through the SHIPPED panel and a real click, so a wiring that never
    // reaches the unit fails here rather than passing against a direct call.
    shell();
    const h = host({
      comments: { "scene-0": [noteRow] },
      mirrorRows: [
        {
          id: "scene-0",
          path: "0000-One/0000-Arrival.md",
          was_path: null,
          state: "prose",
          title: "Arrival",
          file_title: null,
          store_body: body("what the book has"),
          file_body: body("what the file has"),
          error: null,
          can_accept: true,
          store_underlined: 0,
          blocked: null, seen: "h1",
        },
      ],
    });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    mounted.menuActions.openReference();
    await settle();
    mounted.menuActions.openMirrorChanges();
    await settle();
    await settle();
    const before = h.of("comment_list").length;

    const accept = document.querySelector<HTMLButtonElement>(".mirror-change-accept");
    expect(accept).not.toBeNull();
    accept?.click();
    await settle();
    await settle();

    expect(h.of("mirror_accept").length).toBe(1);
    expect(h.of("mirror_accept")[0]?.args?.ids).toEqual(["scene-0"]);
    // Reloaded through doc_load, which is what reloadOpenDocument does, and the
    // notes with it.
    const asked = h.of("comment_list").slice(before).map((c) => c.args?.itemId);
    expect(asked).toContain("scene-0");
    expect(document.querySelector("#reference-rail .reference-revision")?.textContent).toContain("refresh");

    mounted.destroy();
  });

  test("the accept sends the host IDS and nothing that could decide what is written", async () => {
    // The boundary the host's own refusal rests on. A body, a path or a
    // revision on this call would be the webview naming what gets written into
    // the manuscript; ids alone leave the decision where `accept_plan` is.
    shell();
    const h = host({
      mirrorRows: [
        {
          id: "scene-0",
          path: "0000-One/0000-Arrival.md",
          was_path: null,
          state: "prose",
          title: "Arrival",
          file_title: null,
          store_body: body("what the book has"),
          file_body: body("what the file has"),
          error: null,
          can_accept: true,
          store_underlined: 0,
          blocked: null, seen: "h1",
        },
      ],
    });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    mounted.menuActions.openMirrorChanges();
    await settle();
    await settle();
    document.querySelector<HTMLButtonElement>(".mirror-change-accept")?.click();
    await settle();
    await settle();
    await settle();
    expect(document.querySelector<HTMLButtonElement>(".mirror-change-undo")).not.toBeNull();

    expect(Object.keys(h.of("mirror_accept")[0]?.args ?? {})).toEqual(["ids", "seen"]);
    mounted.destroy();
  });

  for (const [acceptedId, reloadFails] of [["scene-0", false], ["scene-0", true], ["scene-1", false]] as const) {
    test(`mirror acceptance holds editing through commit and affected reload (${acceptedId}, ${reloadFails})`, async () => {
      shell();
      const h = host({ mirrorRows: [{ id: acceptedId, path: "a.md", was_path: null, state: "prose", title: "Arrival", file_title: null, store_body: body("book"), file_body: body("file"), error: null, can_accept: true, store_underlined: 0, blocked: null, seen: "h1" }] });
      let entered!: () => void; let release!: () => void;
      let loading!: () => void; let releaseLoad!: () => void;
      const started = new Promise<void>((resolve) => { entered = resolve; });
      const hold = new Promise<void>((resolve) => { release = resolve; });
      const loadStarted = new Promise<void>((resolve) => { loading = resolve; });
      const loadHold = new Promise<void>((resolve) => { releaseLoad = resolve; });
      let committed = false;
      let reloads = 0;
      const invoke: Host["invoke"] = async (cmd, args) => {
        if (cmd === "mirror_accept") { entered(); await hold; committed = true; }
        if (cmd === "doc_load" && committed) {
          reloads++; loading(); await loadHold;
          if (reloadFails) throw new Error("reload refused");
          return { body: body("accepted"), rev: 9 };
        }
        return h.invoke(cmd, args);
      };
      const mounted = await mountProject(deps({ invoke }));
      try {
        await settle(); mounted.menuActions.openMirrorChanges(); await settle(); await settle();
        mounted.editor.typeChar("x");
        const draft = mounted.editor.serialize();
        document.querySelector<HTMLButtonElement>(".mirror-change-accept")?.click();
        await started;
        const counted = h.of("project_word_counts").length;
        mounted.editor.typeChar("y");
        expect(mounted.editor.serialize()).toBe(draft);
        expect(h.flushed().some((entry) => entry.body === draft)).toBe(true);
        expect(await mounted.prepareToLeave()).toBe(false);
        document.querySelector<HTMLElement>("[data-item-id='scene-1']")?.click();
        expect(h.of("doc_load").filter((call) => call.args?.itemId === "scene-1")).toHaveLength(0);
        release();
        if (acceptedId === "scene-0") {
          await loadStarted;
          mounted.editor.typeChar("z");
          expect(mounted.editor.serialize()).toBe(draft);
          expect(await mounted.prepareToLeave()).toBe(false);
        }
        releaseLoad(); await settle(); await settle(); await settle();
        expect(reloads).toBe(acceptedId === "scene-0" ? 1 : 0);
        if (acceptedId === "scene-1") expect(h.of("project_word_counts").length).toBeGreaterThan(counted);
        if (reloadFails) {
          mounted.cancelLeave(); mounted.editor.typeChar("z");
          expect(mounted.editor.serialize()).toBe(draft);
          expect(document.getElementById("open-error")?.textContent).toContain("Restart garret");
        } else {
          const expected = acceptedId === "scene-0" ? body("accepted") : draft;
          expect(mounted.editor.serialize()).toBe(expected);
          expect(mounted.flusher!.revOf("scene-0")).toBe(acceptedId === "scene-0" ? 9 : 8);
          mounted.editor.typeChar("z");
          expect(mounted.editor.serialize()).not.toBe(expected);
        }
      } finally { release(); releaseLoad(); await settle(); mounted.destroy(); }
    });
  }

  test("mirror acceptance refuses a failed save without replacing the draft", async () => {
    shell();
    const h = host({ reject: ["doc_flush"], mirrorRows: [{ id: "scene-0", path: "a.md", was_path: null, state: "prose", title: "Arrival", file_title: null, store_body: body("book"), file_body: body("file"), error: null, can_accept: true, store_underlined: 0, blocked: null, seen: "h1" }] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    try {
      await settle(); mounted.menuActions.openMirrorChanges(); await settle(); await settle();
      mounted.editor.typeChar("x"); const draft = mounted.editor.serialize();
      document.querySelector<HTMLButtonElement>(".mirror-change-accept")?.click();
      await settle(); await settle();
      expect(h.of("mirror_accept")).toHaveLength(0);
      expect(mounted.flusher!.failed()).toBe(true);
      expect(mounted.editor.serialize()).toBe(draft);
      expect(document.getElementById("open-error")?.textContent).toContain("could not be saved");
    } finally { mounted.destroy(); }
  });

  test("mirror undo locks the active editor before drain and blocks a new opener", async () => {
    shell();
    let releaseFlush = (): void => undefined;
    const flushing = new Promise<void>((resolve) => { releaseFlush = resolve; });
    const h = host({
      mirrorRows: [{ id: "scene-0", path: "a.md", was_path: null, state: "prose", title: "Arrival", file_title: null, store_body: body("book"), file_body: body("file"), error: null, can_accept: true, store_underlined: 0, blocked: null, seen: "h1" }],
    });
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "doc_flush") await flushing;
      if (cmd === "mirror_undo_accept") return h.invoke(cmd, args);
      return h.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    await settle();
    mounted.menuActions.openMirrorChanges();
    await settle();
    document.querySelector<HTMLButtonElement>(".mirror-change-accept")?.click();
    await settle();
    await settle();
    await settle();
    expect(document.querySelector<HTMLButtonElement>(".mirror-change-undo")).not.toBeNull();
    mounted.editor.typeChar("x");
    const before = mounted.editor.serialize();
    document.querySelector<HTMLButtonElement>(".mirror-change-undo")?.click();
    await micro();
    mounted.editor.typeChar("y");
    expect(mounted.editor.serialize()).toBe(before);
    const other = document.querySelector<HTMLElement>("[data-item-id='scene-1']");
    expect(other).not.toBeNull();
    other?.click();
    expect(h.of("doc_load").filter((call) => call.args?.itemId === "scene-1")).toHaveLength(0);
    releaseFlush();
    await settle();
    await settle();
    await settle();
    expect(h.of("mirror_undo_accept")).toHaveLength(1);
    expect(h.of("mirror_undo_accept")[0]!.args).toEqual({
      generation: 1, itemId: "scene-0", versionId: 10, snapshotId: 9, acceptedRev: 8,
    });
    expect(mounted.flusher?.revOf("scene-0")).toBe(9);
    const restored = mounted.editor.serialize();
    mounted.editor.typeChar("z");
    expect(mounted.editor.serialize()).not.toBe(restored);
    mounted.destroy();
  });

  test("taking folder words and undoing it both reach an open History panel", async () => {
    shell();
    const h = host({
      mirrorRows: [{ id: "scene-0", path: "a.md", was_path: null, state: "prose", title: "Arrival", file_title: null, store_body: body("book"), file_body: body("file"), error: null, can_accept: true, store_underlined: 0, blocked: null, seen: "h1" }],
    });
    // Both panels are inspectors, so the answer is held until History is the open one.
    let release = (): void => undefined; let wait = Promise.resolve();
    const hold = (): void => { wait = new Promise<void>((resolve) => { release = resolve; }); };
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "mirror_accept" || cmd === "mirror_undo_accept") await wait;
      return h.invoke(cmd, args);
    } }));
    try {
      await settle(); mounted.menuActions.openMirrorChanges(); await settle();
      for (const press of [".mirror-change-accept", ".mirror-change-undo"]) {
        hold(); document.querySelector<HTMLButtonElement>(press)!.click(); await settle();
        mounted.menuActions.openHistory(); await settle(); await settle();
        const reads = h.of("snapshot_list").length;
        release(); await settle(); await settle(); await settle();
        expect(h.of("snapshot_list").length).toBeGreaterThan(reads);
        if (press.endsWith("accept")) { mounted.menuActions.openMirrorChanges(); await settle(); }
      }
    } finally { release(); mounted.destroy(); }
  });

  test("an opener already in flight refuses mirror undo before drain or IPC", async () => {
    shell();
    let releaseOpen = (): void => undefined;
    let openerEntered = false;
    const opening = new Promise<void>((resolve) => { releaseOpen = resolve; });
    const h = host({ mirrorRows: [{ id: "scene-0", path: "a.md", was_path: null, state: "prose", title: "Arrival", file_title: null, store_body: body("book"), file_body: body("file"), error: null, can_accept: true, store_underlined: 0, blocked: null, seen: "h1" }] });
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "doc_load" && args?.itemId === "scene-1") {
        openerEntered = true;
        await opening;
      }
      return h.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    await settle();
    mounted.menuActions.openMirrorChanges();
    await settle();
    document.querySelector<HTMLButtonElement>(".mirror-change-accept")?.click();
    await settle();
    const other = document.querySelector<HTMLElement>("[data-item-id='scene-1']");
    expect(other).not.toBeNull();
    other?.click();
    await micro();
    expect(openerEntered).toBe(true);
    const flushes = h.of("doc_flush").length;
    document.querySelector<HTMLButtonElement>(".mirror-change-undo")?.click();
    await settle();
    expect(h.of("mirror_undo_accept")).toHaveLength(0);
    expect(h.of("doc_flush")).toHaveLength(flushes);
    releaseOpen();
    await settle();
    mounted.destroy();
  });

  test("a failed drain refuses mirror undo and leaves the unsaved editor body alone", async () => {
    shell();
    const h = host({ mirrorRows: [{ id: "scene-0", path: "a.md", was_path: null, state: "prose", title: "Arrival", file_title: null, store_body: body("book"), file_body: body("file"), error: null, can_accept: true, store_underlined: 0, blocked: null, seen: "h1" }] });
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "doc_flush") {
        await h.invoke(cmd, args);
        throw new Error("disk full");
      }
      return h.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    await settle();
    mounted.menuActions.openMirrorChanges();
    await settle();
    document.querySelector<HTMLButtonElement>(".mirror-change-accept")?.click();
    await settle();
    await settle();
    await settle();
    mounted.editor.typeChar("x");
    const unsaved = mounted.editor.serialize();
    document.querySelector<HTMLButtonElement>(".mirror-change-undo")?.click();
    await settle();
    expect(h.of("mirror_undo_accept")).toHaveLength(0);
    expect(mounted.editor.serialize()).toBe(unsaved);
    mounted.destroy();
  });

  test("a deferred undo reply keeps the active editor locked and unlocks after apply", async () => {
    shell();
    let release = (): void => undefined;
    let entered = false;
    const reply = new Promise<void>((resolve) => { release = resolve; });
    const h = host({ mirrorRows: [{ id: "scene-0", path: "a.md", was_path: null, state: "prose", title: "Arrival", file_title: null, store_body: body("book"), file_body: body("file"), error: null, can_accept: true, store_underlined: 0, blocked: null, seen: "h1" }] });
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "mirror_undo_accept") {
        entered = true;
        await reply;
      }
      return h.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    await settle();
    mounted.menuActions.openMirrorChanges();
    await settle();
    document.querySelector<HTMLButtonElement>(".mirror-change-accept")?.click();
    await settle(); await settle(); await settle();
    const undo = document.querySelector<HTMLButtonElement>(".mirror-change-undo");
    expect(undo).not.toBeNull();
    undo?.click();
    await micro();
    expect(entered).toBe(true);
    const locked = mounted.editor.serialize();
    mounted.editor.typeChar("x");
    expect(mounted.editor.serialize()).toBe(locked);
    const other = document.querySelector<HTMLElement>("[data-item-id='scene-1']");
    expect(other).not.toBeNull();
    other!.click();
    await settle();
    expect(h.of("doc_load").filter((call) => call.args?.itemId === "scene-1")).toHaveLength(0);
    release();
    await settle(); await settle();
    const restored = mounted.editor.serialize();
    mounted.editor.typeChar("y");
    expect(mounted.editor.serialize()).not.toBe(restored);
    mounted.destroy();
  });

  test("a background undo leaves the active editor writable and unchanged", async () => {
    shell();
    let release = (): void => undefined;
    let entered = false;
    const reply = new Promise<void>((resolve) => { release = resolve; });
    const h = host({ mirrorRows: [{ id: "scene-1", path: "b.md", was_path: null, state: "prose", title: "Departure", file_title: null, store_body: body("book"), file_body: body("file"), error: null, can_accept: true, store_underlined: 0, blocked: null, seen: "h1" }] });
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "mirror_undo_accept") { entered = true; await reply; }
      return h.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    await settle();
    mounted.menuActions.openMirrorChanges();
    await settle();
    document.querySelector<HTMLButtonElement>(".mirror-change-accept")?.click();
    await settle(); await settle(); await settle();
    const undo = document.querySelector<HTMLButtonElement>(".mirror-change-undo");
    expect(undo).not.toBeNull();
    const before = mounted.editor.serialize();
    undo?.click();
    await micro();
    expect(entered).toBe(true);
    mounted.editor.typeChar("x");
    const typed = mounted.editor.serialize();
    expect(typed).not.toBe(before);
    release();
    await settle(); await settle();
    expect(mounted.editor.serialize()).toBe(typed);
    mounted.destroy();
  });

  test("a host undo refusal unlocks the editor and keeps its handle", async () => {
    shell();
    const h = host({ mirrorRows: [{ id: "scene-0", path: "a.md", was_path: null, state: "prose", title: "Arrival", file_title: null, store_body: body("book"), file_body: body("file"), error: null, can_accept: true, store_underlined: 0, blocked: null, seen: "h1" }] });
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "mirror_undo_accept") throw new Error("conflict");
      return h.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    await settle();
    mounted.menuActions.openMirrorChanges();
    await settle();
    document.querySelector<HTMLButtonElement>(".mirror-change-accept")?.click();
    await settle(); await settle(); await settle();
    const undo = document.querySelector<HTMLButtonElement>(".mirror-change-undo");
    expect(undo).not.toBeNull();
    undo?.click();
    await settle();
    expect(document.querySelector<HTMLButtonElement>(".mirror-change-undo")).not.toBeNull();
    const before = mounted.editor.serialize();
    mounted.editor.typeChar("x");
    expect(mounted.editor.serialize()).not.toBe(before);
    mounted.destroy();
  });

  test("destroy during a deferred undo reply does not apply its late body", async () => {
    shell();
    let release = (): void => undefined;
    let entered = false;
    const reply = new Promise<void>((resolve) => { release = resolve; });
    const h = host({ mirrorRows: [{ id: "scene-0", path: "a.md", was_path: null, state: "prose", title: "Arrival", file_title: null, store_body: body("book"), file_body: body("file"), error: null, can_accept: true, store_underlined: 0, blocked: null, seen: "h1" }] });
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "mirror_undo_accept") { entered = true; await reply; }
      return h.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    await settle();
    mounted.menuActions.openMirrorChanges();
    await settle();
    document.querySelector<HTMLButtonElement>(".mirror-change-accept")?.click();
    await settle(); await settle(); await settle();
    const undo = document.querySelector<HTMLButtonElement>(".mirror-change-undo");
    expect(undo).not.toBeNull();
    undo?.click();
    await micro();
    expect(entered).toBe(true);
    const scheduler = mounted.flusher!;
    const revision = scheduler.revOf("scene-0");
    const editor = mounted.editor;
    const before = editor.serialize();
    mounted.destroy();
    release();
    await settle(); await settle();
    expect(mounted.flusher).toBeNull();
    expect(scheduler.revOf("scene-0")).toBe(revision);
    expect(editor.serialize()).toBe(before);
  });

  test("restoring a snapshot reloads the open scene's notes", async () => {
    // The other replaceDoc path: a snapshot restore goes through
    // reloadOpenDocument rather than applyRestored, and had the same omission.
    shell();
    const h = host({
      comments: { "scene-0": [noteRow] },
      snapshots: [{ id: 5, label: "act one", created_at: 0, documents: 2 }],
    });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    mounted.menuActions.openReference();
    await settle();
    mounted.menuActions.openHistory();
    await settle();
    await settle();
    const numbered = h.of("endnote_context").length;
    const before = h.of("comment_list").length;

    // Armed, then confirmed: a snapshot restore rewrites the whole manuscript
    // and takes two presses.
    const row = document.querySelector<HTMLButtonElement>(".snapshot-row");
    expect(row).not.toBeNull();
    row?.click();
    await settle();
    row?.click();
    await settle();
    await settle();

    expect(h.of("snapshot_restore").length).toBe(1);
    const asked = h.of("comment_list").slice(before).map((c) => c.args?.itemId);
    expect(asked).toContain("scene-0");
    // Earlier scenes may hold other notes now.
    expect(h.of("endnote_context").slice(numbered).map((c) => c.args?.itemId)).toContain("scene-0");
    // History is the inspector and shares the column, so opening it
    // closed the reference rail the restore would otherwise have marked stale.
    expect(document.querySelector<HTMLElement>("#reference-rail")?.hidden).toBe(true);

    mounted.destroy();
  });

  for (const changed of [false, true]) {
    test(`a snapshot restore ${changed ? "replaces a scene it changed" : "keeps the undo history of a scene it left alone"}`, async () => {
      shell();
      const h = host({ snapshots: [{ id: 5, label: "act one", created_at: 0, documents: 2 }] });
      const mounted = await mountProject(deps({ invoke: async (cmd, args) =>
        cmd === "doc_load" && h.of("snapshot_restore").length > 0
          ? { body: body(changed ? "restored" : "xalpha"), rev: changed ? 9 : 8 } : h.invoke(cmd, args) }));
      try {
        await settle();
        mounted.editor.typeChar("x");
        await mounted.flusher?.drain();
        mounted.menuActions.openHistory();
        await settle(); await settle();
        const row = document.querySelector<HTMLButtonElement>(".snapshot-row");
        row?.click(); await settle();
        row?.click(); await settle(); await settle();
        expect(h.of("snapshot_restore")).toHaveLength(1);
        const text = (): string => mounted.editor.serialize();
        expect(text()).toContain(changed ? "restored" : "xalpha");
        mounted.menuActions.undo();
        expect(text()).toContain(changed ? "restored" : '"alpha"');
      } finally { mounted.destroy(); }
    });
  }

  test("only scenes of the manuscript count as writing time", async () => {
    for (const [root, counted] of [["bible", false], ["front", true]] as const) {
      shell();
      const items = [...walk(), { ...walk()[0]!, id: "root", parent_id: null, type: root, title: "Section", depth: 0 },
        { ...walk().find((item) => item.type === "scene")!, id: "inside", parent_id: "root", type: root === "bible" ? "note" : "scene", depth: 1 }];
      const h = host({ items });
      const mounted = await mountProject(deps({ invoke: h.invoke }));
      try {
        await settle();
        mounted.navigator.selectById("inside"); mounted.navigator.activate(); await settle();
        expect(mounted.session!.activeDocId()).toBe("inside");
        mounted.editor.typeChar("x"); await settle();
        expect(h.of("writing_time_note").length > 0).toBe(counted);
      } finally { mounted.destroy(); }
    }
  });

  test("a flush carries the open scene's anchors", async () => {
    shell();
    const h = host({ comments: { "scene-0": [noteRow] } });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();

    mounted.editor.typeChar("x");
    await mounted.flusher?.drain();

    const entries = h.flushed();
    expect(entries.length).toBeGreaterThan(0);
    expect(entries[0]?.comments?.map((c) => c.id)).toEqual([7]);

    mounted.destroy();
  });

  test("a scene with no notes sends nothing about them", async () => {
    // Not an empty list: "there are none" and "I am not tracking these" are
    // different claims, and the host acts on the second by leaving what it holds
    // alone.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();

    mounted.editor.typeChar("x");
    await mounted.flusher?.drain();

    expect(h.flushed()[0]?.comments).toBeUndefined();

    mounted.destroy();
  });

  test("a listing that fails says so and does not fail the document open", async () => {
    // A scene whose notes could not be read is still a scene the writer can
    // write in - turning a comment listing into a failed open would be the
    // larger loss.
    shell();
    const h = host({ reject: ["comment_list"] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();

    expect(bannerIds()).toContain("open-error");
    // And the editor is live: the prose mounted whatever the listing did.
    expect(mounted.editor.serialize().length).toBeGreaterThan(0);

    mounted.destroy();
  });

  test("a listing that lands after the writer moved on is DISCARDED", async () => {
    // Anchors for the wrong scene would underline whatever prose happens to sit
    // at those positions in the one that is open - the one failure this feature
    // must not have. A mutation deleting the guard survived every other test in
    // this file, because nothing else makes the two answers race.
    shell();
    const h = host({
      comments: {
        "scene-0": [noteRow],
        "scene-1": [],
      },
    });
    // A mutable RECORD, not a bare `let`: a local assigned only inside a closure
    // is narrowed to its initializer for the rest of the file, so `release.fn`
    // is the recorded way round the vacuity that produces.
    const release: { fn: (() => void) | null } = { fn: null };
    const held = new Promise<void>((resolve) => {
      release.fn = resolve;
    });
    const invoke = async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
      if (cmd === "comment_list" && args?.itemId === "scene-0") {
        await held;
      }
      return h.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    await settle();
    expect(document.querySelector<HTMLButtonElement>("#scene-notes")?.hidden).toBe(true);

    // The writer opens another scene while scene-0's listing is still in flight.
    const row = document.querySelector('[data-item-id="scene-1"]');
    (row as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();

    release.fn?.();
    await settle();

    expect(mounted.editor.commentAnchors()).toEqual([]);
    expect(document.querySelector<HTMLButtonElement>("#scene-notes")?.hidden).toBe(true);

    mounted.destroy();
  });
});

describe("mountProject recovery", () => {
  // The second copy on this device. The bar says how old it is; File > Back up
  // now takes one on demand. Neither may ever reach the latched save banner:
  // a backup failure leaves the manuscript the writer is looking at untouched.
  const MINUTE = 60_000;

  test("the bar says how old the point on this device is, as the host reports it", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();

    const node = document.getElementById("recovery-indicator");
    expect(node?.textContent).toBe("Recovery point on this device 5 minutes ago");
    expect(node?.getAttribute("role")).toBe("group");
    // Its OWN container. #save-controls is cleared wholesale by
    // createSaveIndicator on every mount, so sharing it would wipe this span.
    expect(document.getElementById("recovery-controls")?.contains(node ?? null)).toBe(true);
    expect(document.getElementById("save-indicator")).not.toBeNull();
    mounted.destroy();
  });

  test("Back up now asks the host and reports it as news, not as an emergency", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    mounted.menuActions.backupNow();
    await settle();

    expect(h.of("project_backup_now")).toHaveLength(1);
    const el = document.getElementById("open-error");
    // The accessible name, which banner() sets to the message alone: textContent
    // also carries the dismiss button's glyph.
    expect(el?.getAttribute("aria-label")).toBe("Recovery point taken on this device.");
    expect(el?.dataset.tone).toBe("success");
    expect(el?.getAttribute("role")).toBe("status");
    mounted.destroy();
  });

  test("a recovery point waits for what was just typed to be saved", async () => {
    shell();
    const h = host();
    const order: string[] = [];
    const invoke = async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
      if (cmd === "doc_flush" || cmd === "project_backup_now") order.push(cmd);
      return h.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    await settle();
    mounted.editor.typeChar("x");
    mounted.menuActions.backupNow();
    await settle();

    expect(order).toEqual(["doc_flush", "project_backup_now"]);
    mounted.destroy();
  });

  test("a recovery point is refused while the latest edits cannot be saved", async () => {
    shell();
    const h = host({ reject: ["doc_flush"] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    mounted.editor.typeChar("x");
    mounted.menuActions.backupNow();
    await settle();

    expect(h.of("project_backup_now")).toHaveLength(0);
    mounted.destroy();
  });

  test("a refused backup is a notice and does NOT latch the save banner", async () => {
    // A backup failure is not a save failure. raiseFailure latches
    // persistError, so routing one through it would suppress the banner for a
    // genuine autosave failure afterwards - the only case that surface exists
    // for - while nothing about the manuscript is at risk.
    shell();
    const h = host({ reject: ["project_backup_now"] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    mounted.menuActions.backupNow();
    await settle();

    const el = document.getElementById("open-error");
    expect(el?.getAttribute("aria-label")).toBe(
      "Could not take a recovery point: project_backup_now refused",
    );
    expect(el?.dataset.tone).toBe("problem");
    expect(el?.getAttribute("role")).not.toBe("alert");
    expect(document.getElementById("persist-error")).toBeNull();
    expect(mounted.persistError()).toBeNull();
    mounted.destroy();
  });

  test("the host's event makes the page re-read the files", async () => {
    // No payload: the files are the source of truth, and a payload can
    // disagree with them.
    shell();
    const h = host();
    // A LIST PER EVENT, not one slot. Two units subscribe to this event now --
    // the same-device indicator and the device-loss one -- and a fixture that
    // kept only the last registration would silently drop the first, which is
    // the fixture lying rather than the page failing. Tauri's own `listen`
    // takes any number of listeners per event.
    const listeners: Record<string, Array<() => void>> = {};
    const mounted = await mountProject(
      deps({
        invoke: h.invoke,
        listen: (event: string, cb: () => void) => {
          (listeners[event] ??= []).push(cb);
          return Promise.resolve(() => undefined);
        },
      }),
    );
    await settle();
    const before = h.of("recovery_status").length;
    const beforeArchive = h.of("archive_status").length;
    expect(before).toBeGreaterThan(0);
    expect(beforeArchive).toBeGreaterThan(0);
    expect(listeners["app://recovery-changed"]?.length).toBe(2);
    for (const cb of listeners["app://recovery-changed"] ?? []) cb();
    await settle();

    expect(h.of("recovery_status").length).toBeGreaterThan(before);
    // The archive area sits INSIDE the directory this event describes, so it
    // re-reads on the same signal.
    expect(h.of("archive_status").length).toBeGreaterThan(beforeArchive);
    mounted.destroy();
  });

  test("the status dot is mounted before the popover and reports the indicators' states", async () => {
    // Three content answers: a verified recovery point (the fixture's default),
    // a verified archive and a current mirror. Quiet is the conjunction, so a
    // dot that ignored any one indicator's onState would still be amber here.
    shell();
    const now = Date.now();
    const h = host({
      archive: { slug: "project", dir: "/archives", newest_verified_ms: now - 60_000, archives: 1 },
      mirror: {
        enabled: true,
        dir: "/mirror",
        files: 4,
        generated_at: now - 60_000,
        last_ok: true,
        last_error: null,
        paused: 0,
        updating: false,
        finding: null,
      },
    });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    const controls = document.getElementById("status-controls");
    expect(controls?.firstElementChild?.querySelector("#status-dot")).not.toBeNull();
    expect(controls?.lastElementChild?.id).toBe("status-popover");
    expect(controls?.children.length).toBe(2);
    await settle();
    expect(document.getElementById("status-dot")?.dataset.state).toBe("quiet");

    mounted.destroy();
    expect(document.getElementById("status-dot")).toBeNull();
    expect(controls?.children.length).toBe(1);
  });

  test("the copies shortcut closes its popover and opens the folder changes", async () => {
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    (document.getElementById("status-dot") as HTMLButtonElement).click();
    const before = h.of("mirror_changes").length;
    const action = document.getElementById("status-open-changes") as HTMLButtonElement;
    action.click();
    await settle();
    expect(document.getElementById("status-popover")?.hidden).toBe(true);
    expect(h.of("mirror_changes").length).toBeGreaterThan(before);
    expect(document.getElementById("mirror-changes")?.hidden).toBe(false);
    mounted.destroy();
    expect(document.getElementById("status-open-changes") === null).toBe(true);
    const after = h.of("mirror_changes").length;
    action.click();
    await settle();
    expect(h.of("mirror_changes").length).toBe(after);
  });

  test("the status dot is neutral, not amber, while copies are only not set up", async () => {
    // The fixture's default: recovery answers protected, and archive_status and
    // mirror_status both reject, which each indicator paints as its negative
    // ("none", "off"). Not set up is neutral, amber is failed,
    // stale or paused.
    shell();
    const h = host();
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    expect(document.getElementById("status-dot")?.dataset.state).toBe("neutral");
    mounted.destroy();
  });

  test("a host that cannot answer leaves the surface alone rather than erroring the mount", async () => {
    shell();
    const h = host({ reject: ["recovery_status"] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();

    expect(document.getElementById("recovery-indicator")?.textContent).toBe(
      "No recovery point on this device",
    );
    expect(document.getElementById("persist-error")).toBeNull();
    mounted.destroy();
  });
});

describe("cast marks in the prose", () => {
  const CAST = [{ id: "m1", kind: "character", name: "Arrival", summary: "", fields: [], aliases: [] }];

  test("MUTATION TARGET: an alias marks the prose too, not only the name", async () => {
    // A `namesForCast` that dropped `m.aliases` passes every other test in
    // this file, because none of the other fixtures carry one.
    shell();
    const withAlias = [
      { id: "m2", kind: "character", name: "Marisol Quillfeather", summary: "", fields: [], aliases: ["Quill"] },
    ];
    const h = host({
      cast: withAlias,
      bodies: { "scene-0": body("Quill arrived at dusk.") },
    });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    const mark = document.querySelector<HTMLElement>(".cast-mark");
    expect(mark).not.toBeNull();
    expect(mark?.dataset.memberId).toBe("m2");
    mounted.destroy();
  });

  test("feeds the plugin the cast list at mount, and a mark is drawn", async () => {
    shell();
    const h = host({ cast: CAST, bodies: { "scene-0": body("Arrival happened at dusk.") } });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    expect(document.querySelectorAll(".cast-mark").length).toBeGreaterThan(0);
    mounted.destroy();
  });

  test("MUTATION TARGET: the preference off leaves no marks in the open scene", async () => {
    shell();
    const h = host({ cast: CAST, bodies: { "scene-0": body("Arrival happened at dusk.") } });
    const mounted = await mountProject(
      deps({ invoke: h.invoke, markCastNames: () => false }),
    );
    await settle();
    expect(document.querySelectorAll(".cast-mark").length).toBe(0);
    mounted.destroy();
  });

  test("BLOCKER: switching scenes keeps the marks, since replaceDoc's fresh EditorState loses the names otherwise", async () => {
    shell();
    const h = host({
      cast: CAST,
      bodies: {
        "scene-0": body("Nothing to mark here."),
        "scene-1": body("Arrival happened at dusk."),
      },
    });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    expect(document.querySelectorAll(".cast-mark").length).toBe(0);

    const row = document.querySelector('[data-item-id="scene-1"]');
    (row as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();

    expect(document.querySelectorAll(".cast-mark").length).toBeGreaterThan(0);
    mounted.destroy();
  });

  test("feeds full, first, and last cast names to the plugin, and the preference toggles them at once", async () => {
    shell();
    const h = host({
      cast: [{ id: "m1", kind: "character", name: "Marisol Quillfeather", summary: "", fields: [], aliases: [] }],
      bodies: { "scene-0": body("Marisol Quillfeather met Marisol and Quillfeather.") },
    });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    expect(document.querySelectorAll(".cast-mark").length).toBe(3);
    mounted.setMarkCastNames(false);
    expect(document.querySelectorAll(".cast-mark").length).toBe(0);
    mounted.setMarkCastNames(true);
    expect(document.querySelectorAll(".cast-mark").length).toBeGreaterThan(0);
    mounted.destroy();
  });
});

describe("mountProject: a timeline opens in the editor pane", () => {
  // ITS OWN ITEMS, not `walk()` widened: a bible root and a timeline appended
  // after the manuscript so the boot document is still the first scene, per
  // `walk()`'s own comment.
  function withTimeline(): ProjectItem[] {
    return [
      ...walk(),
      {
        id: "bible-0",
        parent_id: null,
        type: "bible",
        title: "Bible",
        position: "0002",
        rev: 1,
        state: null,
        depth: 0,
      },
      {
        id: "timeline-0",
        parent_id: "bible-0",
        type: "timeline",
        title: "Timeline",
        position: "0000",
        rev: 1,
        state: null,
        depth: 1,
      },
    ];
  }

  const TIMELINE_BODY = JSON.stringify({
    kind: "timeline",
    version: 1,
    scale: { unit: "day", zero: "", calendar: null, eras: [] },
    tracks: [{ id: "t1", name: "Ines", kind: "thread", colour: 1 }],
    branches: [],
    events: [],
  });

  test("an edited event is saved before the page moves on, and leaving asks about one that cannot be", async () => {
    shell();
    const h = host({ items: withTimeline(), versions: [{ id: 3, created_at: 0, words: 0, snapshot_label: null, snapshot_id: null }],
      bodies: { "scene-0": body("Arrival."), "timeline-0": JSON.stringify({
      ...JSON.parse(TIMELINE_BODY),
      events: [{ id: "v1", title: "Arrival", at: 1, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" }],
    }) } });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle(); await settle();
    const go = async (id: string): Promise<void> => {
      document.querySelector<HTMLElement>(`[data-item-id="${id}"]`)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await settle(); await settle();
    };
    const note = (text: string): void => {
      document.querySelector<HTMLButtonElement>(".tl-event")!.click();
      [...document.querySelectorAll<HTMLButtonElement>("#timeline-card button")].find((b) => b.textContent === "Edit")!.click();
      document.querySelector<HTMLTextAreaElement>("#timeline-card textarea")!.value = text;
    };
    try {
      await go("timeline-0");
      note("before leaving");
      expect(mounted.reviewPending()).toBe(true);
      expect(await mounted.prepareToLeave()).toBe(true);
      await mounted.flusher!.drain();
      expect(h.flushed().at(-1)?.body).toContain("before leaving");
      mounted.cancelLeave();

      note("no track");
      document.querySelector<HTMLInputElement>("#timeline-card [data-track-id]")!.checked = false;
      await go("scene-0");
      expect(mounted.session?.activeDocId()).toBe("timeline-0");
      const staying = mounted.prepareToLeave();
      expect(document.querySelector("dialog.upgrade-prompt p")!.textContent).toContain("Timeline");
      document.querySelectorAll<HTMLButtonElement>("dialog.upgrade-prompt button")[0]!.click();
      expect(await staying).toBe(false);
      expect(document.querySelector<HTMLTextAreaElement>("#timeline-card textarea")!.value).toBe("no track");

      // A restored version would put another event under the form.
      mounted.menuActions.openHistory();
      await settle(); await settle();
      document.querySelector<HTMLButtonElement>(".history-restore")!.click();
      await settle(); await settle();
      expect(h.of("doc_restore")).toHaveLength(0);
      expect(document.querySelector<HTMLTextAreaElement>("#timeline-card textarea")!.value).toBe("no track");

      // On the way to another page the timeline takes nothing more.
      document.querySelector<HTMLInputElement>("#timeline-card [data-track-id]")!.checked = true;
      const going = go("scene-0");
      expect(document.getElementById("timeline-lanes")!.inert).toBe(true);
      await going;
      expect(mounted.session?.activeDocId()).toBe("scene-0");
      expect(h.flushed().some((entry) => entry.body.includes("no track"))).toBe(true);
    } finally { mounted.destroy(); }
  });

  for (const unchanged of [true, false]) {
    test(`a snapshot restore with a newer timeline open ${unchanged ? "leaves it alone" : "refuses one it cannot read"} and ${unchanged ? "counts the book again" : "says so"}`, async () => {
      shell();
      const newer = JSON.stringify({ ...JSON.parse(TIMELINE_BODY), version: 99 });
      const h = host({ items: withTimeline(), snapshots: [{ id: 5, label: "act one", created_at: 0, documents: 2 }],
        bodies: { "scene-0": body("Arrival."), "timeline-0": newer } });
      const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
        const answer = await h.invoke(cmd, args);
        return !unchanged && cmd === "doc_load" && h.of("snapshot_restore").length > 0
          ? { ...(answer as object), rev: 99 } : answer;
      } }));
      try {
        await settle();
        document.querySelector<HTMLElement>('[data-item-id="timeline-0"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await settle(); await settle();
        expect(mounted.session?.activeDocId()).toBe("timeline-0");
        mounted.menuActions.openHistory();
        await settle(); await settle();
        const counted = [h.of("project_word_counts").length, h.of("project_progress").length];
        const row = document.querySelector<HTMLButtonElement>(".snapshot-row");
        row?.click(); await settle();
        row?.click(); await settle(); await settle();
        expect(h.of("snapshot_restore")).toHaveLength(1);
        expect(document.body.textContent!.includes("could not reload it")).toBe(!unchanged);
        if (unchanged) {
          expect(h.of("project_word_counts").length).toBeGreaterThan(counted[0]!);
          expect(h.of("project_progress").length).toBeGreaterThan(counted[1]!);
        }
      } finally { mounted.destroy(); }
    });
  }

  test("clicking the timeline switches to it, hides the prose view, and mounts the lanes", async () => {
    shell();
    const h = host({
      items: withTimeline(),
      bodies: { "scene-0": body("Arrival happened at dusk."), "timeline-0": TIMELINE_BODY },
      comments: {
        "scene-0": [{
          id: 7,
          item_id: "scene-0",
          body: "does she know yet?",
          anchor_from: 1,
          anchor_to: 4,
          quote: "alp",
          orphaned: false,
          resolved: false,
          created_at: 0,
          updated_at: 0,
        }],
      },
    });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    await settle();
    expect(mounted.session?.activeDocId()).toBe("scene-0");
    expect(document.querySelector<HTMLButtonElement>("#scene-notes")?.hidden).toBe(false);

    const row = document.querySelector('[data-item-id="timeline-0"]');
    if (!(row instanceof HTMLElement)) throw new Error("timeline-0 is not mounted");
    row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();

    // THE SWITCH REALLY HAPPENED (unlike an earlier placeholder-only arm): the
    // session names the timeline, the header names it, and its one lane is
    // in the DOM.
    expect(mounted.session?.activeDocId()).toBe("timeline-0");
    expect(document.getElementById("scene-heading")?.textContent).toBe("Timeline");
    expect(document.querySelector("#timeline-view")).not.toBeNull();
    expect(document.querySelectorAll(".timeline-lane")).toHaveLength(1);

    // THE PROSE VIEW IS HIDDEN, NOT DESTROYED: its DOM node is still in
    // #editor, carrying whatever the scene left in it, just not shown.
    const prose = document.querySelector("#editor .ProseMirror");
    expect(prose).not.toBeNull();
    expect((prose as HTMLElement).hidden).toBe(true);
    expect(document.querySelector<HTMLButtonElement>("#scene-notes")?.hidden).toBe(true);
    expect(h.of("comment_list").map((call) => call.args?.itemId)).not.toContain("timeline-0");

    mounted.destroy();
  });

  for (const unsupported of ["node", "mark"] as const) {
    test(`an unsupported scene ${unsupported} keeps the timeline visible and a later scene saves under its own id`, async () => {
      shell();
      const future = JSON.stringify({
        type: "doc",
        content: unsupported === "node"
          ? [{ type: "future-block" }]
          : [{ type: "paragraph", content: [{ type: "text", text: "Future prose", marks: [{ type: "future-mark" }] }] }],
      });
      const h = host({
        items: withTimeline(),
        bodies: {
          "scene-0": body("Arrival happened at dusk."),
          "scene-1": future,
          "timeline-0": TIMELINE_BODY,
        },
      });
      const mounted = await mountProject(deps({ invoke: h.invoke }));
      try {
        await settle();
        mounted.navigator.selectById("timeline-0");
        mounted.navigator.activate();
        await settle();
        const timeline = document.getElementById("timeline-view");
        expect(timeline !== null).toBe(true);
        const outgoing = mounted.editor.serialize();

        mounted.navigator.selectById("scene-1");
        mounted.navigator.activate();
        await settle();
        expect(mounted.session!.activeDocId()).toBe("timeline-0");
        expect(document.getElementById("timeline-view") === timeline).toBe(true);
        expect(document.querySelector<HTMLElement>("#editor .ProseMirror")!.hidden).toBe(true);
        expect(mounted.editor.serialize()).toBe(outgoing);
        expect(labelOf("open-error")?.length).toBeGreaterThan(0);
        expect(h.flushed()).toHaveLength(0);

        // The outgoing timeline still accepts and saves an actual edit.
        const addTrack = [...document.querySelectorAll<HTMLButtonElement>("#timeline-toolbar button")].find(
          (button) => button.textContent === "+ Track",
        )!;
        addTrack.click();
        (document.getElementById("timeline-track-kind-thread") as HTMLButtonElement).click();
        await mounted.session!.flushPending();
        expect(h.flushed().at(-1)?.item_id).toBe("timeline-0");
        expect(JSON.parse(h.flushed().at(-1)!.body).tracks).toHaveLength(2);

        mounted.navigator.selectById("scene-0");
        mounted.navigator.activate();
        await settle();
        expect(mounted.session!.activeDocId()).toBe("scene-0");
        expect(document.getElementById("timeline-view") !== null).toBe(false);
        expect(document.querySelector<HTMLElement>("#editor .ProseMirror")!.hidden).toBe(false);
        // Opening the valid scene must not itself fire an onChange save.
        expect(h.flushed()).toHaveLength(1);
        mounted.editor.typeChar("X");
        await mounted.session!.flushPending();
        expect(h.flushed().map((entry) => entry.item_id)).toEqual(["timeline-0", "scene-0"]);
        expect(h.flushed().at(-1)?.body).toBe(mounted.editor.serialize());
        expect(h.flushed().at(-1)?.body).toContain("X");
      } finally {
        mounted.destroy();
      }
    });
  }

  test("leaving a timeline removes its controls and listeners before the next book mounts", async () => {
    shell();
    const first = host({ items: withTimeline(), bodies: { "timeline-0": TIMELINE_BODY } });
    const a = await mountProject(deps({ invoke: first.invoke }));
    await settle();
    const added = jest.spyOn(document, "addEventListener");
    const removed = jest.spyOn(document, "removeEventListener");
    let b: MountedProject | null = null;
    try {
      a.navigator.selectById("timeline-0");
      a.navigator.activate();
      await settle();
      expect(document.querySelectorAll("#timeline-view").length).toBe(1);
      const timelineKeys = added.mock.calls.filter(([type]) => type === "keydown");
      expect(timelineKeys.length).toBeGreaterThanOrEqual(2);
      expect(await a.prepareToLeave()).toBe(true);
      await a.session!.flushPending();
      a.destroy();
      expect(document.querySelectorAll("#timeline-view, #timeline-branch-form, #timeline-track-kind-menu").length).toBe(0);
      expect(document.getElementById("editor")!.classList.contains("timeline-open")).toBe(false);
      for (const [type, listener, options] of timelineKeys) {
        expect(removed.mock.calls.some(([removedType, removedListener, removedOptions]) =>
          removedType === type && removedListener === listener && removedOptions === options)).toBe(true);
      }
      const second = host({ bodies: { "scene-0": body("The second book.") } });
      b = await mountProject(deps({ invoke: second.invoke, generation: 2 }));
      await settle();
      expect(document.querySelectorAll("#editor .ProseMirror").length).toBe(1);
      expect(document.querySelector<HTMLElement>("#editor .ProseMirror")!.hidden).toBe(false);
      b.editor!.typeChar("x");
      await b.session!.flushPending();
      expect(second.flushed().at(-1)?.body).toContain("x");
      expect(first.flushed()).toHaveLength(0);
    } finally {
      a.destroy();
      b?.destroy();
      added.mockRestore();
      removed.mockRestore();
    }
  });

  for (const operation of ["undo", "redo", "replace one", "replace all"] as const) {
    test(`prose ${operation} preserves the hidden scene and timeline through flush and reopen`, async () => {
      shell();
      const timelineBody = JSON.stringify({
        ...JSON.parse(TIMELINE_BODY),
        events: [{ id: "event-1", title: "Arrival", at: 3, until: null, tracks: ["t1"],
          branch: null, scene: "scene-0", cast: [], note: "Keep the event and its scene link." }],
      });
      const saved: Record<string, string> = { "scene-0": body("Arrival happened at dusk."), "timeline-0": timelineBody };
      const h = host({ items: withTimeline(), bodies: saved });
      const invoke: Host["invoke"] = async (cmd, args) => {
        const answer = await h.invoke(cmd, args);
        if (cmd === "doc_flush") {
          for (const entry of (args?.entries ?? []) as FlushEntry[]) saved[entry.item_id] = entry.body;
        }
        return answer;
      };
      let mounted = await mountProject(deps({ invoke }));
      await settle();
      const original = mounted.editor.serialize();
      mounted.editor.typeChar("X");
      const edited = mounted.editor.serialize();
      expect(edited).not.toBe(original);
      mounted.menuActions.undo();
      expect(mounted.editor.serialize()).toBe(original);
      mounted.menuActions.redo();
      expect(mounted.editor.serialize()).toBe(edited);
      // A retained redo stack must be live too: otherwise a broken Redo
      // handler would pass simply because there was nothing left to redo.
      if (operation === "redo") mounted.menuActions.undo();
      const outgoing = mounted.editor.serialize();
      expect(outgoing).toBe(operation === "redo" ? original : edited);
      await mounted.session!.flushPending();

      // Leave a real selected occurrence and history in the retained view.
      expect(mounted.editor.revealMatch("Arrival")).toBe(true);
      mounted.menuActions.openReplace();
      (document.getElementById("find-query") as HTMLInputElement).value = "Arrival";
      (document.getElementById("find-replace") as HTMLInputElement).value = "Departure";
      document.querySelector<HTMLElement>('[data-item-id="timeline-0"]')!.click();
      await settle();
      expect(mounted.session!.activeDocId()).toBe("timeline-0");
      if (operation === "undo") mounted.menuActions.undo();
      else if (operation === "redo") mounted.menuActions.redo();
      else {
        mounted.menuActions.openReplace();
        document.getElementById(operation === "replace one" ? "find-replace-one" : "find-replace-all")!.click();
      }
      await mounted.session!.flushPending();
      expect(mounted.editor.serialize()).toBe(outgoing);
      expect(saved["scene-0"]).toBe(outgoing);
      expect(saved["timeline-0"]).toBe(timelineBody);
      mounted.destroy();
      tearDownShell();
      shell();
      mounted = await mountProject(deps({ invoke }));
      await settle();
      expect(mounted.editor.serialize()).toBe(outgoing);
      document.querySelector<HTMLElement>('[data-item-id="timeline-0"]')!.click();
      await settle();
      expect(mounted.session!.activeDocId()).toBe("timeline-0");
      expect(document.querySelectorAll(".timeline-lane")).toHaveLength(1);
      await mounted.session!.flushPending();
      expect(saved).toEqual({ "scene-0": outgoing, "timeline-0": timelineBody });
      mounted.destroy();
    });
  }

  test("a mutation on the timeline flushes under the timeline's own id, not the scene's", async () => {
    shell();
    const h = host({
      items: withTimeline(),
      bodies: { "scene-0": body("Arrival happened at dusk."), "timeline-0": TIMELINE_BODY },
    });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    const row = document.querySelector('[data-item-id="timeline-0"]');
    (row as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();

    const addTrack = [...document.querySelectorAll("#timeline-toolbar button")].find(
      (b) => b.textContent === "+ Track",
    );
    if (!(addTrack instanceof HTMLElement)) throw new Error("+ Track is not mounted");
    addTrack.click();
    (document.getElementById("timeline-track-kind-thread") as HTMLButtonElement).click();
    await mounted.flusher?.drain();

    const flushed = h.flushed();
    expect(flushed).toHaveLength(1);
    expect(flushed[0]?.item_id).toBe("timeline-0");
    const parsed = JSON.parse(String(flushed[0]?.body));
    expect(parsed.tracks).toHaveLength(2);
    // MUTATION TARGET 7: the flush must carry no comment position list.
    expect(flushed[0]?.comments).toBeUndefined();

    mounted.destroy();
  });

  test("switching back to the scene leaves the lanes in #editor for nobody (mutation target 6)", async () => {
    shell();
    const h = host({
      items: withTimeline(),
      bodies: { "scene-0": body("Arrival happened at dusk."), "timeline-0": TIMELINE_BODY },
    });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    const timelineRow = document.querySelector('[data-item-id="timeline-0"]');
    (timelineRow as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    expect(document.querySelector("#timeline-view")).not.toBeNull();

    const sceneRow = document.querySelector('[data-item-id="scene-0"]');
    (sceneRow as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();

    expect(mounted.session?.activeDocId()).toBe("scene-0");
    // A BOOLEAN, NOT THE RAW NODE (a mutant hang, chased and fixed
    // here): with the mount-teardown lines removed from project.ts's wrapped
    // replaceDoc, this assertion genuinely FAILS -- `#timeline-view` is still
    // in the DOM -- and asserting `toBeNull()` against the live element (a
    // mounted timeline with its lanes, toolbar and listeners) sent bun's
    // failure-diff printer into a walk so slow it never returned within any
    // timeout this suite used (measured: a bare div's failure prints in
    // 80ms; a freshly mounted, otherwise-empty timeline's failure took 3.3s;
    // the real fixture's fuller DOM never finished). Not an infinite loop --
    // catastrophically slow synchronous pretty-printing of a large DOM
    // subtree, indistinguishable from a hang to a per-test timeout, a pty
    // run, or a heartbeat timer, because none of them ever get the thread
    // back. Comparing a boolean keeps a genuine failure here a FAILURE, not
    // a hang, whatever the pretty-printer would have made of the node.
    expect(document.querySelector("#timeline-view") !== null).toBe(false);
    const prose = document.querySelector("#editor .ProseMirror");
    expect(prose).not.toBeNull();
    expect((prose as HTMLElement).hidden).toBe(false);

    mounted.destroy();
  });

  test("Add comment while a timeline is open raises timeline.no-comments instead of opening the panel", async () => {
    shell();
    const h = host({
      items: withTimeline(),
      bodies: { "scene-0": body("Arrival happened at dusk."), "timeline-0": TIMELINE_BODY },
    });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    const row = document.querySelector('[data-item-id="timeline-0"]');
    (row as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();

    mounted.menuActions.addComment();

    expect(bannerIds()).toContain("open-error");
    expect(labelOf("open-error")).toBe("A timeline cannot carry a comment.");
    expect(document.getElementById("comments-panel")?.hidden).not.toBe(false);

    mounted.destroy();
  });

  // BLOCKER (review): applyRestored and reloadOpenDocument both called
  // readableBody() on the new body regardless of type, which is always
  // null for a timeline -- so a restore over an open timeline raised a
  // false "could not be read" AND skipped flusher.register, leaving the
  // scheduler holding the PRE-restore rev. The writer's very next edit to
  // the very body the host had just restored would have been refused as a
  // Conflict.
  test("restoring a version over an open timeline repaints it and registers the new rev", async () => {
    shell();
    const RESTORED = JSON.stringify({
      kind: "timeline",
      version: 1,
      scale: { unit: "day", zero: "", calendar: null, eras: [] },
      tracks: [{ id: "t1", name: "Ines", kind: "thread", colour: 1 }, { id: "t2", name: "Restored track", kind: "thread", colour: 2 }],
      branches: [],
      events: [],
    });
    const h = host({
      items: withTimeline(),
      bodies: { "scene-0": body("Arrival happened at dusk."), "timeline-0": TIMELINE_BODY },
      versions: [{ id: 3, created_at: 0, words: 0, snapshot_label: null, snapshot_id: null }],
      restoreBody: RESTORED,
      docRev: 7,
    });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    const row = document.querySelector('[data-item-id="timeline-0"]');
    (row as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    expect(bannerIds()).not.toContain("open-error");

    mounted.menuActions.openHistory();
    await settle();
    await settle();
    const restore = document.querySelector<HTMLButtonElement>(".history-restore");
    expect(restore).not.toBeNull();
    restore?.click();
    await settle();
    await settle();

    expect(h.of("doc_restore").length).toBe(1);
    // NO FALSE NOTICE: "open-error" is the one banner id both a failure
    // notice and a plain announcement share (banner.ts's own dual use), so
    // the check is the TONE, not mere presence -- a healthy restored
    // timeline must not raise project.error.unreadable-body's "problem"
    // tone.
    expect(document.getElementById("open-error")?.dataset.tone).not.toBe("problem");
    // REGISTERED: the scheduler holds the RESTORED rev, not the stale one --
    // this is what a Conflict on the writer's next edit would otherwise
    // come from.
    expect(mounted.flusher?.revOf("timeline-0")).toBe(8);
    // REPAINTED: the restored track is on screen.
    expect(document.querySelectorAll(".timeline-lane")).toHaveLength(2);

    mounted.destroy();
  });

  test("accepting a mirror change over an open timeline repaints it and registers the new rev", async () => {
    shell();
    const ACCEPTED = JSON.stringify({
      kind: "timeline",
      version: 1,
      scale: { unit: "day", zero: "", calendar: null, eras: [] },
      tracks: [
        { id: "t1", name: "Ines", kind: "thread", colour: 1 },
        { id: "t2", name: "Taken in", kind: "thread", colour: 2 },
        { id: "t3", name: "A third", kind: "thread", colour: 3 },
      ],
      branches: [],
      events: [],
    });
    const h = host({
      items: withTimeline(),
      // reloadOpenDocument re-reads through doc_load, not through
      // mirror_accept's own answer, so this fixture's `bodies` entry is
      // what the accepted content actually comes back as.
      bodies: { "scene-0": body("Arrival happened at dusk."), "timeline-0": ACCEPTED },
      mirrorRows: [
        {
          id: "timeline-0",
          path: "bible/timeline.json",
          was_path: null,
          state: "prose",
          title: "Timeline",
          file_title: null,
          store_body: TIMELINE_BODY,
          file_body: ACCEPTED,
          error: null,
          can_accept: true,
          store_underlined: 0,
          blocked: null, seen: "h1",
        },
      ],
      mirrorAcceptBody: ACCEPTED,
      docRev: 7,
    });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();
    const row = document.querySelector('[data-item-id="timeline-0"]');
    (row as HTMLElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();

    mounted.menuActions.openMirrorChanges();
    await settle();
    await settle();
    const accept = document.querySelector<HTMLButtonElement>(".mirror-change-accept");
    expect(accept).not.toBeNull();
    accept?.click();
    await settle();
    await settle();
    await settle();

    expect(h.of("mirror_accept").length).toBe(1);
    expect(document.getElementById("open-error")?.dataset.tone).not.toBe("problem");
    // reloadOpenDocument re-reads through doc_load (docRev unchanged by
    // mirror_accept's own fixture answer here), and registers it.
    expect(mounted.flusher?.revOf("timeline-0")).toBe(7);
    expect(document.querySelectorAll(".timeline-lane")).toHaveLength(3);

    mounted.destroy();
  });

  test("a prose restore is unchanged: readableBody still runs and the scene still repaints", async () => {
    shell();
    const h = host({
      bodies: { "scene-0": body("Arrival happened at dusk.") },
      versions: [{ id: 3, created_at: 0, words: 12, snapshot_label: null, snapshot_id: null }],
      docRev: 7,
    });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    await settle();

    mounted.menuActions.openHistory();
    await settle();
    await settle();
    const restore = document.querySelector<HTMLButtonElement>(".history-restore");
    expect(restore).not.toBeNull();
    restore?.click();
    await settle();
    await settle();

    expect(h.of("doc_restore").length).toBe(1);
    expect(document.getElementById("open-error")?.dataset.tone).not.toBe("problem");
    expect(mounted.flusher?.revOf("scene-0")).toBe(8);
    expect(mounted.editor.serialize()).toContain("restored");

    mounted.destroy();
  });
});

describe("saved-word statistics commands", () => {
  const mirrorRow = { id: "scene-0", path: "a.md", was_path: null, state: "prose", title: "Arrival", file_title: null, store_body: body("book"), file_body: body("file"), error: null, can_accept: true, store_underlined: 0, blocked: null, seen: "h1" };
  const button = (id: string) => document.getElementById(id) as HTMLButtonElement | null;

  test("pause locks the editor, drains, then tells the host; scene opening waits it out", async () => {
    shell();
    let releaseFlush = (): void => undefined;
    const flushing = new Promise<void>((resolve) => { releaseFlush = resolve; });
    const order: string[] = [];
    const h = host();
    let hold = false;
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "doc_flush" || cmd === "project_source_words_collecting") order.push(cmd);
      if (cmd === "doc_flush" && hold) await flushing;
      return h.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    await settle();
    mounted.menuActions.openStatistics();
    await settle(); await settle();
    expect(button("stats-sources-collect")?.textContent).toBe("Pause counting saved words");
    mounted.editor.typeChar("x");
    hold = true;
    button("stats-sources-collect")?.click();
    await micro();
    const locked = mounted.editor.serialize();
    mounted.editor.typeChar("y");
    expect(mounted.editor.serialize()).toBe(locked);
    document.querySelector<HTMLElement>("[data-item-id='scene-1']")?.click();
    await micro();
    expect(h.of("doc_load").filter((call) => call.args?.itemId === "scene-1")).toHaveLength(0);
    expect(h.of("project_source_words_collecting")).toHaveLength(0);
    releaseFlush();
    await settle(); await settle(); await settle();
    expect(order).toEqual(["doc_flush", "project_source_words_collecting"]);
    expect(h.of("project_source_words_collecting")[0]!.args).toEqual({ generation: 1, collecting: false });
    expect(button("stats-sources-collect")?.textContent).toBe("Resume counting saved words");
    const after = mounted.editor.serialize();
    mounted.editor.typeChar("z");
    expect(mounted.editor.serialize()).not.toBe(after);
    mounted.destroy();
  });

  test("mirror undo is refused while a statistics command is running", async () => {
    shell();
    let release = (): void => undefined;
    const reply = new Promise<void>((resolve) => { release = resolve; });
    const h = host({ mirrorRows: [mirrorRow] });
    let entered = false;
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "project_source_words_reset") { entered = true; await reply; }
      return h.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    await settle();
    mounted.menuActions.openMirrorChanges();
    await settle();
    document.querySelector<HTMLButtonElement>(".mirror-change-accept")?.click();
    await settle(); await settle(); await settle();
    expect(document.querySelector<HTMLButtonElement>(".mirror-change-undo")).not.toBeNull();
    mounted.menuActions.openStatistics();
    await settle(); await settle();
    button("stats-sources-reset")?.click();
    button("stats-sources-reset-confirm")?.click();
    await settle();
    expect(entered).toBe(true);
    document.querySelector<HTMLButtonElement>(".mirror-change-undo")?.click();
    await settle();
    expect(h.of("mirror_undo_accept")).toHaveLength(0);
    release();
    await settle(); await settle();
    expect(h.of("project_source_words_reset")[0]!.args).toEqual({ generation: 1 });
    mounted.destroy();
  });

  test("a failed save refuses the command, says so, and gives the editor back", async () => {
    shell();
    const h = host();
    let failFlush = false;
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "doc_flush" && failFlush) {
        await h.invoke(cmd, args);
        throw new Error("disk full");
      }
      return h.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    await settle();
    mounted.menuActions.openStatistics();
    await settle(); await settle();
    failFlush = true;
    mounted.editor.typeChar("x");
    button("stats-sources-collect")?.click();
    await settle(); await settle(); await settle();
    expect(h.of("project_source_words_collecting")).toHaveLength(0);
    expect(document.getElementById("stats-sources-error")?.textContent).toContain("could not be saved");
    const before = mounted.editor.serialize();
    mounted.editor.typeChar("y");
    expect(mounted.editor.serialize()).not.toBe(before);
    mounted.destroy();
  });

  test("a host refusal gives the editor back", async () => {
    shell();
    const h = host();
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "project_source_words_collecting") throw new Error("stale generation");
      return h.invoke(cmd, args);
    };
    const mounted = await mountProject(deps({ invoke }));
    await settle();
    mounted.menuActions.openStatistics();
    await settle(); await settle();
    button("stats-sources-collect")?.click();
    await settle(); await settle(); await settle();
    expect(document.getElementById("stats-sources-error")?.textContent).toContain("stale generation");
    const before = mounted.editor.serialize();
    mounted.editor.typeChar("y");
    expect(mounted.editor.serialize()).not.toBe(before);
    mounted.destroy();
  });

  const watchRejections = (): { seen: unknown[]; stop(): void } => {
    const seen: unknown[] = [];
    const on = (reason: unknown): void => { seen.push(reason); };
    process.on("unhandledRejection", on);
    return { seen, stop: () => process.off("unhandledRejection", on) };
  };

  test("destroying the book while saves drain skips the host call and throws nothing", async () => {
    shell();
    let releaseFlush = (): void => undefined;
    const flushing = new Promise<void>((resolve) => { releaseFlush = resolve; });
    const h = host();
    let hold = false;
    let flushEntered = false;
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "doc_flush" && hold) { flushEntered = true; await flushing; }
      return h.invoke(cmd, args);
    };
    const rejections = watchRejections();
    try {
      const mounted = await mountProject(deps({ invoke }));
      await settle();
      mounted.menuActions.openStatistics();
      await settle(); await settle();
      mounted.editor.typeChar("x");
      hold = true;
      button("stats-sources-collect")?.click();
      await settle();
      expect(flushEntered).toBe(true);
      mounted.destroy();
      releaseFlush();
      await settle(); await settle(); await settle();
      expect(h.of("project_source_words_collecting")).toHaveLength(0);
      expect(rejections.seen).toEqual([]);
    } finally {
      rejections.stop();
    }
  });

  test("destroying the book while the host call is pending ignores its answer and throws nothing", async () => {
    shell();
    let release = (): void => undefined;
    const reply = new Promise<void>((resolve) => { release = resolve; });
    const h = host();
    let entered = false;
    const invoke: Host["invoke"] = async (cmd, args) => {
      if (cmd === "project_source_words_collecting") { entered = true; await reply; }
      return h.invoke(cmd, args);
    };
    const rejections = watchRejections();
    try {
      const mounted = await mountProject(deps({ invoke }));
      await settle();
      mounted.menuActions.openStatistics();
      await settle(); await settle();
      button("stats-sources-collect")?.click();
      await settle();
      expect(entered).toBe(true);
      const editor = mounted.editor;
      mounted.destroy();
      const asked = h.of("project_progress").length;
      release();
      await settle(); await settle(); await settle();
      expect(h.of("project_source_words_collecting")).toHaveLength(1);
      expect(h.of("project_progress")).toHaveLength(asked);
      expect(document.getElementById("stats-panel")).toBeNull();
      const before = editor.serialize();
      editor.typeChar("y");
      expect(editor.serialize()).toBe(before);
      expect(rejections.seen).toEqual([]);
    } finally {
      rejections.stop();
    }
  });

  test("another book's panel starts from its own state, with nothing armed", async () => {
    shell();
    const first = host({ collecting: false });
    const a = await mountProject(deps({ invoke: first.invoke }));
    await settle();
    a.menuActions.openStatistics();
    await settle(); await settle();
    expect(button("stats-sources-collect")?.textContent).toBe("Resume counting saved words");
    button("stats-sources-reset")?.click();
    a.destroy();
    expect(document.getElementById("stats-sources-controls")).toBeNull();

    const second = host();
    const b = await mountProject(deps({ invoke: second.invoke, generation: 2 }));
    await settle();
    b.menuActions.openStatistics();
    await settle(); await settle();
    expect(button("stats-sources-collect")?.textContent).toBe("Pause counting saved words");
    expect(document.getElementById("stats-sources-reset-confirm-group")?.hidden).toBe(true);
    button("stats-sources-collect")?.click();
    await settle(); await settle();
    expect(first.of("project_source_words_collecting")).toHaveLength(0);
    expect(second.of("project_source_words_collecting")[0]!.args).toEqual({ generation: 2, collecting: false });
    b.destroy();
  });
});

describe("History persistence and operation ownership", () => {
  const versions = [{ id: 3, created_at: 0, words: 1, snapshot_label: null, snapshot_id: null }];
  const snapshots = [{ id: 5, label: "act one", created_at: 0, documents: 2 }];
  function deferred() {
    let release = (): void => undefined;
    const promise = new Promise<void>((resolve) => { release = resolve; });
    return { promise, release };
  }
  function gate() { return { entered: deferred(), reply: deferred() }; }
  function storedHost(opts: HostOpts = {}) {
    const fallback = host({ versions, snapshots, ...opts });
    const calls: Call[] = [];
    const docs = new Map((opts.items ?? walk()).filter((item) => item.type === "scene" || item.type === "timeline")
      .map((item) => [item.id, { body: opts.bodies?.[item.id] ?? body(item.id), rev: 7 }]));
    const holds = new Map<string, ReturnType<typeof gate>>();
    const failures = new Set<string>();
    const invoke: Host["invoke"] = async (cmd, args) => {
      calls.push({ cmd, args });
      const hold = holds.get(cmd);
      if (hold) { hold.entered.release(); await hold.reply.promise; }
      if (failures.has(cmd)) throw new Error("disk full");
      if (cmd === "doc_load") return { ...docs.get(String(args?.itemId))! };
      if (cmd === "doc_flush") return (args?.entries as FlushEntry[]).map((entry) => {
        const doc = docs.get(entry.item_id)!;
        if (entry.base_rev !== doc.rev) throw new Error("Conflict");
        doc.body = entry.body;
        return { item_id: entry.item_id, rev: ++doc.rev };
      });
      if (cmd === "doc_restore") {
        const doc = docs.get(String(args?.itemId))!;
        if (args?.baseRev !== doc.rev) throw new Error("Conflict");
        doc.body = opts.restoreBody ?? body("restored");
        doc.rev++;
        return { ...doc };
      }
      if (cmd === "snapshot_restore") {
        for (const [itemId, doc] of docs) {
          doc.body = opts.items?.find((item) => item.id === itemId)?.type === "timeline" ? opts.restoreBody! : body("snapshot restored");
          doc.rev++;
        }
        return { documents: docs.size, covered: docs.size };
      }
      if (cmd === "snapshot_create") return { id: 6, label: args?.label, created_at: 0, documents: docs.size };
      if (cmd === "doc_version_body") return body("old words");
      return fallback.invoke(cmd, args);
    };
    const of = (cmd: string) => calls.filter((call) => call.cmd === cmd);
    return { invoke, calls, docs, holds, failures, of };
  }
  async function openHistory(mounted: MountedProject): Promise<void> {
    mounted.menuActions.openHistory(); await settle(); await settle();
  }
  function press(action: "restore" | "snapshot" | "take" | "compare"): void {
    if (action === "take") {
      (document.getElementById("snapshot-name") as HTMLInputElement).value = "checkpoint";
      document.getElementById("snapshot-take")!.click();
    } else if (action === "snapshot") {
      const button = document.querySelector<HTMLButtonElement>(".snapshot-row")!;
      button.click(); button.click();
    } else document.querySelector<HTMLButtonElement>(action === "restore" ? ".history-restore" : ".history-compare")!.click();
  }
  async function assertOwned(mounted: MountedProject): Promise<void> {
    const before = mounted.editor.serialize();
    mounted.editor.typeChar("x");
    expect(mounted.editor.serialize()).toBe(before);
    mounted.navigator.selectById("scene-1"); mounted.navigator.activate(); await micro();
    expect(mounted.session!.activeDocId()).toBe("scene-0");
    expect(await mounted.prepareToLeave()).toBe(false);
    mounted.cancelLeave();
    mounted.editor.typeChar("y");
    expect(mounted.editor.serialize()).toBe(before);
  }

  test("an open history panel shows the version a save just made", async () => {
    shell(); const h = storedHost(); let id = 1;
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "doc_versions") return [{ id, created_at: 0, words: 1, snapshot_label: null, snapshot_id: null }];
      return h.invoke(cmd, args);
    } }));
    try {
      await openHistory(mounted);
      const shown = () => document.querySelector<HTMLElement>(".history-row")?.dataset.versionId;
      expect(shown()).toBe("1");
      id = 2; mounted.editor.typeChar("x");
      await mounted.flusher!.drain(); await settle();
      expect(shown()).toBe("2");
    } finally { mounted.destroy(); }
  });

  for (const action of ["restore", "snapshot", "take", "compare"] as const) {
    test(`${action} refuses a failed real save and retains the writer's body`, async () => {
      shell(); const h = storedHost(); const mounted = await mountProject(deps({ invoke: h.invoke }));
      try {
        await openHistory(mounted);
        mounted.editor.typeChar("x"); const edited = mounted.editor.serialize();
        const loaded = h.of("doc_load").length;
        h.failures.add("doc_flush"); press(action); await settle(); await settle();
        expect(mounted.flusher!.failed()).toBe(true);
        expect(mounted.flusher!.dirtyCount()).toBe(1);
        expect(mounted.editor.serialize()).toBe(edited);
        expect(h.of("doc_restore")).toHaveLength(0);
        expect(h.of("snapshot_restore")).toHaveLength(0);
        expect(h.of("snapshot_create")).toHaveLength(0);
        expect(h.of("doc_version_body")).toHaveLength(0);
        expect(h.of("doc_load")).toHaveLength(loaded);
        expect(document.getElementById("open-error")?.dataset.tone).toBe("problem");
      } finally { mounted.destroy(); }
    });
  }

  test("the persistence latch refuses History even when the scheduler has not failed", async () => {
    shell(); const h = storedHost(); const mounted = await mountProject(deps({ invoke: h.invoke }));
    try {
      await openHistory(mounted); mounted.raiseFailure("disk full"); press("restore"); await settle();
      expect(mounted.flusher!.failed()).toBe(false);
      expect(h.of("doc_restore")).toHaveLength(0);
      expect(document.getElementById("open-error")?.dataset.tone).toBe("problem");
    } finally { mounted.destroy(); }
  });

  test("a restore owns drain, host response and the next saved revision", async () => {
    shell(); const h = storedHost(); const mounted = await mountProject(deps({ invoke: h.invoke }));
    const flush = gate(); const restore = gate();
    try {
      await openHistory(mounted); mounted.editor.typeChar("a");
      h.holds.set("doc_flush", flush); h.holds.set("doc_restore", restore);
      press("restore"); await flush.entered.promise; await assertOwned(mounted);
      expect(h.of("doc_restore")).toHaveLength(0);
      flush.reply.release(); await restore.entered.promise; await assertOwned(mounted);
      press("restore"); mounted.menuActions.openReviewProposals(); await micro();
      expect(h.of("doc_restore")).toHaveLength(1);
      expect(h.of("review_state")).toHaveLength(0);
      expect(h.of("doc_restore")[0]!.args).toEqual({ itemId: "scene-0", versionId: 3, baseRev: 8 });
      restore.reply.release(); await settle(); await settle();
      expect(mounted.editor.serialize()).toBe(body("restored"));
      expect(mounted.flusher!.revOf("scene-0")).toBe(9);
      expect(h.docs.get("scene-1")!.body).toBe(body("scene-1"));
      mounted.editor.typeChar("b"); await mounted.session!.flushPending();
      const entry = (h.of("doc_flush").at(-1)!.args!.entries as FlushEntry[])[0]!;
      expect(entry.item_id).toBe("scene-0"); expect(entry.base_rev).toBe(9);
      expect(h.docs.get("scene-0")!.body).toBe(mounted.editor.serialize());
    } finally { flush.reply.release(); restore.reply.release(); mounted.destroy(); }
  });

  test("a version list cannot restore a different document after navigation", async () => {
    shell(); const h = storedHost(); const mounted = await mountProject(deps({ invoke: h.invoke }));
    const list = gate();
    try {
      await openHistory(mounted);
      expect(document.querySelector(".history-restore")).not.toBeNull();
      h.holds.set("doc_versions", list);
      mounted.navigator.selectById("scene-1"); mounted.navigator.activate(); await settle();
      expect(mounted.session!.activeDocId()).toBe("scene-1");
      expect(document.querySelector(".history-restore")).toBeNull();
    } finally { list.reply.release(); mounted.destroy(); }
  });

  test("a snapshot restore remains owned until its changed body reloads", async () => {
    shell(); const h = storedHost(); const mounted = await mountProject(deps({ invoke: h.invoke }));
    const restore = gate(); const load = gate();
    try {
      await openHistory(mounted); h.holds.set("snapshot_restore", restore); h.holds.set("doc_load", load);
      press("snapshot"); await restore.entered.promise; await assertOwned(mounted);
      restore.reply.release(); await load.entered.promise; await assertOwned(mounted);
      expect(h.docs.get("scene-0")!.body).toBe(body("snapshot restored"));
      load.reply.release(); await settle(); await settle();
      expect(mounted.editor.serialize()).toBe(body("snapshot restored"));
      mounted.editor.typeChar("z"); await mounted.session!.flushPending();
      expect((h.of("doc_flush").at(-1)!.args!.entries as FlushEntry[])[0]!.base_rev).toBe(8);
      expect(h.docs.get("scene-0")!.body).toBe(mounted.editor.serialize());
    } finally { restore.reply.release(); load.reply.release(); mounted.destroy(); }
  });

  for (const phase of ["doc_flush", "doc_restore", "doc_load"] as const) {
    test(`destroy during History ${phase} ignores later reconciliation`, async () => {
      shell(); const h = storedHost(); const mounted = await mountProject(deps({ invoke: h.invoke }));
      const hold = gate();
      try {
        await openHistory(mounted);
        if (phase === "doc_flush") mounted.editor.typeChar("x");
        h.holds.set(phase, hold); press(phase === "doc_load" ? "snapshot" : "restore");
        await hold.entered.promise; mounted.destroy();
        const before = mounted.editor.serialize(); hold.reply.release(); await settle(); await settle();
        expect(mounted.editor.serialize()).toBe(before);
        expect(bannerIds()).toHaveLength(0);
        if (phase === "doc_flush") expect(h.of("doc_restore")).toHaveLength(0);
      } finally { hold.reply.release(); mounted.destroy(); }
    });
  }

  for (const action of ["restore", "snapshot"] as const) {
    test(`${action} keeps stale prose locked when a written result cannot be reconciled`, async () => {
      shell(); const h = storedHost({ restoreBody: "invalid" });
      const mounted = await mountProject(deps({ invoke: h.invoke }));
      try {
        await openHistory(mounted);
        if (action === "snapshot") h.failures.add("doc_load");
        const before = mounted.editor.serialize(); press(action); await settle(); await settle();
        mounted.cancelLeave(); mounted.editor.typeChar("x");
        expect(mounted.editor.serialize()).toBe(before);
        expect(mounted.flusher!.dirtyCount()).toBe(0);
        expect(document.getElementById("open-error")?.dataset.tone).toBe("problem");
        expect(document.getElementById("open-error")?.textContent).toContain("Restart garret before editing this book");
      } finally { mounted.destroy(); }
    });
  }

  test("a source command and History exclude each other before draining", async () => {
    shell(); const h = storedHost(); const mounted = await mountProject(deps({ invoke: h.invoke }));
    const source = gate(); const restore = gate();
    try {
      mounted.menuActions.openStatistics(); await settle(); await settle();
      const collect = document.getElementById("stats-sources-collect") as HTMLButtonElement;
      h.holds.set("project_source_words_collecting", source); collect.click(); await source.entered.promise;
      await openHistory(mounted); press("restore"); await settle();
      expect(h.of("doc_restore")).toHaveLength(0);
      const before = mounted.editor.serialize(); mounted.editor.typeChar("x"); expect(mounted.editor.serialize()).toBe(before);
      source.reply.release(); await settle(); await settle();
      h.holds.set("doc_restore", restore); press("restore"); await restore.entered.promise;
      collect.click(); await settle();
      expect(h.of("project_source_words_collecting")).toHaveLength(1);
      mounted.editor.typeChar("y"); expect(mounted.editor.serialize()).toBe(before);
    } finally { source.reply.release(); restore.reply.release(); await settle(); mounted.destroy(); }
  });
  for (const action of ["restore", "snapshot"] as const) {
    test(`${action} keeps the editor owned until restored comment positions arrive`, async () => {
      shell(); const h = storedHost(); const mounted = await mountProject(deps({ invoke: h.invoke }));
      const comments = gate();
      try {
        await openHistory(mounted); h.holds.set("comment_list", comments);
        press(action); await comments.entered.promise; await assertOwned(mounted);
        expect(mounted.editor.serialize()).toBe(body(action === "restore" ? "restored" : "snapshot restored"));
        comments.reply.release(); await settle(); await settle();
        mounted.editor.typeChar("z"); await mounted.session!.flushPending();
        expect(h.docs.get("scene-0")!.body).toBe(mounted.editor.serialize());
      } finally { comments.reply.release(); mounted.destroy(); }
    });
  }

  for (const action of ["restore", "snapshot"] as const) {
    test(`${action} blocks real timeline edits and saves the next edit against its restored revision`, async () => {
      const timeline = (names: string[]) => JSON.stringify({ kind: "timeline", version: 1,
        scale: { unit: "day", zero: "", calendar: null, eras: [] },
        tracks: names.map((name, n) => ({ id: `t${n}`, name, kind: "thread", colour: 1 })), branches: [], events: [] });
      const items = [...walk(), { id: "timeline-0", parent_id: null, type: "timeline", title: "Timeline", position: "0002", rev: 1, state: null, depth: 0 }];
      shell(); const h = storedHost({ items, bodies: { "timeline-0": timeline(["original"]) }, restoreBody: timeline(["restored", "second"]) });
      const mounted = await mountProject(deps({ invoke: h.invoke })); const hold = gate();
      try {
        mounted.navigator.selectById("timeline-0"); mounted.navigator.activate(); await settle();
        expect(mounted.session!.activeDocId()).toBe("timeline-0");
        await openHistory(mounted); h.holds.set(action === "restore" ? "doc_restore" : "snapshot_restore", hold);
        const addTrack = [...document.querySelectorAll<HTMLButtonElement>("#timeline-toolbar button")].find((b) => b.textContent?.includes("Track"))!;
        // An already-open floating menu must not commit after the restore starts.
        addTrack.click(); const thread = document.getElementById("timeline-track-kind-thread") as HTMLButtonElement;
        press(action); await hold.entered.promise; thread.click();
        expect(addTrack.disabled).toBe(true);
        expect(document.querySelectorAll(".timeline-lane").length).toBe(1);
        expect(mounted.flusher!.dirtyCount()).toBe(0);
        expect(await mounted.prepareToLeave()).toBe(false); mounted.cancelLeave();
        thread.click(); expect(mounted.flusher!.dirtyCount()).toBe(0);
        hold.reply.release(); await settle(); await settle();
        expect(document.querySelectorAll(".timeline-lane").length).toBe(2);
        expect(mounted.flusher!.revOf("timeline-0")).toBe(8);
        addTrack.click(); (document.getElementById("timeline-track-kind-thread") as HTMLButtonElement).click();
        await mounted.session!.flushPending();
        const entry = (h.of("doc_flush").at(-1)!.args!.entries as FlushEntry[])[0]!;
        expect(entry.item_id).toBe("timeline-0"); expect(entry.base_rev).toBe(8);
        expect(JSON.parse(entry.body).tracks.length).toBe(3);
        expect(h.docs.get("timeline-0")!.body).toBe(entry.body);
      } finally { hold.reply.release(); mounted.destroy(); }
    });
  }

});


describe("publishing requires acknowledged prose", () => {
  const epub = { documents: [], css: "", cover_data_uri: null, figure_keys: [], items: 1, words: 1 };
  const pdf = { pages: [], css: "", leaves: 1, truncated: false, font: "Crimson Text", font_resolved: true,
    gutter_minimum_um: null, inner_um: 19050, items: 1, words: 1 };
  const design = { font: "Crimson Text", page: { width_um: 152400, height_um: 228600, name: "trade" },
    margins: { inner_um: 19050, outer_um: 15875, top_um: 15875, bottom_um: 19050 } };
  function publishingHost() {
    const fallback = host(); const calls: Call[] = [];
    let saved = body("saved words"); let refuseFlush = false;
    let flushGate: Promise<void> | null = null;
    let entered = (): void => undefined;
    const entry = new Promise<void>((resolve) => { entered = resolve; });
    const invoke: Host["invoke"] = async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "doc_load") return { body: saved, rev: 7 };
      if (cmd === "doc_flush") {
        entered(); await flushGate;
        if (refuseFlush) throw new Error("disk full");
        return (args?.entries as FlushEntry[]).map((item) => { saved = item.body; return { item_id: item.item_id, rev: item.base_rev + 1 }; });
      }
      if (cmd === "project_export" || cmd === "project_export_as") return { path: "/exports/test", underlined: 0, format: args?.format ?? "markdown" };
      if (cmd === "epub_preview") return epub;
      if (cmd === "pdf_preview") return pdf;
      if (cmd === "chapter_style_get") return { style: { glyph: null, new_page: false, caps_title: false, drop_cap: false, ornament_above: false, sink: "none" }, glyphs: [] };
      if (cmd === "book_design_get") return { design, fonts: [design.font], page_sizes: [design.page], presets: [] };
      return fallback.invoke(cmd, args);
    };
    return { invoke, calls, entry, saved: () => saved, fail: () => { refuseFlush = true; }, hold: (gate: Promise<void>) => { flushGate = gate; } };
  }
  const outputs = new Set(["project_export", "project_export_as", "epub_preview", "pdf_preview"]);
  const routes = ["markdown", "markdown-as", "docx", "epub-save", "pdf-save", "epub-preview", "pdf-preview"] as const;
  type Route = typeof routes[number];
  async function prepare(mounted: MountedProject, route: Route): Promise<void> {
    if (route === "epub-save") mounted.menuActions.openEpubPreview();
    if (route === "pdf-save") mounted.menuActions.openPdfPreview();
    await settle(); await settle();
  }
  function publish(mounted: MountedProject, route: Route): void {
    if (route === "markdown") mounted.menuActions.exportProject();
    else if (route === "markdown-as") mounted.menuActions.exportAs();
    else if (route === "docx") mounted.menuActions.exportDocx();
    else if (route === "epub-preview") mounted.menuActions.openEpubPreview();
    else if (route === "pdf-preview") mounted.menuActions.openPdfPreview();
    else document.getElementById("preview-save-as")!.click();
  }
  for (const route of routes) {
    test(`${route} refuses a failed real save while the saved manuscript remains readable`, async () => {
      shell(); const h = publishingHost(); const mounted = await mountProject(deps({ invoke: h.invoke }));
      try {
        await prepare(mounted, route); const previousOutputs = h.calls.filter((call) => outputs.has(call.cmd)).length;
        const stored = h.saved(); mounted.editor.typeChar("x"); const draft = mounted.editor.serialize(); h.fail();
        publish(mounted, route); await settle(); await settle();
        expect(mounted.flusher!.failed()).toBe(true); expect(mounted.flusher!.dirtyCount()).toBe(1);
        expect(mounted.editor.serialize()).toBe(draft); expect(h.saved()).toBe(stored);
        expect(await h.invoke("doc_load", { itemId: "scene-0" })).toEqual({ body: stored, rev: 7 });
        expect(h.calls.filter((call) => outputs.has(call.cmd))).toHaveLength(previousOutputs);
        expect(document.getElementById("open-error")?.dataset.tone).toBe("problem");
        expect(mounted.persistError()).toBe("disk full");
      } finally { mounted.destroy(); }
    });
  }
  for (const route of ["markdown", "epub-preview", "pdf-preview"] as const) {
    test(`${route} refuses the persistence latch even when the scheduler has not failed`, async () => {
      shell(); const h = publishingHost(); const mounted = await mountProject(deps({ invoke: h.invoke }));
      try {
        mounted.raiseFailure("disk full"); publish(mounted, route); await settle(); await settle();
        expect(mounted.flusher!.failed()).toBe(false);
        expect(h.calls.filter((call) => outputs.has(call.cmd))).toHaveLength(0);
        expect(document.getElementById("open-error")?.dataset.tone).toBe("problem");
      } finally { mounted.destroy(); }
    });
  }
  for (const route of ["markdown", "epub-preview", "pdf-preview"] as const) {
    for (const change of ["destroy", "leave", "privacy"] as const) {
      test(`${route} refuses ${change} during a real pending save`, async () => {
        shell(); const h = publishingHost(); let locked = false;
        const mounted = await mountProject(deps({ invoke: h.invoke, privacyLocked: () => locked }));
        await prepare(mounted, route);
        let release!: () => void; const reply = new Promise<void>((resolve) => { release = resolve; }); h.hold(reply);
        try {
          mounted.editor.typeChar("x"); publish(mounted, route); await h.entry;
          if (change === "destroy") mounted.destroy();
          else if (change === "leave") expect(await mounted.prepareToLeave()).toBe(true);
          else locked = true;
          release(); await settle(); await settle();
          expect(h.calls.filter((call) => outputs.has(call.cmd))).toHaveLength(0);
        } finally { release(); mounted.destroy(); }
      });
    }
  }
});


test("a cast read completing after destruction never reaches the retired editor", async () => {
  shell(); const h = host();
  let release!: (members: unknown[]) => void;
  const reply = new Promise<unknown[]>((resolve) => { release = resolve; });
  let entered = (): void => undefined;
  const entry = new Promise<void>((resolve) => { entered = resolve; });
  const invoke: Host["invoke"] = async (cmd, args) => {
    if (cmd === "cast_list") { entered(); return reply; }
    return h.invoke(cmd, args);
  };
  const mounted = await mountProject(deps({ invoke })); await entry;
  const apply = jest.spyOn(mounted.editor, "setCastNames");
  try {
    mounted.destroy(); release([]); await settle(); await settle();
    expect(apply).not.toHaveBeenCalled();
  } finally { release([]); apply.mockRestore(); mounted.destroy(); }
});


describe("whole-book replacement save boundary", () => {
  function replaceBook(mounted: MountedProject): void {
    mounted.menuActions.openFind();
    const query = document.getElementById("find-query") as HTMLInputElement;
    query.value = "alpha";
    const replacement = document.getElementById("find-replace") as HTMLInputElement;
    replacement.value = "beta";
    const button = document.getElementById("find-replace-book") as HTMLButtonElement;
    button.click(); button.click();
  }

  test("a failed save leaves the unsaved draft intact and never replaces the stored book", async () => {
    shell(); const h = host({ reject: ["doc_flush"] });
    const mounted = await mountProject(deps({ invoke: h.invoke }));
    try {
      mounted.editor.typeChar("x"); const draft = mounted.editor.serialize();
      replaceBook(mounted); await settle(); await settle();
      expect(mounted.flusher!.failed()).toBe(true);
      expect(mounted.flusher!.dirtyCount()).toBe(1);
      expect(h.of("project_replace")).toHaveLength(0);
      expect(mounted.editor.serialize()).toBe(draft);
      expect(document.getElementById("open-error")?.textContent).toContain("Nothing was replaced");
    } finally { mounted.destroy(); }
  });

  for (const reconcileFails of [false, true]) {
    test(`replacement holds editing and departure until reconciliation (${reconcileFails ? "failure" : "success"})`, async () => {
      shell(); const h = host(); let entered!: () => void; let release!: () => void;
      const started = new Promise<void>((resolve) => { entered = resolve; });
      const hold = new Promise<void>((resolve) => { release = resolve; });
      let replaced = false;
      const invoke: Host["invoke"] = async (cmd, args) => {
        if (cmd === "project_replace") {
          entered(); await hold; replaced = true;
          return { replaced: 1, spanning: 0, documents: 1, snapshot: { label: "Before replacement" } };
        }
        if (cmd === "doc_load" && replaced) {
          if (reconcileFails) throw new Error("reload refused");
          return { body: body("beta"), rev: 8 };
        }
        return h.invoke(cmd, args);
      };
      const mounted = await mountProject(deps({ invoke }));
      try {
        replaceBook(mounted); await started;
        const before = mounted.editor.serialize(); mounted.editor.typeChar("x");
        expect(mounted.editor.serialize()).toBe(before);
        expect(await mounted.prepareToLeave()).toBe(false);
        release(); await settle(); await settle();
        if (reconcileFails) {
          mounted.cancelLeave(); mounted.editor.typeChar("x");
          expect(mounted.editor.serialize()).toBe(before);
          expect(document.getElementById("open-error")?.textContent).toContain("Restart garret");
        } else {
          expect(mounted.editor.serialize()).toBe(body("beta"));
          expect(mounted.flusher!.revOf("scene-0")).toBe(8);
          mounted.editor.typeChar("x");
          expect(mounted.editor.serialize()).not.toBe(body("beta"));
        }
      } finally { release(); mounted.destroy(); }
    });
  }
});


describe("find and replace act on what the writer sees", () => {
  const found = (itemId: string) => ({
    results: [{ item_id: itemId, title: "Hit", kind: "scene", snippet: "alpha", matches: 1, title_match: false, openable: true }],
    total: 1, truncated: false, scanned: 1, skipped: 0,
  });
  const value = (id: string, text: string): void => { (document.getElementById(id) as HTMLInputElement).value = text; };
  const press = (id: string): void => document.getElementById(id)!.click();

  async function searched(extra: (cmd: string) => unknown): Promise<MountedProject> {
    shell();
    const h = host();
    const mounted = await mountProject(deps({
      invoke: async (cmd, args) => {
        if (cmd === "project_find") return found("scene-1");
        const answer = extra(cmd);
        if (answer instanceof Error) throw answer;
        return answer === undefined ? h.invoke(cmd, args) : answer;
      },
    }));
    await settle();
    mounted.menuActions.openReplace();
    value("find-query", "alpha"); value("find-replace", "beta");
    return mounted;
  }

  test("a result whose scene will not open selects nothing in the scene left behind", async () => {
    let refuse = false;
    const mounted = await searched((cmd) => refuse && cmd === "doc_load" ? new Error("unreadable") : undefined);
    try {
      press("find-run"); await settle(); await settle();
      const reveal = jest.spyOn(mounted.editor, "revealMatch");
      refuse = true;
      // A match chosen earlier is still selected, one press from being replaced.
      expect(mounted.editor.selectRange(1, 6)).toBe(true);
      const before = mounted.editor.serialize();
      document.querySelector<HTMLElement>("#find-results [role=option]")!.click();
      mounted.menuActions.openReplace();
      press("find-replace-one");
      await settle(); await settle();
      press("find-replace-one");
      expect(mounted.editor.serialize()).toBe(before);
      expect(mounted.session!.activeDocId()).toBe("scene-0");
      expect(reveal).not.toHaveBeenCalled();
      // And the next Delete is about the scene still open, not the refused one.
      expect(mounted.navigator.rows()[mounted.navigator.activeIndex()]?.id).toBe("scene-0");
    } finally { mounted.destroy(); }
  });

  test("a result inside a collapsed chapter is shown and selected in the outline", async () => {
    const mounted = await searched(() => undefined);
    try {
      mounted.navigator.selectById("chapter-0");
      mounted.navigator.handleKey("ArrowLeft");
      expect(mounted.navigator.rows().some((row) => row.id === "scene-1")).toBe(false);
      press("find-run"); await settle(); await settle();
      document.querySelector<HTMLElement>("#find-results [role=option]")!.click();
      await settle(); await settle();
      expect(mounted.session!.activeDocId()).toBe("scene-1");
      expect(mounted.navigator.rows()[mounted.navigator.activeIndex()]?.id).toBe("scene-1");
    } finally { mounted.destroy(); }
  });

  test("replacing behind the read-through changes nothing and says why", async () => {
    const mounted = await searched(() => undefined);
    try {
      const before = mounted.editor.serialize();
      mounted.menuActions.showOutlineTable(); await settle(); await settle();
      press("find-replace-all"); press("find-replace-one");
      expect(mounted.editor.serialize()).toBe(before);
      expect(document.getElementById("find-controls")!.textContent).toContain("Open the scene first");
    } finally { mounted.destroy(); }
  });

  test("replacing under a panel that covers the scene changes nothing and says why", async () => {
    const mounted = await searched(() => undefined);
    try {
      const before = mounted.editor.serialize();
      reportSide("inspector", 2000);
      for (const id of ["find-replace-all", "find-replace-one"]) {
        press(id);
        expect(document.getElementById("find-status")!.textContent).toContain("A panel covers the scene");
      }
      expect(mounted.editor.serialize()).toBe(before);
      reportSide("inspector", null); press("find-replace-all");
      expect(mounted.editor.serialize()).not.toBe(before);
    } finally { reportSide("inspector", null); mounted.destroy(); }
  });

  test("replace says when the only match is in an endnote", async () => {
    const note = { type: "endnote", attrs: { id: crypto.randomUUID(), fmt: "text", body: "see alpha" } };
    const text = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "plain" }, note] }] });
    const mounted = await searched((cmd) => cmd === "doc_load" ? { body: text, rev: 7 } : undefined);
    try {
      for (const id of ["find-replace-all", "find-replace-one"]) {
        press(id);
        expect(document.getElementById("find-status")!.textContent).toContain("only in an endnote");
      }
      value("find-query", "absent"); press("find-replace-all");
      expect(document.getElementById("find-status")!.textContent).toContain("No occurrences");
    } finally { mounted.destroy(); }
  });

  test("a result no longer in its scene leaves nothing selected to replace", async () => {
    const mounted = await searched((cmd) => cmd === "doc_load" ? { body: body("omega omega"), rev: 7 } : undefined);
    try {
      press("find-run"); await settle(); await settle();
      const row = document.querySelector<HTMLElement>("#find-results [role=option]")!;
      row.click(); await settle(); await settle();
      value("find-query", "omega");
      mounted.editor.selectRange(1, 6);
      const before = mounted.editor.serialize();
      row.click(); await settle(); await settle();
      expect(mounted.editor.selection()).toMatchObject({ from: 1, to: 1 });
      expect(mounted.editor.serialize()).toBe(before);
    } finally { mounted.destroy(); }
  });

  test("replace says an open endnote is in the way", async () => {
    const mounted = await searched(() => undefined);
    try {
      const before = mounted.editor.serialize();
      mounted.menuActions.editEndnote();
      (document.getElementById("endnote-body") as HTMLTextAreaElement).value = "a note";
      document.getElementById("endnote-body")!.dispatchEvent(new Event("input", { bubbles: true }));
      for (const id of ["find-replace-one", "find-replace-all"]) {
        press(id);
        expect(document.getElementById("find-status")!.textContent).toContain("Finish the open endnote or figure first");
      }
      expect(mounted.editor.serialize()).toBe(before);
    } finally { mounted.destroy(); }
  });

  test("replace says when the scene is held by a book-wide replace", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const mounted = await searched((cmd) => cmd === "project_replace"
      ? held.then(() => ({ replaced: 0, spanning: 0, documents: 0, snapshot: { label: "Before" } })) : undefined);
    try {
      mounted.editor.selectRange(1, 6);
      const word = mounted.editor.textIn(1, 6);
      press("find-replace-book"); press("find-replace-book"); await settle();
      value("find-query", word);
      const before = mounted.editor.serialize();
      for (const id of ["find-replace-one", "find-replace-all"]) {
        press(id);
        expect(document.getElementById("find-status")!.textContent).toContain("can't be changed right now");
      }
      expect(mounted.editor.serialize()).toBe(before);
    } finally { release(); await settle(); mounted.destroy(); }
  });

  test("discarding a draft to open a stale result leaves nothing selected to replace", async () => {
    const mounted = await searched((cmd) => cmd === "doc_load" ? { body: body("omega omega"), rev: 7 } : undefined);
    try {
      press("find-run"); await settle(); await settle();
      const row = document.querySelector<HTMLElement>("#find-results [role=option]")!;
      row.click(); await settle(); await settle();
      mounted.editor.selectRange(1, 6);
      mounted.menuActions.editEndnote();
      row.click(); await settle();
      [...document.querySelectorAll<HTMLButtonElement>("#endnote-editor button")].find((button) => button.textContent === "Discard")!.click();
      await settle(); await settle();
      expect(mounted.editor.atomDraftPending()).toBe(false);
      expect(mounted.editor.selection()).toMatchObject({ from: 1, to: 1 });
    } finally { mounted.destroy(); }
  });

  test("an open endnote is settled before an outline view covers the scene", async () => {
    const mounted = await searched(() => undefined);
    try {
      const before = mounted.editor.serialize();
      mounted.menuActions.editEndnote();
      const answer = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("#endnote-editor button")].find((button) => button.textContent === label)!.click();
      mounted.menuActions.showReadThrough(); await settle(); await settle();
      expect(document.querySelector(".reading-document")).toBeNull();
      answer("Discard"); await settle(); await settle();
      expect(document.querySelector(".reading-document")).not.toBeNull();
      expect(mounted.editor.serialize()).toBe(before);
    } finally { mounted.destroy(); }
  });

  const draftButton = (label: string): void =>
    [...document.querySelectorAll<HTMLButtonElement>("#endnote-editor button")].find((button) => button.textContent === label)!.click();

  test("saving a draft to open a result that will not load leaves nothing selected to replace", async () => {
    let refuse = false;
    const mounted = await searched((cmd) => refuse && cmd === "doc_load" ? new Error("unreadable") : undefined);
    try {
      press("find-run"); await settle(); await settle();
      refuse = true;
      mounted.editor.selectRange(1, 6);
      mounted.menuActions.editEndnote();
      document.querySelector<HTMLElement>("#find-results [role=option]")!.click(); await settle();
      draftButton("Save"); await settle(); await settle();
      expect(mounted.editor.atomDraftPending()).toBe(false);
      expect(mounted.session!.activeDocId()).toBe("scene-0");
      const { from, to } = mounted.editor.selection();
      expect(to).toBe(from);
    } finally { mounted.destroy(); }
  });

  test("an endnote opened while the save runs is settled before the view covers it", async () => {
    let hold = true; let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const mounted = await searched((cmd) => cmd === "doc_flush" && hold ? held.then(() => [{ item_id: "scene-0", rev: 8 }]) : undefined);
    try {
      mounted.editor.typeChar("x");
      mounted.menuActions.showReadThrough(); await settle();
      mounted.menuActions.editEndnote();
      hold = false; release(); await settle(); await settle();
      expect(document.querySelector(".reading-document")).toBeNull();
      draftButton("Discard"); await settle(); await settle();
      expect(document.querySelector(".reading-document")).not.toBeNull();
    } finally { release(); mounted.destroy(); }
  });

  test("a scene picked after an outline view was asked for is the one shown", async () => {
    const mounted = await searched(() => undefined);
    try {
      mounted.menuActions.editEndnote();
      mounted.menuActions.showReadThrough(); await settle();
      mounted.navigator.selectById("scene-1"); mounted.navigator.activate(); await settle();
      draftButton("Discard"); await settle(); await settle();
      expect(mounted.session!.activeDocId()).toBe("scene-1");
      expect(document.querySelector(".reading-document")).toBeNull();
      expect(document.getElementById("editor")!.hidden).toBe(false);
    } finally { mounted.destroy(); }
  });

  test("the comment shortcut is refused behind an outline view", async () => {
    const mounted = await searched(() => undefined);
    try {
      mounted.editor.selectRange(1, 6);
      mounted.menuActions.showReadThrough(); await settle(); await settle();
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "m", code: "KeyM", ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
      await settle();
      expect(document.getElementById("open-error")!.textContent).toContain("Return to the editor first");
      expect(document.querySelector<HTMLElement>("#comments-compose")?.closest("[hidden]") ?? null).not.toBeNull();
    } finally { mounted.destroy(); }
  });

  test("text commands leave the scene behind an outline view alone", async () => {
    const mounted = await searched(() => undefined);
    try {
      mounted.editor.typeChar("x");
      const before = mounted.editor.serialize();
      mounted.menuActions.showOutlineTable(); await settle(); await settle();
      for (const command of ["undo", "redo", "insertSceneBreak", "editEndnote", "editFigure", "deleteSelectedAtom", "addComment", "addToDictionary"] as const) {
        document.getElementById("open-error")!.textContent = "";
        mounted.menuActions[command](); await settle();
        expect([command, document.getElementById("open-error")!.textContent]).toEqual([command, expect.stringContaining("Return to the editor first")]);
      }
      expect(mounted.editor.serialize()).toBe(before);
      expect(mounted.editor.atomDraftPending()).toBe(false);
      mounted.menuActions.showManuscript(); await settle();
      mounted.menuActions.undo();
      expect(mounted.editor.serialize()).not.toBe(before);
    } finally { mounted.destroy(); }
  });

  test("the read-through follows a book-wide replace", async () => {
    let replaced = false;
    const mounted = await searched((cmd) => {
      if (cmd === "project_replace") { replaced = true; return { replaced: 1, spanning: 0, documents: 1, snapshot: { label: "Before" } }; }
      return cmd === "doc_load" && replaced ? { body: body("beta"), rev: 8 } : undefined;
    });
    try {
      mounted.menuActions.showReadThrough(); await settle(); await settle();
      const shown = () => [...document.querySelectorAll(".reading-document")].map((node) => node.textContent).join(" ");
      expect(shown()).not.toBe(""); expect(shown()).not.toContain("beta");
      press("find-replace-book"); press("find-replace-book"); await settle(); await settle(); await settle();
      expect(shown()).toContain("beta");
    } finally { mounted.destroy(); }
  });

  test("an automatic preview refreshes after a book-wide replace", async () => {
    const mounted = await searched((cmd) => {
      if (cmd === "project_replace") return { replaced: 1, spanning: 0, documents: 1, snapshot: { label: "Before" } };
      if (cmd === "epub_preview") return { documents: [], css: "", cover_data_uri: null, figure_keys: [], items: 1, words: 1 };
      return undefined;
    });
    const timers = jest.spyOn(globalThis, "setTimeout");
    try {
      mounted.menuActions.openEpubPreview(); await settle(); await settle();
      press("preview-auto-toggle");
      const armed = () => timers.mock.calls.filter(([, ms]) => ms === IDLE_REFRESH_MS).length;
      expect(armed()).toBe(0);
      press("find-replace-book"); press("find-replace-book"); await settle(); await settle();
      expect(armed()).toBeGreaterThan(0);
    } finally { timers.mockRestore(); mounted.destroy(); }
  });

  test("an automatic preview refreshes after a cover changes, not after a cancelled choice", async () => {
    const sides = ["front", "back"].map((side) => ({ side, view: { state: "none", data_uri: null }, check: null, fit: "contain" }));
    const mounted = await searched((cmd) => {
      if (cmd === "epub_preview") return { documents: [], css: "", cover_data_uri: null, figure_keys: [], items: 1, words: 1 };
      if (cmd === "covers_get" || cmd === "covers_fit_set") return { page: { width: 6, height: 9, unit: "in" }, sides };
      if (cmd === "covers_pick") return null;
      return undefined;
    });
    const timers = jest.spyOn(globalThis, "setTimeout");
    try {
      mounted.menuActions.openEpubPreview(); await settle(); await settle();
      // Kept on this device, so an earlier test may have left it on.
      if (document.getElementById("preview-auto-toggle")!.getAttribute("aria-pressed") !== "true") press("preview-auto-toggle");
      mounted.menuActions.openCovers(); await settle(); await settle();
      const armed = () => timers.mock.calls.filter(([, ms]) => ms === IDLE_REFRESH_MS).length;
      document.querySelector<HTMLButtonElement>('[data-cover-action="pick"]')!.click(); await settle(); await settle();
      expect(armed()).toBe(0);
      const fit = document.querySelector<HTMLSelectElement>("[data-cover-fit-side]")!;
      fit.value = "fill"; fit.dispatchEvent(new Event("change", { bubbles: true })); await settle(); await settle();
      expect(armed()).toBeGreaterThan(0);
    } finally { timers.mockRestore(); mounted.destroy(); }
  });

  test("all in book keeps undo when the open scene was not rewritten", async () => {
    const mounted = await searched((cmd) => cmd === "project_replace"
      ? { replaced: 0, spanning: 1, documents: 0, snapshot: { label: "Before" } } : undefined);
    try {
      const before = mounted.editor.serialize();
      mounted.editor.typeChar("x");
      const edited = mounted.editor.serialize();
      press("find-replace-book"); press("find-replace-book"); await settle(); await settle();
      // The store answers a reload with the text before the edit.
      expect(mounted.editor.serialize()).toBe(edited);
      mounted.menuActions.undo();
      expect(mounted.editor.serialize()).toBe(before);
    } finally { mounted.destroy(); }
  });
});

test("outline work excludes departure and accepted departure excludes new outline work", async () => {
  shell(); const h = host(); let entered!: () => void; let release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const hold = new Promise<void>((resolve) => { release = resolve; });
  let creations = 0;
  const invoke: Host["invoke"] = async (cmd, args) => {
    if (cmd === "item_create") { creations++; entered(); await hold; }
    return h.invoke(cmd, args);
  };
  const mounted = await mountProject(deps({ invoke }));
  try {
    const creating = mounted.outline!.create("scene");
    await started;
    expect(await mounted.prepareToLeave()).toBe(false);
    release(); await creating; await settle();
    expect(await mounted.prepareToLeave()).toBe(true);
    expect(await mounted.outline!.create("scene")).toBe("inert");
    expect(creations).toBe(1);
    mounted.cancelLeave();
    expect(await mounted.outline!.create("scene")).toBe("applied");
    expect(creations).toBe(2);
    expect(h.of("item_create").every((call) => call.args?.generation === 1)).toBe(true);
  } finally { release(); mounted.destroy(); }
});

describe("a slow scene, and what the writer does meanwhile", () => {
  afterEach(() => { tearDownShell(); document.body.replaceChildren(); });
  const one = <T extends HTMLElement = HTMLElement>(selector: string): T => {
    const found = document.querySelector<T>(selector);
    if (found === null) throw new Error(`nothing matches ${selector}`);
    return found;
  };
  const trash: ProjectItem = { id: "trash", parent_id: null, type: "trash", title: "Trash", position: "9999", rev: 1, state: null, depth: 0 };
  const chosen = (mounted: MountedProject) => mounted.navigator.rows()[mounted.navigator.activeIndex()]?.id;
  const hit = (id: string) => ({ item_id: id, title: id, kind: "scene", snippet: "alpha", matches: 1, title_match: false, openable: true });

  /** scene-1 answers only once `release` is called, or refuses. */
  async function slow(refuse = false) {
    shell();
    const h = host({ items: [...walk(), { ...walk()[3]!, id: "scene-2", title: "Third", position: "0002" }, trash] });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "project_find") return { results: [hit("scene-1"), hit("scene-0"), hit("scene-2")], total: 3, truncated: false, scanned: 3, skipped: 0 };
      if (cmd === "doc_load" && args?.itemId === "scene-1") { await held; if (refuse) throw new Error("unreadable"); }
      return h.invoke(cmd, args);
    } }));
    await settle();
    mounted.menuActions.openReplace();
    one<HTMLTextAreaElement>("#find-query").value = "alpha";
    one<HTMLTextAreaElement>("#find-replace").value = "beta";
    one("#find-run").click();
    await settle(); await settle();
    const pick = async (id: string) => {
      mounted.menuActions.openFind();
      one(`#find-results [data-item-id="${id}"]`).click();
      await settle();
    };
    return { h, mounted, release, pick };
  }

  for (const second of ["scene-0", "scene-2"]) {
    test(`a second result (${second}) takes over from one still loading`, async () => {
      const { h, mounted, release, pick } = await slow();
      try {
        await pick("scene-1");
        await pick(second);
        release();
        await settle(); await settle();
        expect(mounted.session!.activeDocId()).toBe(second);
        expect(chosen(mounted)).toBe(second);
        mounted.menuActions.openReplace();
        one("#find-replace-one").click();
        await mounted.session!.flushPending();
        expect(h.flushed().map((entry) => entry.item_id)).toEqual([second]);
      } finally { release(); mounted.destroy(); }
    });
  }

  test("delete acts on the open scene while another is loading, and after it fails", async () => {
    const { h, mounted, release, pick } = await slow(true);
    try {
      await pick("scene-1");
      expect(chosen(mounted)).toBe("scene-0");
      release();
      await settle();
      mounted.menuActions.selectedTrashed();
      mounted.menuActions.removeOrRestore();
      await settle();
      expect(h.of("item_move")[0]?.args?.id).toBe("scene-0");
    } finally { release(); mounted.destroy(); }
  });

  test("focus and a selection made meanwhile stay the writer's", async () => {
    const { mounted, release, pick } = await slow(true);
    try {
      await pick("scene-1");
      mounted.editor.selectRange(2, 5);
      mounted.menuActions.openReplace();
      const field = document.activeElement?.id;
      release();
      await settle();
      expect(mounted.editor.selection()).toEqual({ from: 2, to: 5 });
      expect(document.activeElement?.id).toBe(field!);
    } finally { release(); mounted.destroy(); }
    tearDownShell(); document.body.replaceChildren();

    const landing = await slow();
    try {
      await landing.pick("scene-1");
      landing.mounted.menuActions.openReplace();
      const field = document.activeElement?.id;
      landing.release();
      await settle();
      expect(landing.mounted.session!.activeDocId()).toBe("scene-1");
      expect(document.activeElement?.id).toBe(field!);
    } finally { landing.release(); landing.mounted.destroy(); }
  });

  test("a scene Go to could not open is not the one Delete acts on", async () => {
    const { h, mounted, release } = await slow(true);
    try {
      mounted.menuActions.openQuickOpen();
      const field = one<HTMLInputElement>("#quick-open-query");
      field.value = mounted.navigator.rows().find((row) => row.id === "scene-1")!.title;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      release();
      await settle(); await settle();
      expect(h.of("item_move")).toHaveLength(0);
      mounted.menuActions.removeOrRestore();
      await settle();
      expect(h.of("item_move")[0]?.args?.id).toBe("scene-0");
    } finally { release(); mounted.destroy(); }
  });

  test("a chapter chosen in Go to takes the keyboard to its row, or its first scene's card", async () => {
    const { mounted, release } = await slow();
    try {
      const chapter = mounted.navigator.rows().find((row) => row.itemType === "chapter")!;
      const choose = async () => {
        mounted.menuActions.openQuickOpen();
        const field = one<HTMLInputElement>("#quick-open-query");
        field.value = chapter.title;
        field.dispatchEvent(new Event("input", { bubbles: true }));
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await settle();
      };
      await choose();
      expect(chosen(mounted)).toBe(chapter.id);
      expect(document.activeElement?.id).toBe("nav");
      // A narrow window hides the navigator beside the outline table and cards.
      one("#nav").focus = () => {};
      for (const [show, itemId] of [[mounted.menuActions.showOutlineTable, chapter.id], [mounted.menuActions.showOutlineCards, "scene-0"]] as const) {
        show();
        await settle();
        await choose();
        expect((document.activeElement as HTMLElement).dataset).toMatchObject({ itemId, action: "row" });
      }
      mounted.menuActions.showReadThrough();
      await settle();
      await choose();
      expect(document.activeElement?.tagName).toBe("H1");
    } finally { release(); mounted.destroy(); }
  });

  test("a result in the open scene is shown at once, not when the slow one answers", async () => {
    const { mounted, release, pick } = await slow();
    try {
      await pick("scene-1");
      await pick("scene-0");
      mounted.editor.selectRange(2, 4);
      release();
      await settle(); await settle();
      expect(mounted.session!.activeDocId()).toBe("scene-0");
      expect(mounted.editor.selection()).toEqual({ from: 2, to: 4 });
    } finally { release(); mounted.destroy(); }
  });

  test("a row picked again meanwhile stays picked", async () => {
    const { mounted, release, pick } = await slow();
    try {
      await pick("scene-1");
      one("#nav").focus();
      for (const key of ["ArrowDown", "ArrowUp"]) document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      expect(chosen(mounted)).toBe("scene-0");
      release();
      await settle(); await settle();
      expect(mounted.session!.activeDocId()).toBe("scene-1");
      expect(chosen(mounted)).toBe("scene-0");
    } finally { release(); mounted.destroy(); }
  });

  for (const refuse of [false, true]) {
    test(`a match picked again survives the one it overtook (${refuse ? "refused" : "loaded"})`, async () => {
      const { mounted, release, pick } = await slow(refuse);
      try {
        for (const id of ["scene-0", "scene-1", "scene-0"]) await pick(id);
        const match = mounted.editor.selection();
        expect(match.to).toBeGreaterThan(match.from);
        release();
        await settle(); await settle();
        expect(mounted.editor.selection()).toEqual(match);
      } finally { release(); mounted.destroy(); }
    });
  }

  test("the third pick still waits for the first after one that needed no wait", async () => {
    const { mounted, release, pick } = await slow();
    try {
      for (const id of ["scene-1", "scene-0", "scene-2"]) await pick(id);
      release();
      await settle(); await settle();
      expect(mounted.session!.activeDocId()).toBe("scene-2");
    } finally { release(); mounted.destroy(); }
  });

  test("walking on in the outline keeps the focus there", async () => {
    for (const keys of [["ArrowDown"], ["ArrowDown", "ArrowUp"], []]) {
      const { mounted, release } = await slow();
      try {
        const tree = one("#nav");
        tree.focus();
        const press = (key: string) => (document.activeElement ?? tree).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
        mounted.navigator.selectById("scene-1");
        press("Enter");
        const at = document.activeElement;
        await settle();
        keys.forEach(press);
        release();
        await settle(); await settle();
        expect(mounted.session!.activeDocId()).toBe("scene-1");
        expect(document.activeElement === at).toBe(keys.length > 0);
      } finally { release(); mounted.destroy(); tearDownShell(); document.body.replaceChildren(); }
    }
  });

  test("a Back that is refused can be pressed again", async () => {
    shell();
    const h = host();
    let refuse = false;
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "doc_load" && refuse) throw new Error("unreadable");
      return h.invoke(cmd, args);
    } }));
    try {
      mounted.navigator.selectById("scene-1"); mounted.navigator.activate(); await settle();
      refuse = true;
      mounted.menuActions.navBack(); await settle();
      expect(mounted.session!.activeDocId()).toBe("scene-1");
      refuse = false;
      mounted.menuActions.navBack(); await settle();
      expect(mounted.session!.activeDocId()).toBe("scene-0");
      expect(mounted.menuActions.canNavForward()).toBe(true);
    } finally { mounted.destroy(); }
  });
});

describe("the edits a save reports", () => {
  afterEach(() => { tearDownShell(); document.body.replaceChildren(); });
  async function edited(stored: string, act: (mounted: MountedProject) => void | Promise<void>, fail?: () => boolean) {
    shell();
    const h = host({ bodies: { "scene-0": stored } });
    const mounted = await mountProject(deps({ invoke: async (cmd, args) => {
      const answer = h.invoke(cmd, args);
      if (cmd === "doc_flush" && fail?.()) throw new Error("disk");
      return answer;
    } }));
    try {
      await settle();
      await act(mounted);
      await mounted.session!.flushPending();
      return h.of("doc_flush").map((call) => (call.args?.edits as Record<string, unknown> | undefined)?.["scene-0"]);
    } finally { mounted.destroy(); }
  }

  test("leave out what was undone", async () => {
    expect(await edited(body("Rose left."), ({ editor }) => {
      editor.restoreSelection(3, 3); editor.typeChar("x"); editor.undo();
      editor.restoreSelection(11, 11); editor.typeChar("!");
    })).toEqual([[[11, 11, 12]]]);
    // A word written over and brought back was never away.
    expect(await edited(body("Rose left."), ({ editor }) => {
      editor.selectRange(1, 5); editor.replaceMatch("Rose", "Lily"); editor.undo();
      editor.restoreSelection(11, 11); editor.typeChar("!");
    })).toEqual([[[11, 11, 12]]]);
  });

  test("keep a word that changed places with its twin, whatever was undone since", async () => {
    // The text is the one the scene was opened with. The word has still moved.
    const moved = [[1, 6, 1], [6, 6, 11]] as const;
    const move = (editor: MountedProject["editor"]) => {
      editor.selectRange(1, 6); editor.replaceMatch("Rose ", "");
      editor.restoreSelection(6, 6); editor.typeChar("Rose ");
    };
    expect(await edited(body("Rose Rose came."), ({ editor }) => {
      move(editor); editor.restoreSelection(15, 15); editor.typeChar("x"); editor.undo();
    })).toEqual([moved]);
    expect(await edited(body("Rose Rose came."), ({ editor }) => {
      move(editor); editor.undo(); editor.redo();
    })).toEqual([moved]);
  });

  test("leave out an undone change but not the paragraph the page added first", async () => {
    const stored = JSON.parse(body("Rose left."));
    stored.content.push({ type: "scene_break" });
    expect(await edited(JSON.stringify(stored), ({ editor }) => {
      editor.selectRange(1, 5); editor.replaceMatch("Rose", "Lily"); editor.undo();
    })).toEqual([[[13, 13, 15]]]);
  });

  test("leave out an undo that was redone, also of a step saved before", async () => {
    expect(await edited(body("left."), async ({ editor, session }) => {
      editor.restoreSelection(1, 1); editor.typeChar("Rose ");
      await session!.flushPending();
      editor.undo(); editor.redo();
      editor.restoreSelection(11, 11); editor.typeChar("!");
    })).toEqual([[[1, 1, 6]], [[11, 11, 12]]]);
  });

  test("leave out what was undone when the history had just dropped its oldest steps", async () => {
    for (const steps of [119, 120, 121]) {
      const sent = await edited(body("Rose left " + "a".repeat(20)), async ({ editor, session }) => {
        for (let i = 0; i < steps; i++) { const at = i % 2 === 0 ? 12 : 20; editor.restoreSelection(at, at); editor.typeChar("b"); }
        await session!.flushPending();
        editor.selectRange(1, 5); editor.replaceMatch("Rose", "Lily"); editor.undo();
        editor.restoreSelection(7, 7); editor.typeChar("!");
      });
      expect(sent.at(-1)).toEqual([[7, 7, 8]]);
    }
  });

  test("name the place again when what is undone was saved before", async () => {
    expect(await edited(body("Rose left."), async ({ editor, session }) => {
      editor.restoreSelection(3, 3); editor.typeChar("x");
      await session!.flushPending();
      editor.undo();
    })).toEqual([[[3, 3, 4]], [[3, 4, 3]]]);
  });

  test("keep a word that was cut and put back elsewhere", async () => {
    expect(await edited(body("Rose Rose came."), ({ editor }) => {
      editor.selectRange(1, 6); editor.replaceMatch("Rose ", "");
      editor.restoreSelection(6, 6); editor.typeChar("Rose ");
    })).toEqual([[[1, 6, 1], [6, 6, 11]]]);
  });

  test("mention the paragraph the page adds after a closing scene break", async () => {
    const stored = JSON.parse(body("Rose left."));
    stored.content.push({ type: "scene_break" });
    expect(await edited(JSON.stringify(stored), ({ editor }) => {
      editor.restoreSelection(1, 1); editor.typeChar("X");
    })).toEqual([[[13, 13, 15], [1, 1, 2]]]);
  });

  test("survive a replace of more than a thousand words", async () => {
    const [sent] = await edited(body("Rose " + "a ".repeat(1001)), ({ editor }) => { editor.replaceAll("a", "b"); });
    expect(sent).toHaveLength(1001);
  });
});

describe("mountProject: outline changes reach what is on screen", () => {
  const trash = { id: "trash", parent_id: null, type: "trash", title: "Trash", position: "9999", rev: 1, state: null, depth: 0 };
  const binned = (): ProjectItem[] => [...walk().filter((row) => row.id !== "scene-0"), trash,
    { ...walk()[2]!, parent_id: "trash", depth: 1 }];
  const press = (key: string, over: KeyboardEventInit = {}): void => {
    document.querySelector("#nav")!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...over }));
  };
  const answer = (index: number): void =>
    document.querySelectorAll<HTMLButtonElement>("dialog.upgrade-prompt button")[index]!.click();
  const passage = { id: "l1", source: { kind: "item", id: "scene-0" }, target: { kind: "cast", id: "c1" },
    source_caption: "Arrival", target_caption: "Sam", source_available: true, target_available: true, label: "Quote",
    note: "", citation: "", anchor: { item_id: "scene-0", doc_rev: 7, from: 1, to: 4, quote: "alp" }, anchor_stale: false };
  const withKnowledge = (h: Host, links: () => unknown[] = () => []) => async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "knowledge_links") return links();
    if (cmd === "research_list" || cmd === "craft_watchlist_get") return [];
    return h.invoke(cmd, args);
  };
  const openPassage = (): void => document.querySelector<HTMLButtonElement>("#craft-links button")!.click();

  beforeEach(shell);
  afterEach(() => { tearDownShell(); document.body.replaceChildren(); });

  test("a moved scene's notes are numbered again", async () => {
    const [part, chapter, first, second] = walk();
    const h = host({ walks: [walk(), [part!, chapter!, second!, first!]] });
    const asked: unknown[] = [];
    const m = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "endnote_context") asked.push(args?.itemId);
      return h.invoke(cmd, args);
    } }));
    try {
      await settle();
      const before = asked.length;
      m.navigator.selectById("scene-0");
      press("ArrowDown", { altKey: true });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(asked.slice(before)).toEqual(["scene-0"]);
    } finally { m.destroy(); }
  });

  test("restoring the open scene brings its notes button back", async () => {
    const note = { id: 7, item_id: "scene-0", body: "comment", anchor_from: 1, anchor_to: 4, quote: "alp",
      orphaned: false, resolved: false, created_at: 0, updated_at: 0 };
    const h = host({ walks: [[...walk(), trash], binned(), [...walk(), trash]], comments: { "scene-0": [note] } });
    const m = await mountProject(deps({ invoke: h.invoke }));
    try {
      await settle();
      const hidden = (): boolean => document.querySelector<HTMLButtonElement>("#scene-notes")!.hidden === true;
      expect(hidden()).toBe(false);
      await m.outline!.remove("scene-0"); await settle();
      expect(hidden()).toBe(true);
      await m.outline!.restore("scene-0"); await settle();
      expect(hidden()).toBe(false);
    } finally { m.destroy(); }
  });

  test("an open Knowledge panel follows a deleted scene and refuses its passage", async () => {
    const h = host({ walks: [[...walk(), trash], binned()] });
    const m = await mountProject(deps({ invoke: withKnowledge(h, () => [h.of("item_move").length > 0
      ? { ...passage, source_available: false } : passage]) }));
    try {
      m.navigator.selectById("scene-1"); m.navigator.activate(); await settle();
      m.menuActions.openKnowledge(); await settle();
      const before = document.querySelector("#craft-links")!.textContent;
      await m.outline!.remove("scene-0"); await settle();
      expect(document.querySelector("#craft-links")!.textContent).not.toBe(before);
      openPassage(); await settle();
      expect(m.session!.activeDocId()).toBe("scene-1");
    } finally { m.destroy(); }
  });

  test("a relationship keeps the passage that was selected through typing before it", async () => {
    const h = host();
    const inner = withKnowledge(h);
    const drafts: { anchor: { from: number; to: number; quote: string; doc_rev: number; item_id: string } }[] = [];
    let release = (): void => {};
    let wait: Promise<void> | null = new Promise<void>((resolve) => { release = resolve; });
    const m = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "doc_flush" && wait !== null) { const held = wait; wait = null; await held; }
      if (cmd === "knowledge_link_create") { drafts.push((args as { draft: typeof drafts[number] }).draft); return {}; }
      return inner(cmd, args);
    } }));
    try {
      await settle();
      m.editor.selectRange(1, 1); m.editor.typeChar("one one");
      m.menuActions.openKnowledge(); await settle();
      m.editor.selectRange(5, 8);
      document.querySelector<HTMLInputElement>("#craft-knowledge input[type=checkbox]")!.checked = true;
      document.getElementById("craft-add-link")!.click();
      m.editor.selectRange(1, 1); m.editor.typeChar("one ");
      release(); await settle(); await settle();
      expect(h.of("doc_flush")).toHaveLength(2);
      expect(drafts.map((draft) => draft.anchor)).toEqual([{ item_id: "scene-0", doc_rev: 9, from: 9, to: 12, quote: "one" }]);

      // Other words typed over the passage are not the passage.
      wait = new Promise<void>((resolve) => { release = resolve; });
      m.editor.selectRange(1, 1); m.editor.typeChar("x ");
      m.editor.selectRange(11, 14);
      document.getElementById("craft-add-link")!.click();
      m.editor.replaceAll("one", "two");
      release(); await settle(); await settle();
      expect(drafts.slice(1)).toEqual([]);
      expect(document.querySelector("#craft-panel")!.textContent).toContain("The passage changed");
    } finally { release(); m.destroy(); }
  });

  test("an open history panel lists the versions of the scene just opened", async () => {
    const h = host();
    const m = await mountProject(deps({ invoke: h.invoke }));
    try {
      m.menuActions.openHistory(); await settle();
      m.navigator.selectById("scene-1"); m.navigator.activate(); await settle();
      expect(h.of("doc_versions").map((call) => call.args?.itemId)).toEqual(["scene-0", "scene-1"]);
    } finally { m.destroy(); }
  });

  test("a passage is not selected in a scene opened meanwhile", async () => {
    const h = host();
    let release = (): void => {};
    const wait = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    let counting = false;
    const inner = withKnowledge(h, () => [passage]);
    const m = await mountProject(deps({ invoke: async (cmd, args) => {
      if (counting && cmd === "doc_load" && args?.itemId === "scene-0" && ++reads === 2) await wait;
      return inner(cmd, args);
    } }));
    try {
      m.menuActions.openKnowledge(); await settle();
      counting = true;
      openPassage(); await settle();
      expect(reads).toBe(2);
      m.navigator.selectById("scene-1"); m.navigator.activate(); await settle();
      const before = m.editor.selection();
      release(); await settle();
      expect(m.session!.activeDocId()).toBe("scene-1");
      expect(m.editor.selection()).toEqual(before);
    } finally { release(); m.destroy(); }
  });

  test("a passage deleted while it is being opened stays closed", async () => {
    const h = host({ walks: [[...walk(), trash], binned()] });
    let release = (): void => {};
    let wait: Promise<void> | null = null;
    const inner = withKnowledge(h, () => [passage]);
    const m = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "doc_load" && args?.itemId === "scene-0" && wait !== null) await wait;
      return inner(cmd, args);
    } }));
    try {
      m.navigator.selectById("scene-1"); m.navigator.activate(); await settle();
      m.menuActions.openKnowledge(); await settle();
      wait = new Promise<void>((resolve) => { release = resolve; });
      openPassage(); await settle();
      await m.outline!.remove("scene-0"); await settle();
      release(); await settle();
      expect(m.session!.activeDocId()).toBe("scene-1");
    } finally { release(); m.destroy(); }
  });

  test("a watch term saved after Knowledge was closed is no longer unsaved", async () => {
    const h = host();
    let release = (): void => {};
    const wait = new Promise<void>((resolve) => { release = resolve; });
    let terms: unknown[] = [];
    const inner = withKnowledge(h);
    const m = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "craft_watchlist_get") return terms;
      if (cmd === "craft_watchlist_set") { await wait; terms = args!.terms as unknown[]; return null; }
      return inner(cmd, args);
    } }));
    try {
      m.menuActions.openCraftReports(); await settle();
      const input = document.querySelector<HTMLInputElement>("#craft-watch-text")!;
      input.value = "harbor";
      [...document.querySelectorAll<HTMLButtonElement>("#craft-reports button")].find((b) => b.textContent === "Add to watchlist")!.click();
      await settle();
      document.querySelector("#craft-panel")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      m.menuActions.openCraftReports(); await settle();
      release(); await settle();
      expect(document.querySelector("#craft-watchlist")!.textContent).toContain("harbor");
      expect(m.reviewPending()).toBe(false);
    } finally { release(); m.destroy(); }
  });

  test("leaving waits for a page size still being saved from the proof", async () => {
    const h = host();
    const page = { width_um: 1, height_um: 2, name: "a" };
    let design = { font: "Crimson Text", page, glyph: "x", margins: { top_um: 1, bottom_um: 1, inner_um: 1, outer_um: 1 } };
    let release = (): void => {};
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const m = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "book_design_get") return { design, fonts: [design.font], page_sizes: [page, { width_um: 3, height_um: 4, name: "b" }], presets: [] };
      if (cmd === "book_design_set" || cmd === "book_layout_set") { await wait; design = { ...design, page: { width_um: 3, height_um: 4, name: "b" } }; return design; }
      if (cmd === "chapter_style_get") return { style: { glyph: null, new_page: false, caps_title: false, drop_cap: false, ornament_above: false, sink: "none" }, glyphs: [] };
      return h.invoke(cmd, args);
    } }));
    try {
      m.menuActions.openPdfPreview(); await settle(); await settle();
      const select = document.querySelector<HTMLSelectElement>("#proof-page-select")!;
      select.value = "b"; select.dispatchEvent(new Event("change")); await settle();
      expect(m.reviewPending()).toBe(true);
      let left: boolean | null = null;
      void m.prepareToLeave().then((answered) => { left = answered; });
      await settle();
      expect(left).toBeNull();
      release(); await settle();
      expect(left as boolean | null).toBe(true);
      expect(design.page.name).toBe("b");
    } finally { release(); m.destroy(); }
  });

  test("a design change shows in an open proof, and a deleted scene leaves an open map", async () => {
    const h = host({ walks: [[...walk(), trash], binned()], appearances: { "scene-0": ["m-ada"] },
      cast: [{ id: "m-ada", kind: "character", name: "Ada", summary: "", fields: [], aliases: [] }] });
    let design = { font: "Crimson Text", page: { width_um: 1, height_um: 2, name: "a" }, glyph: "x", margins: { top_um: 1, bottom_um: 1, inner_um: 1, outer_um: 1 } };
    const sizes = [design.page, { width_um: 3, height_um: 4, name: "b" }];
    const m = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "book_design_get") return { design, fonts: [design.font], page_sizes: sizes, presets: [] };
      if (cmd === "book_design_set") { design = { ...design, page: args!.page as typeof design.page ?? sizes[1]! }; return design; }
      if (cmd === "chapter_style_get") return { style: { glyph: null, new_page: false, caps_title: false, drop_cap: false, ornament_above: false, sink: "none" }, glyphs: [] };
      return h.invoke(cmd, args);
    } }));
    try {
      m.menuActions.openPdfPreview(); await settle(); await settle();
      const proof = (): string => document.querySelector<HTMLSelectElement>("#proof-page-select")!.value;
      expect(proof()).toBe("a");
      m.menuActions.openBookDesign(); await settle();
      const select = document.querySelector<HTMLSelectElement>("#design-page-select")!;
      select.value = "b"; select.dispatchEvent(new Event("change")); await settle();
      expect(proof()).toBe("b");
      const map = (): boolean => document.querySelector('.appears-map-row[data-id="scene-0"]') !== null;
      m.menuActions.openAppearancesMap(); await settle();
      expect(map()).toBe(true);
      await m.outline!.remove("scene-0"); await settle();
      expect(map()).toBe(false);
    } finally { m.destroy(); }
  });

  test.each([[2000, true], [null, false]] as const)("a passage opened from a panel is not left behind it (panel %s)", async (wide, closes) => {
    const h = host(); const m = await mountProject(deps({ invoke: withKnowledge(h, () => [passage]) }));
    try {
      m.menuActions.openKnowledge(); await settle(); reportSide("inspector", wide);
      openPassage(); await settle(); await settle();
      expect(document.querySelector<HTMLElement>("#craft-panel")!.hidden).toBe(closes);
    } finally { reportSide("inspector", null); m.destroy(); }
  });

  test("leaving waits for book design changes still being saved", async () => {
    const h = host();
    let design = { font: "Crimson Text", page: { width_um: 1, height_um: 2, name: "a" }, glyph: "x",
      margins: { top_um: 1, bottom_um: 1, inner_um: 1, outer_um: 1 } } as Record<string, unknown>;
    const first = design;
    let release = (): void => {};
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const m = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "book_design_get") return { design, fonts: ["EB Garamond", "Alegreya"], page_sizes: [first.page], presets: [] };
      if (cmd === "book_design_set") { await wait; design = { ...design, font: args!.font }; return design; }
      return h.invoke(cmd, args);
    } }));
    try {
      m.menuActions.openBookDesign(); await settle();
      for (const font of ["EB Garamond", "Alegreya"]) {
        document.querySelector<HTMLButtonElement>(`[data-design-kind="font"][data-design-value="${font}"]`)!.click();
      }
      expect(m.reviewPending()).toBe(true);
      let left: boolean | null = null;
      void m.prepareToLeave().then((answered) => { left = answered; });
      await settle();
      expect(left).toBeNull();
      release(); await settle();
      expect(left as boolean | null).toBe(true);
      expect(design.font).toBe("Alegreya");
    } finally { release(); m.destroy(); }
  });

  test("leaving asks about a source or link typed in Knowledge, and not once it was added", async () => {
    const h = host();
    const inner = withKnowledge(h);
    const m = await mountProject(deps({ invoke: async (cmd, args) =>
      cmd === "knowledge_link_create" || cmd === "research_import_pick" ? {} : inner(cmd, args) }));
    try {
      m.menuActions.openKnowledge(); await settle();
      const fields = [...document.querySelectorAll<HTMLTextAreaElement>("#craft-knowledge textarea")];
      expect(fields).toHaveLength(4);
      for (const field of fields) {
        field.value = "original text";
        expect(m.reviewPending()).toBe(true);
        field.value = "";
        expect(m.reviewPending()).toBe(false);
      }
      fields[0]!.value = fields[2]!.value = "original text";
      const staying = m.prepareToLeave(); await settle();
      expect(document.querySelector("dialog.upgrade-prompt p")!.textContent).toContain("Knowledge");
      answer(0);
      expect(await staying).toBe(false);
      for (const id of ["craft-import-file", "craft-add-link"]) document.getElementById(id)!.click();
      await settle();
      expect(m.reviewPending()).toBe(false);
      fields[2]!.value = "another";
      expect(m.reviewPending()).toBe(true);
    } finally { m.destroy(); }
  });

  /** A collection whose first chapter's fields the host keeps. */
  async function collection() {
    const h = host({ preset: "collection" });
    const state = { rows: walk(), author: "A", failRead: false };
    const m = await mountProject(deps({ invoke: async (cmd, args) => {
      if (cmd === "project_items") { if (state.failRead) throw new Error("no answer"); return state.rows; }
      if (cmd === "story_get") return { ...state.rows[1]!, author: state.author };
      if (cmd === "story_save" || cmd === "item_rename" || cmd === "item_set_state") {
        const row = state.rows[1]!;
        if (args!.baseRev !== row.rev) throw new Error("revision mismatch");
        const next = { ...row, rev: row.rev + 1 };
        if (cmd !== "item_set_state") next.title = String(args!.title).trim();
        if (cmd === "item_set_state") next.state = args!.state as string | null;
        if (cmd === "story_save") { next.state = args!.status as string | null; state.author = String(args!.author); }
        state.rows = state.rows.map((item) => (item === row ? next : item));
        return next.rev;
      }
      return h.invoke(cmd, args);
    } }));
    const field = <E extends HTMLElement = HTMLInputElement>(id: string): E => document.querySelector<E>(`#story-${id}`)!;
    return { m, state, field, open: async (): Promise<void> => {
      m.navigator.selectById("chapter-0");
      press("F10", { shiftKey: true }); await settle();
      document.querySelector<HTMLButtonElement>("#nav-context-story")!.click(); await settle();
    } };
  }

  test("open panels about a row follow an undone state and a rename", async () => {
    const { m } = await collection();
    try {
      m.navigator.selectById("chapter-0");
      m.menuActions.openRevisionState(); await settle();
      const pressed = (): string => document.querySelector<HTMLElement>('#state-panel [aria-pressed="true"]')!.dataset.stateValue!;
      document.querySelector<HTMLButtonElement>('[data-state-value="revised"], [data-state-value="draft"]')!.click(); await settle();
      expect(pressed()).not.toBe("");
      await m.outline!.undo(); await settle();
      expect(pressed()).toBe("");
      m.menuActions.openSynopsis(); await settle();
      await m.outline!.rename("chapter-0", "Two"); await settle();
      expect(document.querySelector("#synopsis-status")!.textContent).toContain("Two");
      m.menuActions.openAppearances(); await settle();
      await m.outline!.rename("chapter-0", "Three"); await settle();
      expect(document.querySelector("#appears-status")!.textContent).toContain("Three");
    } finally { m.destroy(); }
  });

  test("open story fields take over a title changed in the outline and can still be saved", async () => {
    const { m, state, field, open } = await collection();
    try {
      await open();
      field("author").value = "Ada";
      await m.outline!.rename("chapter-0", "Two"); await settle();
      expect([field("title").value, field("author").value]).toEqual(["Two", "Ada"]);
      field("title").value = "Mine";
      await m.outline!.rename("chapter-0", "Three"); await settle();
      expect(field("title").value).toBe("Mine");
      field("save").click(); await settle();
      expect([state.rows[1]!.title, state.author]).toEqual(["Mine", "Ada"]);
    } finally { m.destroy(); }
  });

  test("a space after an unchanged story title is no step", async () => {
    const { m, field, open } = await collection();
    try {
      await m.outline!.rename("chapter-0", "Two"); await m.outline!.undo();
      await open();
      field("title").value = "One ";
      field("save").click(); await settle();
      expect([m.outline!.canUndo(), m.outline!.canRedo()]).toEqual([false, true]);
    } finally { m.destroy(); }
  });

  test("a title saved in the story fields is a step of its own", async () => {
    const { m, state, field, open } = await collection();
    try {
      await m.outline!.rename("chapter-0", "Two");
      await open();
      field("title").value = "Three";
      field<HTMLSelectElement>("status").value = "done";
      field("save").click(); await settle();
      const now = (): unknown[] => [state.rows[1]!.title, state.rows[1]!.state];
      expect(now()).toEqual(["Three", "done"]);
      await m.outline!.undo();
      expect(now()).toEqual(["Two", null]);
      await m.outline!.redo();
      expect(now()).toEqual(["Three", "done"]);
      await m.outline!.undo(); await m.outline!.undo();
      expect(now()).toEqual(["One", null]);
      // A newer title leaves nothing older to redo.
      await open();
      field("title").value = "Four";
      field("save").click(); await settle();
      expect(m.outline!.canRedo()).toBe(false);
    } finally { m.destroy(); }
  });

  test("undo after a save whose outline could not be read again steps back from that save", async () => {
    const { m, state, field, open } = await collection();
    try {
      await m.outline!.rename("chapter-0", "Two");
      await open();
      field("title").value = "Three";
      state.failRead = true;
      field("save").click(); await settle();
      state.failRead = false;
      await m.outline!.undo();
      expect(state.rows[1]!.title).toBe("Two");
      await m.outline!.undo();
      expect(state.rows[1]!.title).toBe("One");
    } finally { m.destroy(); }
  });

  test("a byline the host never got stays in the story fields", async () => {
    const { m, state, field, open } = await collection();
    try {
      await open();
      // The outline falls behind, and the read before the save fails as well.
      state.failRead = true;
      await m.outline!.rename("chapter-0", "Two");
      field("author").value = "Jane Campbell";
      field("save").click(); await settle();
      expect(state.author).toBe("A");
      expect(field("author").value).toBe("Jane Campbell");
      expect(document.querySelector<HTMLElement>("#story-panel")!.hidden).toBe(false);
      expect(m.reviewPending()).toBe(true);
    } finally { m.destroy(); }
  });

  test("opening the story fields again keeps what was typed", async () => {
    const { m, field, open } = await collection();
    try {
      await open();
      field("author").value = "Jane Campbell";
      await open();
      expect(field("author").value).toBe("Jane Campbell");
      expect(m.reviewPending()).toBe(true);
    } finally { m.destroy(); }
  });

  test("leaving asks about a byline typed in the story fields", async () => {
    const { m, state, field, open } = await collection();
    try {
      await open();
      expect(m.reviewPending()).toBe(false);
      field("author").value = "Jane Campbell";
      const staying = m.prepareToLeave(); await settle();
      answer(0);
      expect(await staying).toBe(false);
      expect(field("author").value).toBe("Jane Campbell");
      field("save").click(); await settle();
      expect(state.author).toBe("Jane Campbell");
      expect(m.reviewPending()).toBe(false);
    } finally { m.destroy(); }
  });
});
