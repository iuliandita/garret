import type { LibraryBook } from "./library";
import type { LibraryScope } from "./library-summary";
import { selectSummary } from "./library-summary";

export const SOURCES = ["typing", "pasted", "imported", "restored", "unattributed"] as const;
export type Source = typeof SOURCES[number];
export interface Counts { added: number; deleted: number }
export type Totals = Record<Source, Counts>;
export interface Category { id: string; name: string }
export interface Minute { utc_minute: number; local_day: string; offset_min: number }
export interface Movement extends Minute { item_id: string; utc_ms: number; source: Source; added: number; deleted: number }
export interface Adjustment { category: Category | null; minutes: number | null; source_totals: Totals | null; excluded: boolean; reason: string | null; changed_ms: number }
export type AdjustmentInput = Omit<Adjustment, "changed_ms">;
export interface Segment { id: string; category: Category; started_ms: number; ended_ms: number | null; gap: boolean; minutes: Minute[]; movements: Movement[]; adjustment: Adjustment | null }
export interface Session { id: string; started_ms: number; ended_ms: number | null; start_day: string; start_offset_min: number; metric_version: number; gap: boolean; segments: Segment[] }
export interface Report { recording_enabled: boolean; metric_version: number; motivation_since_ms: number | null; motivation_since_day: string | null; motivation_visible: boolean; forecast_goal_words: number | null; sessions: Session[]; more_sessions: number; source_definition: string; coverage_definition: string }
export interface CustomCategory { category: Category; retired: boolean }
export interface Structure { parts: number; chapters: number; scenes: number; revision_states: Record<string, number>; revision_passes: number; tasks_open: number; tasks_done: number; comments_open: number; comments_resolved: number }
export interface AnalyticsView { generation: number; session_id: string | null; report: Report; custom_categories: CustomCategory[]; selected_category: Category | null; structure: Structure; tracking_on: boolean }

export interface DateRange { from: string; through: string }
export interface Daily { day: string; minutes: number; typingNet: number }
export interface Summary {
  observed: Totals;
  adjusted: Totals;
  observedMinutes: number;
  adjustedMinutes: number;
  days: Daily[];
  sessions: number;
  gaps: number;
  corrections: number;
  undatedCorrections: number;
  /** Corrected figures left out because they cannot be split by date. */
  omittedCorrections: number;
  coverageStart: string | null;
}

export function emptyTotals(): Totals {
  return Object.fromEntries(SOURCES.map((source) => [source, { added: 0, deleted: 0 }])) as unknown as Totals;
}

function add(target: Totals, source: Source, added: number, deleted: number): void {
  target[source].added += added;
  target[source].deleted += deleted;
}

type Rank = [events: number, corrected: number, complete: number, tie: string];

function precedes(a: Rank, b: Rank): boolean {
  const at = a.findIndex((value, i) => value !== b[i]);
  return at >= 0 && a[at]! > b[at]!;
}

/** A restored book is a book of its own that carries the sessions it was made
 * with. Each session counts once, as the report that holds the most of it has it,
 * then as it was corrected last, and then as it ended. */
function distinctSessions(reports: readonly Report[]): Session[] {
  const held = new Map<string, { session: Session; rank: Rank }>();
  for (const report of reports) for (const session of report.sessions) {
    const rank: Rank = [
      session.segments.reduce((total, segment) => total + segment.minutes.length + segment.movements.length, 0),
      Math.max(0, ...session.segments.map((segment) => segment.adjustment?.changed_ms ?? 0)),
      Number(session.ended_ms !== null) + Number(!session.gap) + Number(!session.segments.some((segment) => segment.gap)),
      // Whatever is left to differ, the order the books come in must not decide.
      reports.length > 1 ? JSON.stringify([session.ended_ms, session.segments.map((segment) => [segment.ended_ms, segment.category, segment.adjustment])]) : "",
    ];
    const other = held.get(session.id);
    if (other === undefined || precedes(rank, other.rank)) held.set(session.id, { session, rank });
  }
  return [...held.values()].map((entry) => entry.session);
}

