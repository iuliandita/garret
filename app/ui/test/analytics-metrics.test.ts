import { describe, expect, test } from "bun:test";
import { emptyTotals, forecast, selectLibraryBooks, streak, summarize, type Report } from "../src/analytics-metrics";
import type { LibraryBook } from "../src/library";

function report(): Report {
  return {
    recording_enabled: true, metric_version: 1, motivation_since_ms: null, motivation_since_day: null, motivation_visible: false,
    forecast_goal_words: null, more_sessions: 0, source_definition: "", coverage_definition: "",
    sessions: [{ id: "session", started_ms: 1, ended_ms: 2, start_day: "2026-09-24", start_offset_min: 120, metric_version: 1,
      gap: false, segments: [{ id: "segment", category: { id: "drafting", name: "Drafting" }, started_ms: 1, ended_ms: 2, gap: false,
        minutes: [{ utc_minute: 10, local_day: "2026-09-24", offset_min: 120 }, { utc_minute: 10, local_day: "2026-09-24", offset_min: 120 },
          { utc_minute: 11, local_day: "2026-09-25", offset_min: 60 }],
        movements: [{ item_id: "scene", utc_ms: 600000, utc_minute: 10, local_day: "2026-09-24", offset_min: 120,
          source: "typing", added: 5, deleted: 2 },
          { item_id: "scene", utc_ms: 660000, utc_minute: 11, local_day: "2026-09-25", offset_min: 60,
            source: "pasted", added: 4, deleted: 0 }], adjustment: null }] }],
  };
}

