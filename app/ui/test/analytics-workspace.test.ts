import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterEach, expect, test } from "bun:test";
import { createAnalyticsWorkspace } from "../src/analytics-workspace";
import type { AnalyticsView } from "../src/analytics-metrics";
import type { LibraryOverview } from "../src/library";
import type { BookStats } from "../src/library-summary";
import { HostCommandError } from "../src/command-error";
import { formatShortDate, plural, t } from "../src/i18n";

if (typeof globalThis.document === "undefined") GlobalRegistrator.register();

function view(): AnalyticsView {
  return { generation: 7, session_id: null, selected_category: null, custom_categories: [], tracking_on: true,
    structure: { parts: 0, chapters: 1, scenes: 1, revision_states: {}, revision_passes: 0, tasks_open: 0, tasks_done: 0, comments_open: 0, comments_resolved: 0 }, report: {
    recording_enabled: false, metric_version: 1, motivation_since_ms: null, motivation_since_day: null, motivation_visible: false,
    forecast_goal_words: null, sessions: [], more_sessions: 0, source_definition: "", coverage_definition: "",
  } };
}

afterEach(() => { document.body.replaceChildren(); });

test("recording starts only after the writer chooses it and carries the generation boundary", async () => {
  const calls: Array<[string, Record<string, unknown> | undefined]> = [];
  let current = view();
  const workspace = createAnalyticsWorkspace({
    invoke: async (command, args) => {
      calls.push([command, args]);
      if (command === "analytics_get") return current;
      if (command === "analytics_set_recording") { current = { ...current, session_id: "session", report: { ...current.report, recording_enabled: true } }; return null; }
      throw new Error(command);
    },
    drain: async () => {}, bookWords: async () => 12, openStatistics: () => {}, onDismiss: () => {},
  });
  await workspace.open();
  expect(calls.some(([command]) => command === "analytics_set_recording")).toBe(false);
  expect(document.getElementById("analytics-workspace")?.textContent).toContain("No sessions recorded here yet.");
  // The method moved off the page into help marks, still the marks'
  // accessible descriptions: a session's span is not writing time.
  const span = document.getElementById("analytics-help-history")!;
  expect(span.getAttribute("aria-label")).toBe("About Sessions and corrections");
  expect(document.getElementById(span.getAttribute("aria-describedby")!)?.textContent).toContain("not time spent writing");
  expect(document.querySelector(".analytics-content > p")).toBeNull();
  const from = document.getElementById("analytics-from") as HTMLInputElement;
  from.focus();
  from.value = "2026-09-25";
  from.dispatchEvent(new Event("change"));
  expect((document.activeElement as HTMLElement).id).toBe("analytics-from");
  document.getElementById("analytics-record-toggle")!.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(calls.find(([command]) => command === "analytics_set_recording")?.[1]).toEqual({
    generation: 7, sessionId: null, enabled: true, category: { id: "drafting", name: "" },
  });
  workspace.destroy();
});

test("recording discloses disabled global time tracking", async () => {
  const current = view();
  current.tracking_on = false;
  current.report.recording_enabled = true;
  const workspace = createAnalyticsWorkspace({
    invoke: async () => current, drain: async () => {}, bookWords: async () => 0,
    openStatistics: () => {}, onDismiss: () => {},
  });
  await workspace.open();
  expect(document.getElementById("analytics-workspace")?.textContent).toContain("Time tracking is off, so this book records no minutes");
  workspace.destroy();
});

test("a late read cannot repaint after the workspace closes", async () => {
  let finish!: (value: AnalyticsView) => void;
  const pending = new Promise<AnalyticsView>((resolve) => { finish = resolve; });
  const workspace = createAnalyticsWorkspace({
    invoke: async () => pending, drain: async () => {}, bookWords: async () => 0, openStatistics: () => {}, onDismiss: () => {},
  });
  const opening = workspace.open();
  workspace.close();
  finish(view());
  await opening;
  expect(document.getElementById("analytics-workspace")?.hidden).toBe(true);
  expect(document.getElementById("analytics-workspace")?.textContent).not.toContain("No sessions recorded here yet");
  workspace.destroy();
});