/** The clock for a moment that saved nothing. This computer's own zone knows when
 * the clocks changed, and counts where it agrees with how the session began. */
function laterOffset(session: Session, at: number): number {
  const here = (ms: number): number => -new Date(ms).getTimezoneOffset();
  return here(session.started_ms) === session.start_offset_min ? here(at) : session.start_offset_min;
}

/** The local day a segment began on, by the clock its first save was made under:
 * the writer may have travelled, or the clocks changed, since the session began. */
function segmentDay(session: Session, segment: Segment): string {
  // The first one begins with its session, whose day is on record. It need not
  // come first in the list: the clock can be set back in between.
  if (segment.started_ms === session.started_ms) return session.start_day;
  const offset = (segment.minutes[0] ?? segment.movements[0])?.offset_min ?? laterOffset(session, segment.started_ms);
  const at = new Date(segment.started_ms + offset * 60_000);
  return Number.isNaN(at.getTime()) ? "" : at.toISOString().slice(0, 10);
}

export function summarize(reports: readonly Report[], range: DateRange, categoryId: string | null, liveSessionId: string | null = null): Summary {
  const observed = emptyTotals();
  const adjusted = emptyTotals();
  const observedMinutes = new Set<string>();
  const adjustedMinutes = new Set<string>();
  const days = new Map<string, { minutes: Set<string>; typingNet: number }>();
  let manualMinutes = 0;
  let sessions = 0;
  let gaps = 0;
  let corrections = 0;
  let undatedCorrections = 0;
  let omittedCorrections = 0;
  let coverageStart: string | null = null;
  const inRange = (day: string): boolean => (range.from === "" || day >= range.from) && (range.through === "" || day <= range.through);
  for (const session of distinctSessions(reports)) {
    const eligible = session.segments.some((segment) => {
      const category = segment.adjustment?.category ?? segment.category;
      return (categoryId === null || category.id === categoryId)
        && (inRange(segmentDay(session, segment)) || segment.minutes.some((minute) => inRange(minute.local_day))
          || segment.movements.some((movement) => inRange(movement.local_day)));
    });
    if (!eligible) continue;
    sessions++;
    if (session.gap || (session.ended_ms === null && session.id !== liveSessionId) || session.segments.some((segment) => segment.gap)) gaps++;
    if (coverageStart === null || session.start_day < coverageStart) coverageStart = session.start_day;
    for (const segment of session.segments) {
      const correction = segment.adjustment;
      const category = correction?.category ?? segment.category;
      if (categoryId !== null && category.id !== categoryId) continue;
      const included = !correction?.excluded;
      const figures = included && correction !== null && (correction.source_totals !== null || correction.minutes !== null);
      const minutes = segment.minutes.filter((minute) => inRange(minute.local_day));
      const movements = segment.movements.filter((movement) => inRange(movement.local_day));
      if (minutes.length === 0 && movements.length === 0 && (range.from !== "" || range.through !== "")) {
        // One whose every observation is on another day belongs to that day.
        if (figures && segment.minutes.length + segment.movements.length === 0) omittedCorrections++;
        continue;
      }
      // One correction replaces this whole segment's minutes. They leave the
      // count one segment at a time: another session can share a minute.
      const allInRange = segment.minutes.every((minute) => inRange(minute.local_day))
        && segment.movements.every((movement) => inRange(movement.local_day));
      const replaced = allInRange && correction !== null && correction.minutes !== null;
      for (const minute of minutes) {
        const key = `${minute.utc_minute}`;
        observedMinutes.add(key);
        if (included) {
          if (!replaced) adjustedMinutes.add(key);
          const day = days.get(minute.local_day) ?? { minutes: new Set<string>(), typingNet: 0 };
          day.minutes.add(key);
          days.set(minute.local_day, day);
        }
      }
      for (const movement of movements) {
        add(observed, movement.source, movement.added, movement.deleted);
        if (included) {
          add(adjusted, movement.source, movement.added, movement.deleted);
          if (movement.source === "typing") {
            const day = days.get(movement.local_day) ?? { minutes: new Set<string>(), typingNet: 0 };
            day.typingNet += movement.added - movement.deleted;
            days.set(movement.local_day, day);
          }
        }
      }
      if (correction !== null) {
        corrections++;
        // A segment correction has no individual event dates. Apply it to a
        // filtered total only when that segment is wholly in the date range.
        if (!allInRange) { if (figures) omittedCorrections++; continue; }
        if (included && correction.source_totals !== null) {
          for (const movement of segment.movements) {
            adjusted[movement.source].added -= movement.added;
            adjusted[movement.source].deleted -= movement.deleted;
          }
          for (const source of SOURCES) add(adjusted, source, correction.source_totals[source].added, correction.source_totals[source].deleted);
        }
        if (included && correction.minutes !== null) {
          manualMinutes += correction.minutes;
        }
        if (figures) undatedCorrections++;
      }
    }
  }
  return {
    observed, adjusted, observedMinutes: observedMinutes.size, adjustedMinutes: adjustedMinutes.size + manualMinutes,
    days: [...days].map(([day, value]) => ({ day, minutes: value.minutes.size, typingNet: value.typingNet })).sort((a, b) => a.day.localeCompare(b.day)),
    sessions, gaps, corrections, undatedCorrections, omittedCorrections, coverageStart,
  };
}