describe("session metrics", () => {
  test("uses observed local days and distinct UTC edit minutes, never elapsed session time", () => {
    const summary = summarize([report()], { from: "", through: "" }, null);
    expect(summary.observedMinutes).toBe(2);
    expect(summary.days.map((day) => [day.day, day.minutes])).toEqual([["2026-09-24", 1], ["2026-09-25", 1]]);
    expect(summary.observed.typing).toEqual({ added: 5, deleted: 2 });
    expect(summary.adjusted.pasted).toEqual({ added: 4, deleted: 0 });
  });

  test("date and category filter observed events; correction remains separate", () => {
    const reading = report();
    reading.sessions[0].segments[0].adjustment = { category: { id: "revision", name: "Revision" }, minutes: 9,
      source_totals: { ...emptyTotals(), typing: { added: 12, deleted: 1 } }, excluded: false, reason: "fixed", changed_ms: 3 };
    const day = summarize([reading], { from: "2026-09-24", through: "2026-09-24" }, "revision");
    expect(day.observedMinutes).toBe(1);
    expect(day.observed.typing.added).toBe(5);
    expect(day.adjusted.typing.added).toBe(5);
    expect([day.undatedCorrections, day.omittedCorrections]).toEqual([0, 1]);
    const all = summarize([reading], { from: "", through: "" }, "revision");
    expect(all.adjusted.typing).toEqual({ added: 12, deleted: 1 });
    expect(all.adjustedMinutes).toBe(9);
    expect([all.corrections, all.undatedCorrections, all.omittedCorrections]).toEqual([1, 1, 0]);
    Object.assign(reading.sessions[0].segments[0].adjustment, { minutes: null, source_totals: null });
    expect(summarize([reading], { from: "2026-09-24", through: "2026-09-24" }, "revision").omittedCorrections).toBe(0);
    expect(summarize([reading], { from: "", through: "" }, "drafting").observedMinutes).toBe(0);
  });

  test("an activity begun after midnight is not a session of the day before", () => {
    const reading = report(); const session = reading.sessions[0]!;
    session.started_ms = Date.UTC(2026, 8, 24, 20); session.segments[0]!.started_ms = session.started_ms;
    session.segments.push({ id: "next", category: { id: "revision", name: "Revision" }, started_ms: Date.UTC(2026, 8, 24, 22, 30),
      ended_ms: null, gap: false, minutes: [], movements: [], adjustment: null });
    const sessions = (day: string, category: string): number => summarize([reading], { from: day, through: day }, category).sessions;
    expect([sessions("2026-09-24", "revision"), sessions("2026-09-25", "revision"), sessions("2026-09-24", "drafting")]).toEqual([0, 1, 1]);
  });

  test("the activity a session began with keeps its day when the clock went back", () => {
    const reading = report(); const session = reading.sessions[0]!; const first = session.segments[0]!;
    session.started_ms = Date.UTC(2026, 8, 24, 23); session.start_day = "2026-09-24"; session.start_offset_min = 0;
    Object.assign(first, { started_ms: session.started_ms, minutes: [], movements: [] });
    // The host lists by time, so the later activity comes first.
    session.segments.unshift({ ...first, id: "next", category: { id: "revision", name: "Revision" }, started_ms: Date.UTC(2026, 8, 23, 12) });
    const sessions = (day: string, category: string): number => summarize([reading], { from: day, through: day }, category).sessions;
    expect([sessions("2026-09-23", "revision"), sessions("2026-09-24", "revision"), sessions("2026-09-24", "drafting")]).toEqual([1, 0, 1]);
  });

  test("an activity that saved nothing after the clocks changed starts on its own day", () => {
    const zone = process.env.TZ;
    try {
      process.env.TZ = "Europe/Berlin";
      const reading = report(); const session = reading.sessions[0]!; const first = session.segments[0]!;
      Object.assign(session, { started_ms: Date.UTC(2026, 2, 29), start_day: "2026-03-29", start_offset_min: 60 });
      Object.assign(first, { started_ms: session.started_ms, minutes: [], movements: [] });
      session.segments.push({ ...first, id: "next", category: { id: "revision", name: "Revision" }, started_ms: Date.UTC(2026, 2, 29, 22, 30) });
      const sessions = (day: string): number => summarize([reading], { from: day, through: day }, "revision").sessions;
      expect([sessions("2026-03-29"), sessions("2026-03-30")]).toEqual([0, 1]);
      // Begun in another zone: that one's clock is all there is to go by.
      session.start_offset_min = 0;
      expect([sessions("2026-03-29"), sessions("2026-03-30")]).toEqual([1, 0]);
    } finally {
      if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
    }
  });

  test("an activity begun after the clocks changed starts on its own day", () => {
    const reading = report(); const session = reading.sessions[0]!; const first = session.segments[0]!;
    const began = Date.UTC(2026, 2, 29, 22, 30); const offset_min = 120;
    Object.assign(session, { started_ms: Date.UTC(2026, 2, 29), start_day: "2026-03-29", start_offset_min: 60 });
    Object.assign(first, { started_ms: session.started_ms, minutes: [], movements: [] });
    session.segments.push({ ...structuredClone(first), id: "next", category: { id: "revision", name: "Revision" }, started_ms: began,
      minutes: [{ utc_minute: began / 60_000, local_day: "2026-03-30", offset_min }] });
    expect(["2026-03-29", "2026-03-30"].map((day) => summarize([reading], { from: day, through: day }, "revision").sessions)).toEqual([0, 1]);
  });

  test("a correction to another day's writing is not counted as left out", () => {
    const reading = report(); const session = reading.sessions[0]!; const first = session.segments[0]!;
    const minute = first.minutes.pop()!; first.movements.pop();
    session.segments.push({ ...structuredClone(first), id: "next", minutes: [minute], movements: [],
      adjustment: { category: null, minutes: 5, source_totals: null, excluded: false, reason: null, changed_ms: 3 } });
    const omitted = (): number => summarize([reading], { from: "2026-09-24", through: "2026-09-24" }, null).omittedCorrections;
    expect(omitted()).toBe(0);
    session.segments[1]!.minutes = [];
    expect(omitted()).toBe(1);
  });

  test("a minute two sessions share outlives a correction to one of them", () => {
    const reading = report(); const other = structuredClone(reading.sessions[0]!);
    other.id = "other"; other.segments[0]!.id = "other-segment"; other.segments[0]!.minutes.pop(); reading.sessions.push(other);
    const correct = (at: number, minutes: number): number => {
      reading.sessions[at]!.segments[0]!.adjustment = { category: null, minutes, source_totals: null, excluded: false, reason: null, changed_ms: 3 };
      return summarize([reading], { from: "", through: "" }, null).adjustedMinutes;
    };
    expect([correct(0, 0), correct(0, 5), correct(1, 2)]).toEqual([1, 6, 7]);
  });

  test("a session two books carry counts once, as the book that has more of it knows it", () => {
    const original = report(); const restored = structuredClone(original);
    restored.sessions[0]!.segments[0]!.movements.pop();
    const alone = summarize([original], { from: "", through: "" }, null);
    expect(summarize([restored, original], { from: "", through: "" }, null)).toEqual(alone);
    const early = structuredClone(original); early.sessions[0]!.ended_ms = null;
    for (const pair of [[early, original], [original, early]]) expect(summarize(pair, { from: "", through: "" }, null)).toEqual(alone);
    const corrected = structuredClone(original);
    corrected.sessions[0]!.segments[0]!.adjustment = { category: null, minutes: null, source_totals: null, excluded: true, reason: null, changed_ms: 3 };
    for (const both of [[original, corrected], [corrected, original]]) expect(summarize(both, { from: "", through: "" }, null).adjustedMinutes).toBe(0);
    restored.sessions[0]!.id = "another";
    expect(summarize([restored, original], { from: "", through: "" }, null).sessions).toBe(2);
  });

  test("exclusion removes adjusted activity without deleting observations", () => {
    const reading = report();
    reading.sessions[0].segments[0].adjustment = { category: null, minutes: null, source_totals: null, excluded: true, reason: null, changed_ms: 3 };
    const summary = summarize([reading], { from: "", through: "" }, null);
    expect(summary.observedMinutes).toBe(2);
    expect(summary.adjustedMinutes).toBe(0);
    expect(summary.observed.typing.added).toBe(5);
    expect(summary.adjusted.typing.added).toBe(0);
  });

  test("session and gap counts honor filters and do not call the live session abandoned", () => {
    const reading = report();
    reading.sessions[0].ended_ms = null;
    const all = summarize([reading], { from: "", through: "" }, null, "session");
    expect(all.sessions).toBe(1);
    expect(all.gaps).toBe(0);
    expect(summarize([reading], { from: "", through: "" }, null).gaps).toBe(1);
    expect(summarize([reading], { from: "2026-09-26", through: "2026-09-26" }, null).sessions).toBe(0);
    expect(summarize([reading], { from: "", through: "" }, "review").sessions).toBe(0);
  });

  test("recent positive typing pace forecasts only when there is evidence", () => {
    const days = [{ day: "2026-09-24", minutes: 1, typingNet: 14 }, { day: "2026-09-25", minutes: 1, typingNet: -4 }];
    expect(forecast(days, 28, "2026-09-25")).toBe(40);
    expect(forecast([], 28, "2026-09-25")).toBeNull();
    // As many words left as the last fourteen days brought.
    expect(forecast([{ day: "2026-09-25", minutes: 1, typingNet: 17 }], 17, "2026-09-25")).toBe(14);
    expect(forecast([{ day: "2026-09-25", minutes: 1, typingNet: -4 }], 28, "2026-09-25")).toBeNull();
    expect(streak(days)).toEqual({ current: 2, longest: 2 });
  });
});