test("a delayed action cannot run on a reopened Analytics view", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let block = false;
  const calls: string[] = [];
  const workspace = createAnalyticsWorkspace({
    invoke: async (command) => { calls.push(command); return command === "analytics_get" ? view() : "exported.json"; },
    drain: async () => { if (block) await pending; }, bookWords: async () => 0,
    openStatistics: () => {}, onDismiss: () => {},
  });
  await workspace.open();
  block = true;
  document.getElementById("analytics-record-toggle")!.click();
  document.getElementById("analytics-export")!.click();
  workspace.close();
  block = false;
  await workspace.open();
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(calls).not.toContain("analytics_set_recording");
  expect(calls).not.toContain("analytics_raw_export");
  workspace.destroy();
});

test("a dismissed export cannot publish a late success status", async () => {
  let finish!: (path: string) => void;
  const pending = new Promise<string>((resolve) => { finish = resolve; });
  const workspace = createAnalyticsWorkspace({
    invoke: async (command) => command === "analytics_get" ? view() : pending,
    drain: async () => {}, bookWords: async () => 0,
    openStatistics: () => {}, onDismiss: () => {},
  });
  await workspace.open();
  document.getElementById("analytics-export")!.click();
  workspace.close();
  finish("exported.json");
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(document.getElementById("analytics-status")?.textContent).not.toContain("exported.json");
  workspace.destroy();
});

