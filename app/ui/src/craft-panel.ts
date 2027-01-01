import { createRelationshipView, distinctions, relationshipKey, type RelationshipPoint } from "./relationship-view";
import { createHelpTip } from "./help-tip";
import { formatNumber, plural, t } from "./i18n";
import { liveItemsIn, manuscriptItemsIn } from "./outline";
import { createPanelShell } from "./panel-shell";
import { proseItem } from "./saved-prose";
import type { ProjectItem } from "./store/source";
import { craftReportCsv, createCraftReport, knowledgeConsistency, type CraftReport, type ReportFinding, type ReportOptions, type WatchTerm } from "./craft-report";

interface Endpoint { kind: string; id: string }
interface Resource { id: string; title: string; original_name: string; media_type: string; bytes: number; sha256: string;
  source_note: string; citation: string; removed_at: number | null; available: boolean }
interface Link { id: string; source: Endpoint; target: Endpoint; source_caption: string; target_caption: string;
  source_available: boolean; target_available: boolean; label: string; note: string; citation: string;
  anchor: { item_id: string; doc_rev: number; from: number; to: number; quote: string } | null; anchor_stale: boolean }
interface Cast { id: string; name: string; aliases: string[] }

export interface PassageDraft {
  saved(): NonNullable<Link["anchor"]> | null;
  release(): void;
}

/** What an imported copy stores when the writer names no file type: the
 *  host requires one, and "some bytes" is the honest default. */
const UNKNOWN_FILE_TYPE = "application/octet-stream";

/** A source note and its citation as one line: "Collected before the storm
 *  (Notebook, page 4)", or whichever of the two was filled in. */
function sourceLine(note: string, citation: string): string {
  const [n, c] = [note.trim(), citation.trim()];
  if (n !== "" && c !== "") return t("craft.source-line", { note: n, citation: c });
  return n || c;
}

/** A file's size in the units a writer reads on their own computer. */
function fileSize(bytes: number): string {
  if (bytes < 1000) return plural("craft.size.bytes", bytes, { count: formatNumber(bytes) });
  const kb = bytes / 1000;
  if (kb < 1000) return t("craft.size.kb", { size: formatNumber(Math.round(kb)) });
  return t("craft.size.mb", { size: formatNumber(Math.round(kb / 100) / 10) });
}

export interface CraftPanel {
  open(tab?: "knowledge" | "reports" | "relationships"): Promise<void>;
  sourceChanged(id: string): void;
  invalidateAll(): void;
  /** The outline changed: what an open panel lists may be gone or renamed. */
  itemsChanged(): void;
  /** A source or link typed here and not added yet. */
  hasUnsaved(): boolean;
  close(): void;
  destroy(): void;
}

