import { compareText, t } from "./i18n";
import type { LibraryBook } from "./library";

export interface LibraryGroup { id: string; name: string }
export interface LibraryMembership { version: number; series: LibraryGroup | null; universe: LibraryGroup | null }
export type GroupEdit = { kind: "none" } | { kind: "existing"; id: string; name: string } | { kind: "new"; name: string };
export interface MembershipEdit { series: GroupEdit; universe: GroupEdit }
export interface MembershipView { generation: number; membership: LibraryMembership }
export interface SourceCount { added: number; deleted: number }
export interface SourceTotals {
  typing: SourceCount;
  pasted: SourceCount;
  imported: SourceCount;
  restored: SourceCount;
  unattributed: SourceCount;
}
export interface BookStats {
  identity_id: string | null;
  book_id: string | null;
  membership: LibraryMembership;
  words: number;
  unreadable_documents: number;
  documents: number;
  activity: SourceTotals | null;
  activity_interrupted: boolean;
  activity_warning: string | null;
  read_at_ms: number;
  took_ms: number;
}

export interface LibraryScope { identity: string | null; series: string | null; universe: string | null }

export function inScope(book: LibraryBook, scope: LibraryScope): boolean {
  return (scope.identity === null || book.identity_id === scope.identity)
    && (scope.series === null || book.series?.id === scope.series)
    && (scope.universe === null || book.universe?.id === scope.universe);
}

export function duplicateCopies(books: readonly LibraryBook[]): Map<string, LibraryBook[]> {
  const byId = new Map<string, LibraryBook[]>();
  for (const book of books) {
    if (book.error !== null || book.missing || book.book_id === null || book.sample) continue;
    const copies = byId.get(book.book_id) ?? [];
    copies.push(book);
    byId.set(book.book_id, copies);
  }
  for (const [id, copies] of byId) if (copies.length < 2) byId.delete(id);
  return byId;
}

/** Every label snapshot stays visible. An ID conflict is not silently renamed. */
export function groupsOf(books: readonly LibraryBook[], kind: "series" | "universe"):
  { id: string; labels: string[]; sameNameId: boolean }[] {
  const byId = new Map<string, Set<string>>();
  for (const book of books) {
    if (book.error !== null || book.missing || book.membership_error !== null) continue;
    const group = book[kind];
    if (group === null) continue;
    const labels = byId.get(group.id) ?? new Set<string>();
    labels.add(group.name);
    byId.set(group.id, labels);
  }
  const nameCount = new Map<string, number>();
  for (const labels of byId.values()) for (const label of labels) nameCount.set(label, (nameCount.get(label) ?? 0) + 1);
  return [...byId].map(([id, labels]) => ({
    id, labels: [...labels].sort(compareText), sameNameId: [...labels].some((label) => (nameCount.get(label) ?? 0) > 1),
  })).sort((a, b) => compareText(a.labels[0]!, b.labels[0]!));
}

/** A group by name, and by the end of its id when the name is not enough. The
 *  start of an id is its creation time, which groups made together share. */
export function groupLabel(group: { id: string; labels: string[]; sameNameId: boolean }): string {
  const labels = group.labels.join(t("library.group-conflict-separator"));
  return group.sameNameId || group.labels.length > 1
    ? t("library.group-disambiguated", { name: labels, id: group.id.slice(-8) })
    : labels;
}

export interface SummarySelection {
  candidates: LibraryBook[];
  duplicateUnresolved: LibraryBook[][];
  missingUnknown: number;
  failedUnknown: number;
  membershipUnknown: number;
  outsideScope: number;
}

/** The copy chosen to stand for a book, or null while there is none: also when
 *  the chosen one has left the library and the others are a question again. */
export function chosenCopy(copies: readonly LibraryBook[], representatives: ReadonlyMap<string, string>): string | null {
  const path = representatives.get(copies[0]?.book_id ?? "");
  return copies.some((copy) => copy.path === path) ? path! : null;
}

export function selectSummary(books: readonly LibraryBook[], scope: LibraryScope, representatives: ReadonlyMap<string, string>): SummarySelection {
  const duplicates = duplicateCopies(books);
  const candidates: LibraryBook[] = [];
  const duplicateUnresolved: LibraryBook[][] = [];
  let missingUnknown = 0;
  let failedUnknown = 0;
  let membershipUnknown = 0;
  let outsideScope = 0;
  for (const book of books) {
    if (book.sample) continue;
    if (book.missing) { missingUnknown++; continue; }
    if (book.error !== null) { failedUnknown++; continue; }
    if (book.book_id !== null && duplicates.has(book.book_id)) {
      const copies = duplicates.get(book.book_id)!;
      const chosen = chosenCopy(copies, representatives);
      if (chosen === null) {
        if (copies[0] === book) duplicateUnresolved.push(copies);
        continue;
      }
      if (book.path !== chosen) continue;
    }
    if (book.membership_error !== null) { membershipUnknown++; continue; }
    if (inScope(book, scope)) candidates.push(book);
    else outsideScope++;
  }
  return { candidates, duplicateUnresolved, missingUnknown, failedUnknown, membershipUnknown, outsideScope };
}