test("library scope rejects a report whose pin changed after the overview", async () => {
  const book = { path: "book.db", name: "Book", modified_at: 0, opened_at: null,
    identity_id: "original", identity_name: "Name", book_id: "book-id", series: null, universe: null,
    membership_error: null, cover: { state: "none" as const, data_uri: null }, error: null, missing: false };
  const overview: LibraryOverview = { identities: [], selected_identity: null, vault_error: null, settings_error: null, books: [book], more: 0, took_ms: 0 };
  const stats: BookStats = { book_id: "book-id", identity_id: "original", membership: { version: 1, series: null, universe: null },
    words: 400, unreadable_documents: 0, documents: 1, activity: null, activity_interrupted: false,
    activity_warning: null, read_at_ms: 1, took_ms: 0 };
  const workspace = createAnalyticsWorkspace({
    invoke: async (command) => {
      if (command === "analytics_get") return view();
      if (command === "library_overview") return overview;
      if (command === "library_book_stats") return stats;
      if (command === "analytics_book_report") return { book_id: "book-id", identity_id: "changed",
        membership: stats.membership, report: view().report };
      throw new Error(command);
    },
    drain: async () => {}, bookWords: async () => 0, openStatistics: () => {}, onDismiss: () => {},
  });
  await workspace.open();
  const scope = document.getElementById("analytics-scope") as HTMLSelectElement;
  scope.value = "library";
  scope.dispatchEvent(new Event("change"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const figures = [...document.querySelectorAll(".analytics-figure strong")].map((element) => element.textContent);
  expect(figures[2]).toBe("0");
  expect(document.getElementById("analytics-workspace")?.textContent).toContain("Sessions for 1 book were unavailable.");
  // Non-zero reasons only: nothing was left out for copies.
  expect(document.getElementById("analytics-workspace")?.textContent).not.toContain("have copies");

  overview.books = [book, { ...book, path: "copy.db" }];
  const series = () => document.getElementById("analytics-scope-series") as HTMLSelectElement;
  series().focus();
  series().dispatchEvent(new Event("change"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(document.activeElement).toBe(series());
  const copies = document.getElementById("analytics-copy-book-id") as HTMLSelectElement;
  expect([...copies.options].slice(1).map((option) => option.textContent)).toEqual(["Book (book.db)", "Book (copy.db)"]);
  workspace.destroy();
});

test("library statistics do not promise that one book's export holds every session", async () => {
  const held = view(); held.report.more_sessions = 3;
  const workspace = createAnalyticsWorkspace({
    invoke: async (command) => {
      if (command === "analytics_get") return held;
      if (command === "library_overview") return { identities: [], selected_identity: null, vault_error: null, settings_error: null, more: 0, took_ms: 0,
        books: [{ path: "a.db", name: "Book", modified_at: 0, opened_at: null, identity_id: null, identity_name: null, book_id: "one", series: null, universe: null,
          membership_error: null, cover: { state: "none", data_uri: null }, error: null, missing: false }] };
      if (command === "library_book_stats") return { book_id: "one", identity_id: null, membership: { version: 1, series: null, universe: null }, words: 4,
        unreadable_documents: 0, documents: 1, activity: null, activity_interrupted: false, activity_warning: null, read_at_ms: 1, took_ms: 0 };
      if (command === "analytics_book_report") return { book_id: "one", identity_id: null, membership: { version: 1, series: null, universe: null }, report: held.report };
      throw new Error(command);
    },
    drain: async () => {}, bookWords: async () => 0, openStatistics: () => {}, onDismiss: () => {},
  });
  await workspace.open();
  const text = () => document.getElementById("analytics-workspace")!.textContent;
  const exportText = () => document.getElementById("analytics-export")!.textContent;
  expect(text()).toContain(plural("analytics.gaps.more", 3));
  expect(exportText()).toBe("Export session history");
  const scope = document.getElementById("analytics-scope") as HTMLSelectElement;
  scope.value = "library"; scope.dispatchEvent(new Event("change"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(text()).toContain(plural("analytics.gaps.more.library", 3));
  expect(text()).not.toContain(plural("analytics.gaps.more", 3));
  expect(exportText()).toBe("Export session history of the open book");
  workspace.destroy();
});

test("text that is no number does not erase the word goal", async () => {
  const sent: unknown[] = [];
  const workspace = createAnalyticsWorkspace({
    invoke: async (command, args) => {
      if (command === "analytics_set_motivation") sent.push((args as { goalWords: number | null }).goalWords);
      return view();
    },
    drain: async () => {}, bookWords: async () => 0, openStatistics: () => {}, onDismiss: () => {},
  });
  await workspace.open();
  const goal = () => document.getElementById("analytics-goal") as HTMLInputElement;
  const field = goal();
  Object.defineProperty(field, "validity", { configurable: true, value: { badInput: true } });
  field.value = ""; field.dispatchEvent(new Event("change"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(sent).toEqual([]);
  expect(document.getElementById("analytics-status")!.textContent).toContain(t("analytics.error.number"));
  Object.defineProperty(field, "validity", { value: { badInput: false } });
  field.dispatchEvent(new Event("change"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(sent).toEqual([null]);
  workspace.destroy();
});

test("a filter or a chosen copy that is gone stops leaving books out", async () => {
  const book = { path: "a.db", name: "Book", modified_at: 0, opened_at: null,
    identity_id: "pen", identity_name: "Name", book_id: "one", series: { id: "s", name: "Series", position: null }, universe: { id: "u", name: "World" },
    membership_error: null, cover: { state: "none" as const, data_uri: null }, error: null, missing: false };
  const copy = { ...book, path: "copy.db" };
  const overview = { identities: [{ id: "pen", name: "Name" }], selected_identity: null, vault_error: null, settings_error: null,
    books: [book, copy, { ...book, path: "third.db" }, { ...book, path: "b.db", book_id: "two", series: null, universe: null }], more: 0, took_ms: 0 } as unknown as LibraryOverview;
  let asked: string[] = [];
  const workspace = createAnalyticsWorkspace({
    invoke: async (command, args) => {
      if (command === "analytics_get") return view();
      if (command === "library_overview") return overview;
      if (command === "library_book_stats") asked.push((args as { path: string }).path);
      throw new Error(command);
    },
    drain: async () => {}, bookWords: async () => 0, openStatistics: () => {}, onDismiss: () => {},
  });
  await workspace.open();
  const choose = async (id: string, value: string) => {
    asked = [];
    const select = document.getElementById(id) as HTMLSelectElement;
    select.value = value; select.dispatchEvent(new Event("change"));
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  await choose("analytics-scope", "library");
  await choose("analytics-copy-one", "copy.db");
  expect(asked).toEqual(["copy.db", "b.db"]);
  // The chosen copy is deleted: the two left are a question again, and one alone is none.
  overview.books.splice(1, 1);
  await choose("analytics-scope", "library");
  expect(asked).toEqual(["b.db"]);
  const copies = document.getElementById("analytics-copy-one") as HTMLSelectElement;
  expect([copies.value, copies.selectedIndex]).toEqual(["", 0]);
  expect(document.getElementById("analytics-workspace")?.textContent).toContain(plural("analytics.library.unknown.copies", 1));
  overview.books.splice(1, 1);
  await choose("analytics-scope", "library");
  expect(asked).toEqual(["a.db", "b.db"]);
  for (const [filter, value, lost] of [["series", "s", { series: null }], ["universe", "u", { universe: null }], ["identity", "pen", {}]] as const) {
    const held = { ...overview, books: [...overview.books], identities: [...overview.identities] };
    await choose(`analytics-scope-${filter}`, value);
    expect(asked).toContain("a.db");
    overview.books[0] = { ...overview.books[0]!, ...lost };
    if (filter === "identity") { overview.identities = []; overview.books = overview.books.map((row) => ({ ...row, identity_id: null })); }
    await choose("analytics-scope", "library");
    expect(asked).toEqual(["a.db", "b.db"]);
    Object.assign(overview, held);
  }
  workspace.destroy();
});

test("legacy custom names stay distinguishable and active duplicates get a localized refusal", async () => {
  const current = view();
  current.custom_categories = [
    { category: { id: "a", name: "Harbour" }, retired: false },
    { category: { id: "b", name: "harbour" }, retired: false },
    { category: { id: "c", name: "Harbour" }, retired: true },
  ];
  const calls: string[] = [];
  const workspace = createAnalyticsWorkspace({
    invoke: async (command) => { calls.push(command); return current; },
    drain: async () => {}, bookWords: async () => 0, openStatistics: () => {}, onDismiss: () => {},
  });
  await workspace.open();
  const chosen = document.getElementById("analytics-category-select") as HTMLSelectElement;
  expect([...chosen.options].map((option) => option.textContent)).toContain("Harbour (custom 1)");
  expect([...chosen.options].map((option) => option.textContent)).toContain("harbour (custom 2)");
  const filter = document.getElementById("analytics-category-filter") as HTMLSelectElement;
  expect([...filter.options].map((option) => option.textContent)).toContain("Harbour (retired custom 3)");
  const input = document.getElementById("analytics-custom-name") as HTMLInputElement;
  input.value = "  HARBOUR  ";
  document.getElementById("analytics-custom-add")!.click();
  expect(calls).not.toContain("analytics_custom_add");
  expect(document.getElementById("analytics-status")?.textContent).toContain("already has that name");
  workspace.destroy();
});

test("a concurrent duplicate refusal uses the localized category message", async () => {
  const workspace = createAnalyticsWorkspace({
    invoke: async (command) => {
      if (command === "analytics_get") return view();
      throw new HostCommandError(command, { version: 1, code: "operation_failed", operation: command,
        detail: "analytics_category_name_taken" });
    },
    drain: async () => {}, bookWords: async () => 0, openStatistics: () => {}, onDismiss: () => {},
  });
  await workspace.open();
  (document.getElementById("analytics-custom-name") as HTMLInputElement).value = "New name";
  document.getElementById("analytics-custom-add")!.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(document.getElementById("analytics-status")?.textContent).toBe("An active activity already has that name. Choose a different name.");
  workspace.destroy();
});

test("Escape during IME composition does not dismiss Analytics", async () => {
  const workspace = createAnalyticsWorkspace({
    invoke: async () => view(), drain: async () => {}, bookWords: async () => 0,
    openStatistics: () => {}, onDismiss: () => {},
  });
  await workspace.open();
  const element = document.getElementById("analytics-workspace")!;
  element.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }));
  expect(element.hidden).toBe(false);
  element.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(element.hidden).toBe(true);
  workspace.destroy();
});

test("correcting minutes keeps the retired activity a segment was recorded under", async () => {
  const current = view(); const sent: Record<string, unknown>[] = [];
  const worlds = { id: "w", name: "Worldbuilding" };
  current.custom_categories = [{ category: worlds, retired: true }, { category: { id: "x", name: "Other" }, retired: true }];
  current.report.sessions = [{ id: "s", started_ms: 1, ended_ms: 2, start_day: "2026-09-24", start_offset_min: 0, metric_version: 1, gap: false,
    segments: [{ id: "seg", category: worlds, started_ms: 1, ended_ms: 2, gap: false, movements: [], adjustment: null,
      minutes: [{ utc_minute: 1, local_day: "2026-09-24", offset_min: 0 }] }] }];
  const workspace = createAnalyticsWorkspace({
    invoke: async (command, args) => { if (command === "analytics_adjust") sent.push(args!); return current; },
    drain: async () => {}, bookWords: async () => 0, openStatistics: () => {}, onDismiss: () => {},
  });
  await workspace.open();
  document.getElementById("analytics-correction-seg")?.click();
  (document.getElementById("analytics-minutes-seg") as HTMLInputElement).value = "4";
  const select = document.querySelector<HTMLSelectElement>(".analytics-correction-form select")!;
  expect([...select.options].map((option) => option.value)).not.toContain("x");
  document.getElementById("analytics-correction-save-seg")!.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(sent[0]!.adjustment).toMatchObject({ category: null, minutes: 4 });
  workspace.destroy();
});

function session(id: string, day: string, minutes: number): AnalyticsView["report"]["sessions"][number] {
  return { id, started_ms: 1, ended_ms: 2, start_day: day, start_offset_min: 0, metric_version: 1, gap: false,
    segments: [{ id: `seg-${id}`, category: { id: "drafting", name: "" }, started_ms: 1, ended_ms: 2, gap: false, adjustment: null,
      movements: [{ item_id: "i", local_day: day, source: "typing", added: 140, deleted: 0 }] as never,
      minutes: Array.from({ length: minutes }, (_, at) => ({ utc_minute: at, local_day: day, offset_min: 0 })) }] };
}

test("saving one correction keeps what was typed in another", async () => {
  const current = view();
  current.report.sessions = [session("a", "2026-09-24", 1), session("b", "2026-09-24", 1), session("c", "2026-09-24", 1)];
  const workspace = createAnalyticsWorkspace({
    invoke: async () => structuredClone(current),
    drain: async () => {}, bookWords: async () => 0, openStatistics: () => {}, onDismiss: () => {},
  });
  await workspace.open();
  const minutes = (id: string) => document.getElementById(`analytics-minutes-seg-${id}`) as HTMLInputElement | null;
  for (const id of ["a", "b", "c"]) document.getElementById(`analytics-correction-seg-${id}`)!.click();
  minutes("a")!.value = "4"; minutes("b")!.value = "9";
  const form = minutes("b")!.closest(".analytics-correction-form")!;
  form.querySelector("select")!.value = "revision";
  form.querySelector<HTMLInputElement>("[type=checkbox]")!.checked = true;
  // What nobody touched follows the saved value.
  current.report.sessions[2]!.segments[0]!.adjustment = { category: null, minutes: 7, source_totals: null, excluded: false, reason: null } as never;
  document.getElementById("analytics-correction-save-seg-a")!.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(minutes("a")).toBeNull();
  expect(minutes("b")!.value).toBe("9");
  expect(minutes("c")!.value).toBe("7");
  const again = minutes("b")!.closest(".analytics-correction-form")!;
  expect(again.querySelector("select")!.value).toBe("revision");
  expect(again.querySelector<HTMLInputElement>("[type=checkbox]")!.checked).toBe(true);
  document.getElementById("analytics-correction-seg-b")!.click();
  document.getElementById("analytics-correction-seg-b")!.click();
  expect(minutes("b")!.value).toBe("");
  workspace.destroy();
});

test("what is not sent yet survives a repaint and ends when it is", async () => {
  const current = view();
  let during = (): void => {};
  const workspace = createAnalyticsWorkspace({
    invoke: async (command) => { if (command === "analytics_custom_add") during(); return structuredClone(current); },
    drain: async () => {}, bookWords: async () => 0, openStatistics: () => {}, onDismiss: () => {},
  });
  await workspace.open();
  const field = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const values = (): string[] => [field<HTMLInputElement>("analytics-custom-name").value, field<HTMLSelectElement>("analytics-category-select").value];
  const change = (id: string, value: string, event = "change"): void => {
    field<HTMLInputElement>(id).value = value; field(id).dispatchEvent(new Event(event));
  };
  change("analytics-custom-name", "Plotting", "input"); change("analytics-category-select", "revision");
  change("analytics-from", "2026-09-25");
  expect(values()).toEqual(["Plotting", "revision"]);
  field("analytics-custom-add").click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(values()).toEqual(["", "revision"]);
  change("analytics-custom-name", "Research", "input");
  during = () => { change("analytics-custom-name", "Translation", "input"); };
  field("analytics-custom-add").click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(values()).toEqual(["Translation", "revision"]);
  change("analytics-custom-name", "", "input");
  field("analytics-record-toggle").click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(values()).toEqual(["", "drafting"]);
  workspace.destroy();
});

test("two sessions of one minute are told apart by more than the time they share", async () => {
  const current = view();
  current.report.sessions = ["01940a8e-0000-7000-8000-00000000aaaa", "01940a8e-0001-7000-8000-00000000bbbb"].map((id) =>
    ({ ...session(id, "2026-09-24", 1), started_ms: Date.UTC(2026, 8, 24, 20, 5), start_offset_min: 120 }));
  const workspace = createAnalyticsWorkspace({
    invoke: async () => current, drain: async () => {}, bookWords: async () => 0, openStatistics: () => {}, onDismiss: () => {},
  });
  await workspace.open();
  const titles = [...document.querySelectorAll(".analytics-session h4")].map((title) => title.textContent!.replace(/\s/g, " "));
  expect(titles.map((title) => title.slice(title.indexOf("10:05")))).toEqual(["10:05 PM, session 0000aaaa", "10:05 PM, session 0000bbbb"]);
  workspace.destroy();
});

test("an activity is retired without moving the recording to it", async () => {
  const current = view(); const sent: [string, Record<string, unknown> | undefined][] = [];
  current.report.recording_enabled = true; current.session_id = "s";
  current.selected_category = { id: "now", name: "Now" };
  current.custom_categories = [{ category: { id: "now", name: "Now" }, retired: false }, { category: { id: "old", name: "Old" }, retired: false },
    { category: { id: "gone", name: "Gone" }, retired: true }];
  const workspace = createAnalyticsWorkspace({
    invoke: async (command, args) => { if (command !== "analytics_get") sent.push([command, args]); return current; },
    drain: async () => {}, bookWords: async () => 0, openStatistics: () => {}, onDismiss: () => {},
  });
  await workspace.open();
  const choice = document.getElementById("analytics-retire-select") as HTMLSelectElement;
  expect([...choice.options].map((option) => option.value)).toEqual(["old"]);
  choice.dispatchEvent(new Event("change"));
  document.getElementById("analytics-custom-retire")!.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(sent).toEqual([["analytics_custom_retire", { generation: 7, sessionId: "s", id: "old" }]]);
  workspace.destroy();
});

test("starting streaks over leaves the forecast alone", async () => {
  const current = view();
  const yesterday = new Date(Date.now() - 86_400_000);
  const day = [yesterday.getFullYear(), yesterday.getMonth() + 1, yesterday.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
  current.report.sessions = [session("a", day, 1)];
  current.report.motivation_visible = true; current.report.forecast_goal_words = 1000;
  const workspace = createAnalyticsWorkspace({
    invoke: async () => current, drain: async () => {}, bookWords: async () => 0, openStatistics: () => {}, onDismiss: () => {},
  });
  const line = () => [...document.querySelectorAll("p")].find((p) => p.textContent!.includes("over the last 14 days"))?.textContent;
  await workspace.open();
  const before = line();
  expect(before).toBeDefined();
  current.report.motivation_since_ms = Date.now();
  workspace.close(); await workspace.open();
  expect(line()).toBe(before);
  // The day it was where the writer started over, not the day it was here.
  current.report.motivation_since_ms = 0; current.report.motivation_since_day = day;
  workspace.close(); await workspace.open();
  const since = [...document.querySelectorAll("#analytics-workspace p")].map((p) => p.textContent);
  expect(since).toContain(t("analytics.motivation.since", { date: formatShortDate(yesterday.getTime()) }));
  const typed = (net: number) => {
    current.report.sessions[0]!.segments[0]!.movements = [{ item_id: "scene", utc_ms: 1, utc_minute: 1, local_day: day, offset_min: 0, source: "typing", added: net, deleted: 0 }];
  };
  typed(1);
  workspace.close(); await workspace.open();
  expect(document.querySelector(".analytics-day")?.textContent).toContain("1 word typed (net)");
  typed(12345);
  workspace.close(); await workspace.open();
  const lines = () => [...document.querySelectorAll("#analytics-workspace p")].map((p) => p.textContent);
  const pace = line();
  const streakLine = () => lines().find((text) => text!.startsWith("Current streak"));
  const streak = streakLine();
  expect(streak).toBeDefined();
  const through = document.getElementById("analytics-through") as HTMLInputElement;
  through.value = "2001-01-01"; through.dispatchEvent(new Event("change"));
  expect(line()).toBe(pace);
  expect(streakLine()).toBe(streak);
  expect(lines()).toContain(t("analytics.no-match"));
  expect(lines()).toContain(t("analytics.since", { date: formatShortDate(yesterday.getTime()) }));
  expect(lines()).not.toContain(t("analytics.no-history"));
  workspace.close(); await workspace.open();
  through.value = ""; document.querySelector<HTMLInputElement>("#analytics-through")!.value = "";
  document.querySelector("#analytics-through")!.dispatchEvent(new Event("change"));
  expect(lines()).not.toContain(t("analytics.no-match"));
  expect(document.querySelector(".analytics-day")?.textContent).toContain("12,345 words typed (net)");
  expect(document.querySelector(".analytics-table")?.textContent).toContain("12,345");
  workspace.destroy();
});

/** A workspace whose host answers each change only when told to. */
function heldWorkspace(current: AnalyticsView) {
  const sent: [string, Record<string, unknown>][] = [];
  const answers: (() => void)[] = [];
  const workspace = createAnalyticsWorkspace({
    invoke: async (command, args) => {
      if (command !== "analytics_get") { sent.push([command, args!]); await new Promise<void>((resolve) => { answers.push(resolve); }); }
      return structuredClone(current);
    },
    drain: async () => {}, bookWords: async () => 0, openStatistics: () => {}, onDismiss: () => {},
  });
  const field = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  return { workspace, sent, field, settle, answer: async () => { answers.shift()!(); await settle(); } };
}

test("a goal typed while the last one is saved is kept and sent after it", async () => {
  const current = view();
  const { workspace, sent, field, settle, answer } = heldWorkspace(current);
  await workspace.open();
  const goal = (value: string, events: string[]): void => {
    const input = field<HTMLInputElement>("analytics-goal"); input.value = value;
    for (const event of events) input.dispatchEvent(new Event(event));
  };
  goal("100", ["input", "change"]); await settle();
  goal("200", ["input", "change"]); await settle();
  // One at a time, so the last one typed is the last one stored.
  expect(sent.map(([, args]) => args.goalWords)).toEqual([100]);
  current.report.forecast_goal_words = 100;
  await answer();
  expect(field<HTMLInputElement>("analytics-goal").value).toBe("200");
  await answer();
  expect(sent.map(([, args]) => args.goalWords)).toEqual([100, 200]);
  workspace.destroy();
});

test("a second press for the same change is sent once", async () => {
  const { workspace, sent, field, settle, answer } = heldWorkspace(view());
  await workspace.open();
  field("analytics-record-toggle").click(); field("analytics-record-toggle").click();
  await settle(); await answer();
  expect(sent).toHaveLength(1);
  workspace.destroy();
});

test("an activity picked while recording starts is applied to it", async () => {
  const current = view();
  const { workspace, sent, field, settle, answer } = heldWorkspace(current);
  await workspace.open();
  field("analytics-record-toggle").click(); await settle();
  const select = field<HTMLSelectElement>("analytics-category-select");
  select.value = "revision"; select.dispatchEvent(new Event("change"));
  current.session_id = "s"; current.report.recording_enabled = true;
  await answer(); await settle();
  expect(sent.map(([command, args]) => [command, (args.category as { id: string }).id])).toEqual([
    ["analytics_set_recording", "drafting"], ["analytics_set_category", "revision"]]);
  workspace.destroy();
});

test("a correction typed on while it is saved stays open with the later text", async () => {
  const current = view();
  current.report.sessions = [session("a", "2026-09-24", 1)];
  const { workspace, field, settle, answer } = heldWorkspace(current);
  await workspace.open();
  field("analytics-correction-seg-a").click();
  const minutes = () => field<HTMLInputElement>("analytics-minutes-seg-a");
  minutes().value = "4";
  field("analytics-correction-save-seg-a").click(); await settle();
  minutes().value = "45";
  await answer();
  expect(minutes()?.value).toBe("45");
  workspace.destroy();
});

test("nothing from the last time is offered while the workspace opens again", async () => {
  const { workspace, field } = heldWorkspace(view());
  await workspace.open();
  workspace.close();
  const opening = workspace.open();
  expect(field("analytics-record-toggle")).toBeNull();
  await opening;
  expect(field("analytics-record-toggle")).not.toBeNull();
  workspace.destroy();
});

test("closing sends what was pressed first, and then goes on", async () => {
  const sent: unknown[] = []; const answers: (() => void)[] = []; let opened = 0;
  const workspace = createAnalyticsWorkspace({
    invoke: async (command, args) => {
      if (command === "analytics_set_motivation") { sent.push(args!.goalWords); await new Promise<void>((resolve) => { answers.push(resolve); }); }
      return view();
    },
    drain: async () => {}, bookWords: async () => 0, openStatistics: () => { opened += 1; }, onDismiss: () => {},
  });
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  await workspace.open();
  const goal = (value: string): void => {
    const input = document.getElementById("analytics-goal") as HTMLInputElement; input.value = value;
    input.dispatchEvent(new Event("input")); input.dispatchEvent(new Event("change"));
  };
  goal("53"); await settle(); goal("84");
  document.getElementById("analytics-open-statistics")!.click(); await settle();
  expect(opened).toBe(0);
  answers[0]!(); await settle(); answers[1]!(); await settle(); await settle();
  expect([sent, opened, document.getElementById("analytics-workspace")!.hidden]).toEqual([[53, 84], 1, true]);
  workspace.destroy();
});

test("a refused change keeps the page open, and typed text is asked about", async () => {
  let fail = true;
  const workspace = createAnalyticsWorkspace({
    invoke: async (command) => { if (command === "analytics_set_motivation" && fail) throw new Error("the disk is full"); return view(); },
    drain: async () => {}, bookWords: async () => 0, openStatistics: () => {}, onDismiss: () => {},
  });
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const root = () => document.getElementById("analytics-workspace")!;
  await workspace.open();
  const goal = document.getElementById("analytics-goal") as HTMLInputElement;
  goal.value = "84"; goal.dispatchEvent(new Event("input")); goal.dispatchEvent(new Event("change"));
  document.getElementById("analytics-close")!.click(); await settle();
  expect([root().hidden, workspace.hasUnsaved(), document.getElementById("analytics-status")!.textContent!.includes("the disk is full")]).toEqual([false, true, true]);
  expect(document.querySelector("dialog.upgrade-prompt")).toBeNull();
  const press = (at: number) => document.querySelectorAll<HTMLButtonElement>("dialog.upgrade-prompt button")[at]!.click();
  document.getElementById("analytics-close")!.click(); press(0); await settle();
  expect([root().hidden, goal.value]).toEqual([false, "84"]);
  fail = false;
  document.getElementById("analytics-close")!.click(); press(1); await settle();
  expect(root().hidden).toBe(true);
  workspace.destroy();
});

test("the page under it hears no shortcut, and Tab stays inside", async () => {
  const workspace = createAnalyticsWorkspace({
    invoke: async () => view(), drain: async () => {}, bookWords: async () => 0, openStatistics: () => {}, onDismiss: () => {},
  });
  await workspace.open();
  const heard: string[] = [];
  const listen = (event: KeyboardEvent): void => { heard.push(event.key); };
  document.addEventListener("keydown", listen);
  const press = (target: HTMLElement, init: KeyboardEventInit): void => { target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); };
  try {
    for (const target of [document.getElementById("analytics-close")!, document.body])
      for (const key of ["f", "q"]) press(target, { key, ctrlKey: true });
    expect(heard).toEqual(["q", "q"]);
    const first = document.getElementById("analytics-close")!;
    first.focus(); press(first, { key: "Tab", shiftKey: true });
    const last = document.activeElement as HTMLElement;
    expect(last === first || !document.getElementById("analytics-workspace")!.contains(last)).toBe(false);
    press(last, { key: "Tab" });
    expect(document.activeElement?.id).toBe("analytics-close");
    workspace.close(); heard.length = 0;
    press(document.body, { key: "f", ctrlKey: true });
    expect(heard).toEqual(["f"]);
  } finally { document.removeEventListener("keydown", listen); workspace.destroy(); }
});