export function createCraftPanel(deps: {
  container: HTMLElement;
  invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown>;
  generation: number;
  items(): readonly ProjectItem[];
  selectedId(): string | null;
  /** The document the writer has open, which the outline's selection need not
   *  be. "Current" in a report means this one. */
  openItemId(): string | null;
  drain(): Promise<void>;
  failed(): boolean;
  /** The selected passage, followed through later edits. `saved` answers where
   *  it is in the document as the book now holds it, and null once it is gone
   *  or the document on screen is ahead of the book. */
  anchor(): PassageDraft | null;
  openPassage(link: Link): Promise<boolean>;
  openFinding(finding: ReportFinding): Promise<boolean>;
  onNotice(message: string): void;
  onDismiss(): void;
}): CraftPanel {
  const doc = deps.container.ownerDocument;
  const panel = doc.createElement("section");
  panel.id = "craft-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "false");
  panel.setAttribute("aria-label", t("craft.heading"));
  panel.tabIndex = -1;
  panel.hidden = true;
  const status = doc.createElement("p"); status.id = "craft-status"; status.setAttribute("role", "status");
  const knowledge = doc.createElement("div"); knowledge.id = "craft-knowledge";
  const reports = doc.createElement("div"); reports.id = "craft-reports";
  const relationships = doc.createElement("div"); relationships.id = "craft-relationships";
  const relationshipView = createRelationshipView(relationships);
  const button = (key: string, run: () => void): HTMLButtonElement => {
    const control = doc.createElement("button"); control.type = "button"; control.textContent = t(key);
    control.addEventListener("click", run); return control;
  };
  const field = (key: string, tag: "input" | "textarea" = "input"): HTMLInputElement | HTMLTextAreaElement => {
    const label = doc.createElement("label"); label.textContent = t(key);
    const control = doc.createElement(tag); label.append(control); return control;
  };
  const select = (key: string, choices: readonly [string, string][]): HTMLSelectElement => {
    const label = doc.createElement("label"); label.textContent = t(key);
    const control = doc.createElement("select");
    for (const [value, labelKey] of choices) {
      const option = doc.createElement("option"); option.value = value; option.textContent = t(labelKey); control.append(option);
    }
    label.append(control); return control;
  };
  // A SEGMENTED CONTROL, not buttons dressed as tabs, and Close is the
  // shell's, never one of the views.
  const views = doc.createElement("div"); views.id = "craft-views"; views.className = "segmented";
  views.setAttribute("role", "group"); views.setAttribute("aria-label", t("craft.views"));
  const knowledgeTab = button("craft.knowledge", () => show("knowledge"));
  const reportsTab = button("craft.reports", () => show("reports"));
  const relationshipsTab = button("relationships.title", () => { show("relationships"); void refresh(); });
  views.append(knowledgeTab, reportsTab, relationshipsTab);
  panel.append(views, status, knowledge, reports, relationships);
  deps.container.append(panel);

  const search = field("craft.search"); search.id = "craft-search";
  // The limits are the heading's help, not a paragraph of MiB in front
  // of the list.
  const resourcesHead = doc.createElement("h3"); resourcesHead.textContent = t("craft.resources");
  resourcesHead.append(createHelpTip({ label: t("craft.resources"), definition: t("craft.resource-limits"), id: "craft-help-resources" }).anchor);
  const resourcesList = doc.createElement("div"); resourcesList.id = "craft-resources";
  const resourceTitle = field("craft.resource-title");
  const resourceType = field("craft.resource-type");
  const resourceNote = field("craft.source-note", "textarea");
  const resourceCitation = field("craft.citation", "textarea");
  const importFile = button("craft.import", () => { void importResource(); }); importFile.id = "craft-import-file";
  const linksHead = doc.createElement("h3"); linksHead.textContent = t("craft.links");
  const source = select("craft.link-from", []); const target = select("craft.link-to", []);
  const label = field("craft.link-label"); label.id = "craft-link-label";
  const note = field("craft.link-note", "textarea");
  const citation = field("craft.citation", "textarea");
  const anchorLabel = doc.createElement("label");
  const anchor = doc.createElement("input"); anchor.type = "checkbox";
  anchorLabel.append(anchor, doc.createTextNode(t("craft.anchor")));
  const addLink = button("craft.add-link", () => { void createLink(); }); addLink.id = "craft-add-link";
  const linksList = doc.createElement("div"); linksList.id = "craft-links";
  knowledge.append(search.parentElement!, resourcesHead, resourcesList, resourceTitle.parentElement!, resourceType.parentElement!,
    resourceNote.parentElement!, resourceCitation.parentElement!, importFile, linksHead,
    source.parentElement!, target.parentElement!, label.parentElement!, note.parentElement!, citation.parentElement!,
    anchorLabel, addLink, linksList);

  const scope = select("craft.scope", [["document", "craft.scope.document"], ["chapter", "craft.scope.chapter"], ["book", "craft.scope.book"]]);
  const language = select("craft.language", [["und", "craft.language.unknown"], ["en", "craft.language.english"], ["de", "craft.language.german"]]);
  const quotes = select("craft.quotes", [["curly_double", "craft.quotes.curly"], ["ascii_double", "craft.quotes.ascii"]]);
  const limitField = (key: string, value: number, max: number): HTMLInputElement => {
    const control = field(key) as HTMLInputElement;
    control.type = "number"; control.min = "1"; control.max = String(max); control.value = String(value);
    return control;
  };
  const documentLimit = limitField("craft.limit.documents", 20, 200);
  const wordLimit = limitField("craft.limit.words", 200_000, 200_000);
  const findingLimit = limitField("craft.limit.findings", 500, 500);
  const watchText = field("craft.watch-term"); watchText.id = "craft-watch-text";
  const watchMode = select("craft.watch-mode", [["literal", "craft.watch.literal"], ["folded", "craft.watch.folded"]]);
  const watchList = doc.createElement("div"); watchList.id = "craft-watchlist";
  // What the export does to a cell, beside the two exports rather than in a
  // paragraph under every report.
  const exports = doc.createElement("div"); exports.className = "craft-exports";
  const addWatch = button("craft.watch-add", () => { void addWatchTerm(); });
  addWatch.disabled = true;
  const run = button("craft.run", () => { void runReport(); }); run.id = "craft-run-report";
  // The reports view's one primary: the reason the view exists.
  run.dataset.weight = "primary";
  const cancel = button("craft.cancel", () => { ++runGeneration; run.disabled = false; status.textContent = t("craft.canceled"); });
  const json = button("craft.export-json", () => { void exportReport("json"); });
  const csv = button("craft.export-csv", () => { void exportReport("csv"); });
  exports.append(json, csv, createHelpTip({ label: t("craft.export-csv"), definition: t("craft.def.csv_text"), id: "craft-help-csv" }).anchor);
  const reportBody = doc.createElement("div"); reportBody.id = "craft-report-body";
  reports.append(scope.parentElement!, language.parentElement!, quotes.parentElement!, documentLimit.parentElement!,
    wordLimit.parentElement!, findingLimit.parentElement!, watchText.parentElement!,
    watchMode.parentElement!, addWatch, watchList, run, cancel, exports, reportBody);

  let destroyed = false;
  let generation = 0;
  let lifecycle = 0;
  let runGeneration = 0;
  let watchPending = false;
  let watchLoaded = false;
  let watchRead = 0;
  let watchReading: Promise<void> = Promise.resolve();
  let resources: Resource[] = [];
  let links: Link[] = [];
  let casts: Cast[] = [];
  let watchlist: WatchTerm[] = [];
  let report: CraftReport | null = null;
  const changed = new Set<string>();
  /** Every scene a report has read, also the one that no longer fitted. */
  const read = new Set<string>();
  /** Something a report was made from changed, which need not be a text. */
  let outdated = false;
  // The fields keep their text after an add, for the next one like it. Only
  // what was typed since is unsaved.
  const resourceFields = [resourceTitle, resourceType, resourceNote, resourceCitation];
  const linkFields = [label, note, citation];
  const typed = (fields: readonly (HTMLInputElement | HTMLTextAreaElement)[]): string => {
    const values = fields.map((control) => control.value.trim());
    return values.some((value) => value !== "") ? JSON.stringify(values) : "";
  };
  let addedResource = "";
  let addedLink = "";

  function show(tab: "knowledge" | "reports" | "relationships"): void {
    knowledge.hidden = tab !== "knowledge"; reports.hidden = tab !== "reports"; relationships.hidden = tab !== "relationships";
    relationshipsTab.setAttribute("aria-pressed", String(tab === "relationships"));
    knowledgeTab.setAttribute("aria-pressed", String(tab === "knowledge"));
    reportsTab.setAttribute("aria-pressed", String(tab === "reports"));
  }
  const active = (ticket: number): boolean => !destroyed && !panel.hidden && ticket === lifecycle;
  const error = (value: unknown): void => { status.textContent = t("craft.error", { error: value instanceof Error ? value.message : String(value) }); deps.onNotice(status.textContent); };
  const currentError = (value: unknown, ticket: number): void => { if (active(ticket)) error(value); };
  async function mutateAndRefresh(cmd: string, args: Record<string, unknown>, invalidates = true): Promise<void> {
    const ticket = lifecycle;
    try {
      await deps.invoke(cmd, { ...args, generation: deps.generation });
      if (invalidates) await changedInBook();
      else if (active(ticket)) await refresh();
    } catch (reason) { currentError(reason, ticket); }
  }
  /** What a report and the lists are made from changed. Also while the panel is
   *  closed, or was opened again before the change was through. */
  async function changedInBook(): Promise<void> {
    if (destroyed) return;
    api.invalidateAll();
    if (!panel.hidden) await refresh();
  }
  function endpoint(value: string): Endpoint { const [kind, id] = value.split(":", 2); return { kind: kind ?? "", id: id ?? "" }; }
  function paintLinkDetail(row: Element, link: Link): void {
    row.querySelector(".craft-row-detail")?.remove();
    const extra = [sourceLine(link.note, link.citation),
      !link.source_available || !link.target_available ? t("craft.unavailable") : "",
      link.anchor_stale ? t("craft.anchor-stale") : ""].filter((part) => part.trim() !== "").join(" ");
    if (extra === "") return;
    const line = doc.createElement("span"); line.className = "craft-row-detail"; line.textContent = extra;
    row.insertBefore(line, row.firstElementChild);
  }
  function renderKnowledge(): void {
    const query = search.value.toLocaleLowerCase();
    resourcesList.replaceChildren(); linksList.replaceChildren();
    for (const resource of resources) {
      const text = [resource.title, resource.original_name, resource.media_type, resource.source_note, resource.citation].join(" ");
      if (query && !text.toLocaleLowerCase().includes(query)) continue;
      const row = doc.createElement("p");
      row.textContent = t("craft.resource-row", { title: resource.title, name: resource.original_name,
        size: fileSize(resource.bytes), state: t(resource.removed_at === null
          ? (resource.available ? "craft.included" : "craft.missing")
          : (resource.available ? "craft.removed" : "craft.removed-missing")) });
      const source = sourceLine(resource.source_note, resource.citation);
      if (source !== "") {
        const line = doc.createElement("span"); line.className = "craft-row-detail"; line.textContent = source;
        row.append(line);
      }
      if (resource.removed_at === null) {
        row.append(button("craft.save-copy", () => { void mutateAndRefresh("research_save_copy", { id: resource.id }, false); }),
          button("craft.remove", () => { void mutateAndRefresh("research_remove", { id: resource.id }); }));
      } else {
        row.append(button("craft.restore", () => { void mutateAndRefresh("research_restore", { id: resource.id }); }));
      }
      resourcesList.append(row);
    }
    const points = linkPoints();
    const names = new Map(points.map((point) => [relationshipKey(point), point.caption]));
    for (const link of links) {
      const from = names.get(relationshipKey(link.source)) ?? link.source_caption;
      const to = names.get(relationshipKey(link.target)) ?? link.target_caption;
      const text = [from, to, link.label, link.note, link.citation].join(" ");
      if (query && !text.toLocaleLowerCase().includes(query)) continue;
      const row = doc.createElement("p");
      row.textContent = t(link.label.trim() === "" ? "craft.link-row.plain" : "craft.link-row", {
        source: from, target: to, label: link.label });
      row.dataset.linkId = String(link.id);
      if (link.anchor !== null) {
        const quote = doc.createElement("span"); quote.className = "craft-saved-quote";
        quote.textContent = link.anchor.quote;
        row.append(quote, button("craft.open-passage", () => {
          const ticket = lifecycle;
          // As it is now: an edit since this row was made leaves the quote behind.
          void deps.openPassage(links.find((now) => now.id === link.id) ?? link).then((opened) => {
            if (active(ticket) && !opened) status.textContent = t("craft.anchor-stale");
          }).catch((reason) => currentError(reason, ticket));
        }));
      }
      row.append(button("craft.remove", () => { void mutateAndRefresh("knowledge_link_remove", { id: link.id }); }));
      paintLinkDetail(row, link);
      linksList.append(row);
    }
    const previousSource = source.value;
    const previousTarget = target.value;
    source.replaceChildren(); target.replaceChildren();
    for (const point of points) {
      for (const control of [source, target]) {
        const option = doc.createElement("option"); option.value = `${point.kind}:${point.id}`; option.textContent = point.caption; control.append(option);
      }
    }
    source.value = previousSource || ["item", deps.selectedId() ?? ""].join(":");
    target.value = previousTarget;
  }
  /** What a link can join, each under a name that says which one it is: every
   *  chapter may have its own "Scene 1". */
  function linkPoints(): RelationshipPoint[] {
    const items = liveItemsIn(deps.items());
    const titles = new Map(items.map((item) => [item.id, item.title]));
    const points: RelationshipPoint[] = [
      ...items.map((item) => ({ kind: "item", id: item.id, caption: item.title, available: true })),
      ...casts.map((cast) => ({ kind: "cast", id: cast.id, caption: cast.name, available: true })),
      ...resources.filter((resource) => resource.removed_at === null)
        .map((resource) => ({ kind: "resource", id: resource.id, caption: resource.title, available: true })),
    ];
    const shared = (list: readonly RelationshipPoint[]): Set<string> => {
      const seen = new Set<string>(), twice = new Set<string>();
      for (const { caption } of list) (seen.has(caption) ? twice : seen).add(caption);
      return twice;
    };
    const parents = new Map(items.map((item) => [item.id, item.parent_id]));
    const alike = shared(points);
    const placed = points.map((point) => {
      const parent = point.kind === "item" ? titles.get(parents.get(point.id) ?? "") : undefined;
      return alike.has(point.caption) && parent !== undefined
        ? { ...point, caption: t("craft.endpoint.in", { title: point.caption, parent }) } : point;
    });
    const still = shared(placed), ends = distinctions(placed);
    return placed.map((point) => {
      if (!still.has(point.caption)) return point;
      const id = ends.get(relationshipKey(point));
      return { ...point, caption: t("relationships.endpoint", { caption: point.caption, kind: t(`relationships.kind.${point.kind}`),
        distinction: id === undefined ? "" : t("relationships.distinction", { id }), state: "" }).trim() };
    });
  }
  async function refresh(): Promise<void> {
    const request = ++generation;
    try {
      const [resourceRows, linkRows, castRows] = await Promise.all([
        deps.invoke("research_list"), deps.invoke("knowledge_links", { endpoint: null }), deps.invoke("cast_list"),
      ]);
      if (request !== generation || destroyed) return;
      resources = resourceRows as Resource[]; links = linkRows as Link[]; casts = castRows as Cast[];
      renderKnowledge();
      renderRelationships();
    } catch (reason) { if (request === generation && !destroyed) error(reason); }
  }
  function renderRelationships(): void {
    relationshipView.update([
        ...liveItemsIn(deps.items()).map((item) => ({ kind: "item", id: item.id, caption: item.title, available: true })),
        ...casts.map((cast) => ({ kind: "cast", id: cast.id, caption: cast.name, available: true })),
        ...resources.map((resource) => ({ kind: "resource", id: resource.id, caption: resource.title,
          available: resource.removed_at === null && resource.available })),
      ], links, { kind: "item", id: deps.selectedId() ?? "" });
  }
  search.addEventListener("input", renderKnowledge);
  async function importResource(): Promise<void> {
    const ticket = lifecycle;
    const args = { generation: deps.generation, title: resourceTitle.value, mediaType: resourceType.value.trim() || UNKNOWN_FILE_TYPE,
      sourceNote: resourceNote.value, citation: resourceCitation.value };
    const sent = typed(resourceFields);
    importFile.disabled = true;
    try {
      const result = await deps.invoke("research_import_pick", args);
      if (result !== null) addedResource = sent;
      if (result === null) return;
      if (active(ticket)) status.textContent = t("craft.imported");
      await changedInBook();
    } catch (reason) { currentError(reason, ticket); } finally { importFile.disabled = false; }
  }
  async function createLink(): Promise<void> {
    const ticket = lifecycle;
    const draft = { source: endpoint(source.value), target: endpoint(target.value),
      label: label.value, note: note.value, citation: citation.value };
    const linked = anchor.checked;
    const selected = linked ? deps.anchor() : null;
    const sent = typed(linkFields);
    addLink.disabled = true;
    try {
      let passage: Link["anchor"] = null;
      if (linked) {
        if (selected === null) throw new Error(t("craft.no-passage"));
        await deps.drain();
        if (!active(ticket)) return;
        if (deps.failed()) throw new Error(t("craft.unsaved"));
        passage = selected.saved();
        if (passage === null) throw new Error(t("craft.passage-moved"));
      }
      if (!active(ticket)) return;
      await deps.invoke("knowledge_link_create", { generation: deps.generation, draft: { ...draft, anchor: passage } });
      addedLink = sent;
      if (active(ticket)) status.textContent = t("craft.linked");
      await changedInBook();
    } catch (reason) { currentError(reason, ticket); } finally { selected?.release(); addLink.disabled = false; }
  }
  function renderWatch(): void {
    watchList.replaceChildren();
    for (const [index, term] of watchlist.entries()) {
      const row = doc.createElement("p"); row.textContent = t(term.mode === "folded" ? "craft.watch-row.folded" : "craft.watch-row.literal", { term: term.text });
      const remove = button("craft.remove", () => { void saveWatch(watchlist.filter((_, at) => at !== index)); });
      remove.disabled = watchPending;
      row.append(remove);
      watchList.append(row);
    }
  }
  /** Read the saved list. Nothing may be changed before it is known: a save
   *  replaces the whole list, and one built on an unread list loses the rest. */
  async function loadWatch(ticket: number): Promise<void> {
    const mine = ++watchRead;
    watchLoaded = false; addWatch.disabled = true;
    try {
      const loaded = await deps.invoke("craft_watchlist_get") as WatchTerm[];
      if (!active(ticket) || mine !== watchRead) return;
      watchlist = loaded; watchLoaded = true; addWatch.disabled = watchPending; renderWatch();
    } catch (reason) { currentError(reason, ticket); }
  }
  async function saveWatch(next: WatchTerm[]): Promise<boolean> {
    if (watchPending || !watchLoaded) return false;
    ++watchRead;
    const ticket = lifecycle;
    watchPending = true; addWatch.disabled = true; renderWatch();
    try {
      await deps.invoke("craft_watchlist_set", { generation: deps.generation, terms: next });
      if (destroyed) return false;
      // Opened again meanwhile: that list may have been read before this save.
      if (!active(ticket)) { api.invalidateAll(); if (!panel.hidden) await loadWatch(lifecycle); return true; }
      watchlist = next; api.invalidateAll();
      return true;
    } catch (reason) { currentError(reason, ticket); return false; }
    finally {
      watchPending = false; addWatch.disabled = false;
      if (!destroyed && !panel.hidden) renderWatch();
    }
  }
  async function addWatchTerm(): Promise<void> {
    const text = watchText.value.trim();
    if (!text) return;
    const saved = await saveWatch([...watchlist, { text, mode: watchMode.value as WatchTerm["mode"] }]);
    if (saved && watchText.value.trim() === text) watchText.value = "";
  }
  function sourcesFor(scopeValue: ReportOptions["scope"], selected: string | null): ProjectItem[] {
    const items = manuscriptItemsIn(deps.items()).filter((item) => proseItem(item.type));
    if (scopeValue === "book") return items;
    if (scopeValue === "document") return items.filter((item) => item.id === selected);
    const byId = new Map(deps.items().map((item) => [item.id, item]));
    let cursor = selected; let chapter: string | null = null;
    while (cursor !== null) {
      const item = byId.get(cursor); if (!item) break;
      if (item.type === "chapter") { chapter = item.id; break; }
      cursor = item.parent_id;
    }
    if (chapter === null) return [];
    return items.filter((item) => {
      let parent: string | null = item.id;
      while (parent !== null) { if (parent === chapter) return true; parent = byId.get(parent)?.parent_id ?? null; }
      return false;
    });
  }
  function renderReport(): void {
    reportBody.replaceChildren();
    if (report === null) return;
    const summary = doc.createElement("p");
    summary.textContent = t("craft.coverage", {
      documents: plural("craft.count.documents", report.coverage.documents, { count: formatNumber(report.coverage.documents) }),
      words: plural("craft.count.words", report.coverage.words, { count: formatNumber(report.coverage.words) }),
      findings: plural("craft.count.findings", report.findings.length + report.knowledge.length,
        { count: formatNumber(report.findings.length + report.knowledge.length) }),
    });
    // On the report itself: one that found nothing has no row to say it on.
    if (outdated) {
      const note = doc.createElement("p"); note.id = "craft-report-outdated"; note.textContent = t("craft.outdated");
      reportBody.append(note);
    }
    if (report.coverage.truncated_by !== null) summary.append(" ", t(`craft.truncated.${report.coverage.truncated_by}`));
    const unreadable = report.coverage.unreadable_documents.length;
    if (unreadable > 0) summary.append(" ", plural("craft.unreadable", unreadable, { count: formatNumber(unreadable) }));
    reportBody.append(summary);
    // THE FIGURES, EACH WITH ITS RULE ONE QUESTION MARK AWAY: the six
    // definitions used to run together as one paragraph under the summary.
    const metrics = doc.createElement("dl"); metrics.className = "craft-metrics";
    const metric = (key: string, value: string, definition?: string): void => {
      const term = doc.createElement("dt"); term.textContent = t(key);
      if (definition !== undefined) term.append(createHelpTip({ label: t(key), definition, id: `craft-help-${key.split(".").pop()}` }).anchor);
      const figure = doc.createElement("dd"); figure.textContent = value;
      metrics.append(term, figure);
    };
    metric("craft.metric.paragraphs", formatNumber(report.metrics.paragraph_words.length));
    metric("craft.metric.sentences", formatNumber(report.metrics.sentence_words.length), t("craft.def.sentences"));
    metric("craft.metric.dialogue", formatNumber(report.metrics.dialogue_words), t("craft.def.dialogue"));
    metric("craft.metric.unmatched", formatNumber(report.metrics.unmatched_quotes));
    metric("craft.metric.readability", report.metrics.english_readability === null ? t("craft.unavailable")
      : String(report.metrics.english_readability), t("craft.def.readability"));
    reportBody.append(metrics);
    if (report.findings.length > 0) {
      const findingsHead = doc.createElement("h3"); findingsHead.textContent = t("craft.findings");
      findingsHead.append(createHelpTip({ label: t("craft.findings"), id: "craft-help-findings",
        definition: [t("craft.def.tokens"), t("craft.def.repeated_phrase")].join(" ") }).anchor);
      reportBody.append(findingsHead);
    }
    for (const finding of report.findings) {
      const row = doc.createElement("button"); row.type = "button"; row.className = "craft-finding";
      row.textContent = t("craft.finding-row", { kind: t(`craft.finding.${finding.kind}`),
        class: finding.class === "structural" ? t("craft.structural") : t("craft.suggestion"),
        excerpt: finding.excerpt });
      if (changed.has(finding.item_id)) row.append(" ", t("craft.stale"));
      row.addEventListener("click", () => {
        if (changed.has(finding.item_id)) { status.textContent = t("craft.stale"); return; }
        const ticket = lifecycle;
        void deps.openFinding(finding).then((opened) => { if (active(ticket) && !opened) status.textContent = t("craft.stale"); })
          .catch((reason) => currentError(reason, ticket));
      });
      reportBody.append(row);
    }
    for (const finding of report.knowledge) {
      const row = doc.createElement("p");
      row.textContent = t("craft.knowledge-row", { kind: t(`craft.consistency.${finding.kind}`),
        class: finding.class === "structural" ? t("craft.structural") : t("craft.suggestion"),
        caption: finding.caption, detail: finding.detail });
      reportBody.append(row);
    }
  }
  async function runReport(): Promise<void> {
    const ticket = ++runGeneration;
    // What was asked for, whatever is opened or picked while the save runs.
    const scopeValue = scope.value as ReportOptions["scope"];
    const openItemId = deps.openItemId();
    run.disabled = true;
    report = null; changed.clear(); read.clear(); outdated = false; renderReport();
    try {
      await Promise.all([deps.drain(), watchReading]);
      if (deps.failed()) throw new Error(t("craft.unsaved"));
      if (!watchLoaded && !watchPending) await (watchReading = loadWatch(lifecycle));
      if (ticket !== runGeneration || destroyed) return;
      if (!watchLoaded) throw new Error(t("craft.watch-unread"));
      changed.clear(); outdated = false;
      const options: ReportOptions = { scope: scopeValue, language: language.value,
        quote_convention: quotes.value as ReportOptions["quote_convention"], watchlist,
        max_documents: Number(documentLimit.value), max_words: Number(wordLimit.value), max_findings: Number(findingLimit.value) };
      const analyzer = createCraftReport(options);
      const sources = sourcesFor(scopeValue, openItemId);
      if (sources.length === 0) throw new Error(t("craft.no-sources"));
      for (const item of sources) {
        if (ticket !== runGeneration || destroyed) return;
        if (!analyzer.room()) break;
        status.textContent = t("craft.reading", { title: item.title }); read.add(item.id);
        const saved = await deps.invoke("doc_load", { itemId: item.id }) as { body: string; rev: number };
        if (ticket !== runGeneration || destroyed) return;
        // The one that met a word or findings limit was looked into, so a change
        // to it still makes the report outdated.
        if (!analyzer.add({ item_id: item.id, title: item.title, rev: saved.rev, body: saved.body })) break;
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      if (ticket !== runGeneration || destroyed) return;
      const built = analyzer.finish();
      const [resourceRows, linkRows, castRows, appearances] = await Promise.all([
        deps.invoke("research_list"), deps.invoke("knowledge_links", { endpoint: null }),
        deps.invoke("cast_list"), deps.invoke("appearances_list"),
      ]);
      if (ticket !== runGeneration || destroyed) return;
      // A scene in the trash is not where an entry appears.
      const manuscript = new Set(manuscriptItemsIn(deps.items()).map((item) => item.id));
      const printed = Object.fromEntries(Object.entries(appearances as Record<string, string[]>).filter(([id]) => manuscript.has(id)));
      // One more than fits, so a report that leaves some out can say so.
      const room = Math.max(0, options.max_findings - built.findings.length);
      const knowledge = knowledgeConsistency({ links: linkRows as Link[], resources: resourceRows as Resource[],
        cast: castRows as Cast[], appearances: printed },
      room + 1);
      built.knowledge = knowledge.slice(0, room);
      if (knowledge.length > room) built.coverage.truncated_by ??= "findings";
      report = built; status.textContent = t(outdated ? "craft.outdated" : "craft.ready"); renderReport();
    } catch (reason) { if (ticket === runGeneration && !destroyed) error(reason); }
    finally { if (ticket === runGeneration && !destroyed) run.disabled = false; }
  }
  async function exportReport(kind: "json" | "csv"): Promise<void> {
    if (report === null) { status.textContent = t("craft.no-report"); return; }
    if (outdated) { status.textContent = t("craft.outdated"); return; }
    const ticket = lifecycle;
    const text = kind === "json" ? JSON.stringify(report, null, 2) : craftReportCsv(report);
    try { await deps.invoke("craft_report_export_as", { generation: deps.generation, kind, text }); }
    catch (reason) { currentError(reason, ticket); }
  }
  // Close, Escape and a click elsewhere (the shell's). `hide` moves no focus,
  // so the outside click does not either; Close and Escape hand it back.
  function hide(): void { ++lifecycle; ++generation; ++runGeneration; run.disabled = false; panel.hidden = true; }
  const shell = createPanelShell({ panel, title: t("craft.heading"), close: hide, returnFocus: deps.onDismiss, inspector: true });
  const api: CraftPanel = {
    async open(tab = "knowledge") {
      if (destroyed) return;
      const ticket = ++lifecycle;
      panel.hidden = false; show(tab); panel.focus();
      watchReading = loadWatch(ticket);
      await refresh();
      await watchReading;
    },
    sourceChanged(id) {
      if (links.some((link) => link.anchor?.item_id === id && !link.anchor_stale)) {
        links = links.map((link) => link.anchor?.item_id === id ? { ...link, anchor_stale: true } : link);
        // Row by row: the form beside them may hold typing and the keyboard.
        const rows = new Map([...linksList.children].map((el) => [(el as HTMLElement).dataset.linkId, el as HTMLElement]));
        for (const link of links) {
          if (link.anchor?.item_id !== id) continue;
          const row = rows.get(String(link.id));
          if (row !== undefined) paintLinkDetail(row, link);
        }
        renderRelationships();
      }
      if (run.disabled || (report !== null && read.has(id))) {
        changed.add(id); outdated = true;
        if (report !== null) status.textContent = t("craft.outdated");
        renderReport();
      } },
    invalidateAll() {
      if (run.disabled) { ++runGeneration; run.disabled = false; status.textContent = t("craft.outdated"); }
      for (const source of report?.sources ?? []) changed.add(source.item_id);
      outdated = report !== null;
      if (report !== null) status.textContent = t("craft.outdated");
      renderReport();
    },
    itemsChanged() { api.invalidateAll(); if (!destroyed && !panel.hidden) void refresh(); },
    hasUnsaved: () => !["", addedResource].includes(typed(resourceFields)) || !["", addedLink].includes(typed(linkFields)) ||
      watchText.value.trim() !== "",
    close() { hide(); deps.onDismiss(); },
    destroy() { destroyed = true; ++lifecycle; ++generation; ++runGeneration; shell.destroy(); panel.remove(); },
  };
  return api;
}