test("library scope requires an explicit representative for duplicate identities", () => {
  const book = (path: string): LibraryBook => ({ path, name: path, book_id: "same", identity_id: "pen", identity_name: "Pen",
    series: { id: "series", name: "Series" }, universe: null, membership_error: null, modified_at: 0, opened_at: null,
    cover: { state: "none", data_uri: null }, error: null, missing: false });
  const books = [book("first"), book("second")];
  const scope = { identity: "pen", series: "series", universe: null };
  const without = selectLibraryBooks(books, scope, new Map(), 1);
  expect(without.books).toHaveLength(0);
  expect(without.unresolvedCopies).toHaveLength(1);
  const selected = selectLibraryBooks(books, scope, new Map([["same", "second"]]), 1);
  expect(selected.books.map((entry) => entry.path)).toEqual(["second"]);
  expect(selected.unknown).toBe(1);
});

test("a day recorded while the clock was ahead does not end the current run", () => {
  const day = (name: string) => ({ day: name, minutes: 1, typingNet: 0 });
  const days = [day("2026-09-24"), day("2026-09-25"), day("2027-03-01")];
  expect(streak(days, "2026-09-25")).toEqual({ current: 2, longest: 2 });
  expect(streak(days, "2026-09-28")).toEqual({ current: 0, longest: 2 });
  expect(streak([day("2027-03-01")], "2026-09-25")).toEqual({ current: 0, longest: 1 });
});