export interface LibrarySelection {
  books: LibraryBook[];
  unresolvedCopies: LibraryBook[][];
  unknown: number;
  outsideScope: number;
}

export function selectLibraryBooks(books: readonly LibraryBook[], scope: LibraryScope, representatives: ReadonlyMap<string, string>, more: number): LibrarySelection {
  const result = selectSummary(books, scope, representatives);
  return { books: result.candidates, unresolvedCopies: result.duplicateUnresolved,
    unknown: result.missingUnknown + result.failedUnknown + result.membershipUnknown + more,
    outsideScope: result.outsideScope };
}

export function streak(days: readonly Daily[], today?: string): { current: number; longest: number } {
  const active = days.filter((day) => day.minutes > 0).map((day) => day.day).sort();
  let longest = 0;
  let run = 0;
  let previous: string | null = null;
  // Days recorded while the clock was ahead count for the longest run, and do
  // not end the current one.
  let latest: string | undefined;
  let current = 0;
  for (const day of active) {
    const previousDay = previous === null ? null : new Date(`${previous}T00:00:00Z`).getTime();
    run = previousDay !== null && new Date(`${day}T00:00:00Z`).getTime() - previousDay === 86_400_000 ? run + 1 : 1;
    longest = Math.max(longest, run);
    previous = day;
    if (today === undefined || day <= today) {
      latest = day;
      current = run;
    }
  }
  const todayMs = today === undefined ? null : new Date(`${today}T00:00:00Z`).getTime();
  const latestMs = latest === undefined ? null : new Date(`${latest}T00:00:00Z`).getTime();
  return { current: latestMs === null || (todayMs !== null && todayMs - latestMs > 86_400_000) ? 0 : current, longest };
}

export function forecast(days: readonly Daily[], goalRemaining: number, today: string): number | null {
  if (goalRemaining <= 0) return 0;
  const end = new Date(`${today}T00:00:00Z`).getTime();
  const start = end - 13 * 86_400_000;
  const recent = days.filter((day) => { const time = new Date(`${day.day}T00:00:00Z`).getTime(); return time >= start && time <= end; });
  const net = recent.reduce((total, day) => total + day.typingNet, 0);
  // Multiplied first: a pace rounded on the way can add a day.
  return net > 0 ? Math.ceil(goalRemaining * 14 / net) : null;
}
