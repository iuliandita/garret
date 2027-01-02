// app/ui/src/plan-panel.ts
// The plan beside the text: every part, chapter and scene with its synopsis,
// its state and its length, docked as an inspector so that the page stays in
// view and keeps its caret.
//
// TWO WAYS TO BE IN IT. On a row, the arrows walk, Enter starts writing the
// scene and F2 renames. In a title, Enter saves it and opens the next row, Tab
// puts the row under the one above it and Shift+Tab takes it out again. A new
// row is only a field until it has a title, so nothing untitled is stored.
//
// NOTHING TYPED WAITS FOR THE STORE, AND NOTHING TYPED IS DROPPED. Writes run
// one after another behind the writer; one that fails keeps its text on the
// row, marked, and counts as unsaved until it is saved or given up.
import { isCompositionKey } from "./composition-key";
import { plural, t, formatNumber } from "./i18n";
import { isContextMenuChord } from "./nav-context-menu";
import type { MoveDirection, OutlineOutcome } from "./outline";
import { formatCount } from "./outline-counts";
import { chapterItemsIn } from "./outline-items";
import { createPanelShell } from "./panel-shell";
import { holdsRows, nestedSpot, planNodes, spotAfter, storedSpot, unnestedSpot, type PlanAdded, type PlanNode, type PlanSpot } from "./plan-rows";
import { isRevisionState, STATE_LABELS } from "./revision-states";
import type { ProjectItem } from "./store/source";

export const PLAN_PAGE_SIZE = 100;

export interface PlanPanelDeps {
  container: HTMLElement;
  items: readonly ProjectItem[];
  counts: ReadonlyMap<string, number>;
  activeId(): string | null;
  /** What the first row of a book without any is. */
  firstType: string;
  addRow(row: { title: string; itemType: string; parentId: string | null; afterId: string | null }): Promise<string | null>;
  rename(id: string, title: string): Promise<OutlineOutcome>;
  move(id: string, direction: MoveDirection): Promise<OutlineOutcome>;
  readSynopses(ids: string[]): Promise<readonly { item_id: string; body: string }[]>;
  writeSynopsis(id: string, body: string): Promise<void>;
  openScene(id: string): void;
  onNotice(message: string): void;
  onDismiss(): void;
}

export interface PlanPanel {
  open(): void;
  close(): void;
  isOpen(): boolean;
  setItems(items: readonly ProjectItem[]): void;
  setCounts(counts: ReadonlyMap<string, number>): void;
  synopsisChanged(id: string): void;
  /** Another scene is open in the editor. */
  activeChanged(): void;
  hasUnsaved(): boolean;
  /** Saves what is in the open field and waits for every write. */
  settled(): Promise<void>;
  destroy(): void;
}

type Field =
  | { kind: "new"; input: HTMLInputElement; row: PlanAdded }
  | { kind: "title"; input: HTMLInputElement; id: string; before: string }
  | { kind: "synopsis"; input: HTMLTextAreaElement; id: string; before: string };

export function createPlanPanel(deps: PlanPanelDeps): PlanPanel {
  const doc = deps.container.ownerDocument;
  const panel = doc.createElement("div");
  panel.id = "plan-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "false");
  panel.setAttribute("aria-label", t("plan.heading"));
  panel.tabIndex = -1;
  panel.hidden = true;
  const hint = doc.createElement("p");
  hint.id = "plan-hint";
  hint.setAttribute("role", "status");
  const list = doc.createElement("ol");
  list.id = "plan-rows";
  const pages = doc.createElement("nav");
  pages.id = "plan-pages";
  pages.setAttribute("aria-label", t("outline-view.pages.label"));
  const button = (text: string, run: () => void, id?: string): HTMLButtonElement => {
    const control = doc.createElement("button");
    control.type = "button";
    control.textContent = text;
    if (id !== undefined) control.id = id;
    control.addEventListener("click", run);
    return control;
  };
  const previous = button(t("outline-view.previous"), () => turn(-PLAN_PAGE_SIZE));
  const next = button(t("outline-view.next"), () => turn(PLAN_PAGE_SIZE));
  const pageText = doc.createElement("span");
  pages.append(previous, pageText, next);
  const add = button(t("plan.add"), () => addAtEnd(), "plan-add");
  panel.append(hint, list, pages, add);
  deps.container.append(panel);
  const shell = createPanelShell({
    panel, title: t("plan.heading"), closeId: "plan-close", inspector: true,
    close: () => api.close(), returnFocus: deps.onDismiss,
  });

  let items = chapterItemsIn(deps.items);
  let counts = deps.counts;
  let added: PlanAdded[] = [];
  let field: Field | null = null;
  /** The row the arrows are on. */
  let here: string | null = null;
  let start = 0;
  let serial = 0;
  let destroyed = false;
  let waiting = 0;
  let chain: Promise<unknown> = Promise.resolve();
  const synopses = new Map<string, string>();
  const synopsisAsked = new Set<string>();
  /** Typed and not confirmed by the store. */
  const titles = new Map<string, { text: string; failed: boolean }>();
  const bodies = new Map<string, { text: string; failed: boolean }>();
  const rows = new Map<string, HTMLLIElement>();

  const nodes = (): PlanNode[] => planNodes(items, field?.kind === "new" ? [...added, field.row] : added);
  const placed = (): PlanNode[] => planNodes(items, added);
  const titleOf = (node: PlanNode): string => node.added?.title ?? titles.get(node.key)?.text ?? node.item?.title ?? "";
  const synopsisOf = (id: string): string => bodies.get(id)?.text ?? synopses.get(id) ?? "";
  const fieldKey = (): string | null => field === null ? null : field.kind === "new" ? field.row.key : field.id;

  function enqueue(write: () => Promise<void>): void {
    waiting += 1;
    chain = chain.then(write).catch(() => undefined).finally(() => { waiting -= 1; });
  }

  // ---- rows -----------------------------------------------------------------
  function buildRow(node: PlanNode): HTMLLIElement {
    const key = node.key;
    const row = doc.createElement("li");
    row.className = "plan-row";
    row.dataset.key = key;
    const line = doc.createElement("div");
    line.className = "plan-line";
    const title = button("", () => activate(key));
    title.className = "plan-title";
    title.dataset.weight = "quiet";
    const name = doc.createElement("span");
    name.className = "plan-name";
    const meta = doc.createElement("span");
    meta.className = "plan-meta";
    title.append(name, " ", meta);
    title.addEventListener("focus", () => setHere(key));
    const rename = button(t("plan.rename"), () => editTitle(key));
    rename.className = "plan-rename";
    rename.dataset.weight = "quiet";
    line.append(title, rename);
    const synopsis = button("", () => editSynopsis(key));
    synopsis.className = "plan-synopsis";
    synopsis.dataset.weight = "quiet";
    synopsis.append(doc.createElement("span"));
    row.append(line, synopsis);
    return row;
  }

  function paintRow(row: HTMLLIElement, node: PlanNode): void {
    row.dataset.type = node.type;
    row.style.setProperty("--plan-depth", String(Math.min(node.depth, 5)));
    row.dataset.here = String(node.key === here);
    const title = row.querySelector<HTMLButtonElement>(".plan-title")!;
    const rename = row.querySelector<HTMLButtonElement>(".plan-rename")!;
    const synopsis = row.querySelector<HTMLButtonElement>(".plan-synopsis")!;
    for (const control of [title, rename, synopsis]) control.tabIndex = node.key === here ? 0 : -1;
    if (node.item !== null && node.key === deps.activeId()) title.setAttribute("aria-current", "true");
    else title.removeAttribute("aria-current");
    title.querySelector(".plan-name")!.textContent = titleOf(node) || t("plan.untitled");
    title.querySelector(".plan-meta")!.textContent = metaOf(node);
    row.dataset.failed = String(node.added?.failed === true || titles.get(node.key)?.failed === true || bodies.get(node.key)?.failed === true);
    rename.hidden = holdsRows(node.type) || node.item === null;
    const text = node.item === null ? "" : synopsisOf(node.key);
    synopsis.hidden = node.item === null || (!synopses.has(node.key) && !bodies.has(node.key));
    synopsis.dataset.empty = String(text === "");
    synopsis.firstElementChild!.textContent = text || t("plan.synopsis.add");
  }

  function metaOf(node: PlanNode): string {
    if (node.added?.failed === true || titles.get(node.key)?.failed === true || bodies.get(node.key)?.failed === true) return t("plan.not-saved");
    const count = counts.get(node.key);
    const words = holdsRows(node.type)
      ? count === undefined || count === 0 ? "" : plural("outline-view.words", count, { count: formatCount(count) })
      : count === undefined ? "" : count === 0 ? t("plan.not-written") : plural("outline-view.words", count, { count: formatCount(count) });
    const state = node.item?.state ?? null;
    return [words, state === null ? "" : isRevisionState(state) ? STATE_LABELS[state] : state].filter((part) => part !== "").join(" \u00b7 ");
  }

  /** The slice on show. A row typed at the end of a page stays in view. */
  function shown(all: readonly PlanNode[]): PlanNode[] {
    start = Math.max(0, Math.min(start, Math.floor(Math.max(0, all.length - 1) / PLAN_PAGE_SIZE) * PLAN_PAGE_SIZE));
    const at = field === null ? -1 : all.findIndex((node) => node.key === fieldKey());
    if (at >= 0 && at < start) start = Math.floor(at / PLAN_PAGE_SIZE) * PLAN_PAGE_SIZE;
    return all.slice(start, Math.max(start + PLAN_PAGE_SIZE, at + 1));
  }

  function paint(): void {
    added = added.filter((row) => row.id === null || !items.some((item) => item.id === row.id));
    if (panel.hidden || destroyed) return;
    const all = nodes();
    const slice = shown(all);
    if (!slice.some((node) => node.key === here)) here = slice.find((node) => node.key === deps.activeId())?.key ?? slice[0]?.key ?? null;
    const wanted = slice.map((node) => {
      let row = rows.get(node.key);
      if (row === undefined) rows.set(node.key, row = buildRow(node));
      paintRow(row, node);
      return row;
    });
    for (const [key, row] of rows) {
      if (wanted.includes(row)) continue;
      row.remove();
      rows.delete(key);
    }
    // The row being typed in is never moved: taking a field out of the page
    // and putting it back ends an input method's composition.
    const held = doc.activeElement;
    const kept = wanted.findIndex((row) => row.parentNode === list && row.contains(held));
    if (wanted.length === list.children.length && wanted.every((row, at) => list.children[at] === row)) {
      // Left alone: a click that began on a row still has to end on it.
    } else if (kept < 0) list.replaceChildren(...wanted);
    else {
      for (const row of wanted.slice(0, kept)) list.insertBefore(row, wanted[kept]!);
      list.append(...wanted.slice(kept + 1));
    }
    pages.hidden = all.length <= PLAN_PAGE_SIZE;
    previous.disabled = start === 0;
    next.disabled = start + PLAN_PAGE_SIZE >= all.length;
    pageText.textContent = t("plan.page", { from: formatNumber(start + 1), to: formatNumber(start + slice.length), count: formatNumber(all.length) });
    hint.textContent = field === null ? "" : t(field.kind === "synopsis" ? "plan.hint.synopsis" : "plan.hint.title");
    readShown(slice);
  }

  function readShown(slice: readonly PlanNode[]): void {
    const ids = slice.filter((node) => node.item !== null && !synopses.has(node.key) && !synopsisAsked.has(node.key)).map((node) => node.key);
    if (ids.length === 0) return;
    for (const id of ids) synopsisAsked.add(id);
    deps.readSynopses(ids).then((read) => {
      const found = new Map(read.map((row) => [row.item_id, row.body]));
      for (const id of ids) if (synopsisAsked.delete(id)) synopses.set(id, (found.get(id) ?? "").trim());
      paint();
    }, (error: unknown) => {
      // They stay asked for, so that one failure is one message.
      if (!destroyed) deps.onNotice(t("outline-view.synopsis-error", { error: String(error) }));
    });
  }

  function setHere(key: string): void {
    if (here === key) return;
    here = key;
    for (const [other, row] of rows) {
      const on = other === key;
      row.dataset.here = String(on);
      for (const control of row.querySelectorAll<HTMLButtonElement>("button")) control.tabIndex = on ? 0 : -1;
    }
  }

  function focusRow(key: string | null): void {
    const row = key === null ? undefined : rows.get(key);
    if (row === undefined) { panel.focus(); return; }
    setHere(key!);
    row.querySelector<HTMLButtonElement>(".plan-title")!.focus();
  }

  function turn(by: number): void {
    leaveField();
    start = Math.max(0, start + by);
    here = null;
    paint();
    focusRow(here);
  }

  function activate(key: string): void {
    const row = added.find((candidate) => candidate.key === key);
    if (row !== undefined) {
      if (row.failed) { leaveField(); retry(row); }
      return;
    }
    const node = placed().find((candidate) => candidate.key === key);
    if (node === undefined) return;
    if (bodies.get(key)?.failed === true) { editSynopsis(key); return; }
    if (holdsRows(node.type) || titles.get(key)?.failed === true) { editTitle(key); return; }
    leaveField();
    deps.openScene(key);
  }

  // ---- the field ------------------------------------------------------------
  /** Puts `input` in the row in place of `over`, and the keyboard in it. */
  function show(input: HTMLInputElement | HTMLTextAreaElement, row: HTMLLIElement, over: HTMLElement): void {
    input.addEventListener("keydown", (event) => onFieldKey(event as KeyboardEvent));
    input.addEventListener("blur", () => {
      // Another window in front is not the writer leaving the field.
      if (field?.input === input && doc.hasFocus()) leaveField();
    });
    row.dataset.editing = input instanceof HTMLTextAreaElement ? "synopsis" : "title";
    over.after(input);
    input.focus();
    row.scrollIntoView?.({ block: "nearest" });
  }

  function endField(): Field | null {
    const ended = field;
    if (ended === null) return null;
    const row = rows.get(fieldKey()!);
    field = null;
    ended.input.remove();
    delete row?.dataset.editing;
    return ended;
  }

  function titleInput(value: string): HTMLInputElement {
    const input = doc.createElement("input");
    input.type = "text";
    input.className = "plan-field";
    input.setAttribute("aria-label", t("plan.title.label"));
    input.value = value;
    return input;
  }

  function startNew(row: PlanAdded): void {
    field = { kind: "new", row, input: titleInput(row.title) };
    here = row.key;
    paint();
    const element = rows.get(row.key)!;
    show(field.input, element, element.querySelector<HTMLElement>(".plan-line")!);
  }

  function newRow(spot: PlanSpot): void {
    startNew({ key: `new-${++serial}`, id: null, title: "", spot, failed: false });
  }

  function retry(row: PlanAdded): void {
    added = added.filter((candidate) => candidate !== row);
    row.failed = false;
    startNew(row);
  }

  function editTitle(key: string): void {
    leaveField();
    const node = placed().find((candidate) => candidate.key === key);
    if (node?.item == null) return;
    setHere(key);
    field = { kind: "title", id: key, before: node.item.title, input: titleInput(titleOf(node)) };
    paint();
    const row = rows.get(key);
    if (row === undefined) { field = null; return; }
    show(field.input, row, row.querySelector<HTMLElement>(".plan-line")!);
    field.input.select();
  }

  function editSynopsis(key: string): void {
    leaveField();
    const row = rows.get(key);
    if (row === undefined || (!synopses.has(key) && !bodies.has(key))) return;
    setHere(key);
    const input = doc.createElement("textarea");
    input.className = "plan-field";
    input.rows = 3;
    input.setAttribute("aria-label", t("synopsis.field.label"));
    input.value = synopsisOf(key);
    field = { kind: "synopsis", id: key, before: synopses.get(key) ?? "", input };
    paint();
    show(input, row, row.querySelector<HTMLElement>(".plan-synopsis")!);
    const fit = (): void => {
      input.style.height = "auto";
      const edges = input.offsetHeight - input.clientHeight;
      const height = input.scrollHeight + edges;
      input.style.height = `${height}px`;
    };
    input.addEventListener("input", fit);
    fit();
  }

  /** Saves what the field holds and puts it away. */
  function leaveField(): Field | null {
    const ended = endField();
    if (ended === null) return null;
    const text = ended.input.value.trim();
    if (ended.kind === "new") {
      if (text !== "") saveNew(ended.row, text);
    } else if (ended.kind === "title") saveTitle(ended.id, text, ended.before);
    else saveSynopsis(ended.id, text, ended.before);
    paint();
    return ended;
  }

  function saveNew(row: PlanAdded, title: string): void {
    row.title = title;
    added.push(row);
    enqueue(async () => {
      const spot = storedSpot(row.spot);
      const id = destroyed || spot === null ? null : await deps.addRow({ title, itemType: row.spot.type, ...spot }).catch(() => null);
      if (id === null) row.failed = true;
      else row.id = id;
      if (here === row.key && id !== null && field === null) {
        const focused = rows.get(row.key)?.contains(doc.activeElement) === true;
        here = id;
        paint();
        if (focused) focusRow(id);
      } else paint();
    });
  }

  function saveTitle(id: string, title: string, before: string): void {
    // A row keeps the name it had when the field is left empty.
    if (title === "" || (title === before && !titles.has(id))) return;
    const typed = { text: title, failed: false };
    titles.set(id, typed);
    enqueue(async () => {
      const outcome = destroyed ? "failed" : await deps.rename(id, title).catch(() => "failed" as const);
      if (outcome === "applied" || items.find((item) => item.id === id)?.title === title) {
        if (titles.get(id) === typed) titles.delete(id);
      } else typed.failed = true;
      paint();
    });
  }

  function saveSynopsis(id: string, body: string, before: string): void {
    if (body === before && !bodies.has(id)) return;
    const typed = { text: body, failed: false };
    bodies.set(id, typed);
    enqueue(async () => {
      try {
        if (destroyed) throw new Error("closed");
        await deps.writeSynopsis(id, body);
        synopses.set(id, body);
        if (bodies.get(id) === typed) bodies.delete(id);
      } catch (error) {
        typed.failed = true;
        if (!destroyed) deps.onNotice(t("synopsis.error.write", { error: String(error) }));
      }
      paint();
    });
  }

  function addAtEnd(): void {
    leaveField();
    const all = placed();
    const last = all.at(-1);
    start = Math.floor(Math.max(0, all.length - 1) / PLAN_PAGE_SIZE) * PLAN_PAGE_SIZE;
    newRow(last === undefined ? { parent: null, after: null, type: deps.firstType } : spotAfter(all, last.key)!);
  }

  function onFieldKey(event: KeyboardEvent): void {
    if (field === null || isCompositionKey(event) || event.ctrlKey || event.metaKey || event.altKey) return;
    const editing = field;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      const back = editing.kind === "new" ? editing.row.spot.after ?? editing.row.spot.parent : null;
      endField();
      if (editing.kind === "title") titles.delete(editing.id);
      if (editing.kind === "synopsis") bodies.delete(editing.id);
      paint();
      focusRow(editing.kind === "new" ? back === null ? here : back.id !== null && rows.has(back.id) ? back.id : back.key : editing.id);
      return;
    }
    if (event.key === "Enter" && !(editing.kind === "synopsis" && event.shiftKey)) {
      event.preventDefault();
      if (editing.kind === "synopsis") { leaveField(); focusRow(editing.id); return; }
      if (editing.kind === "new" && editing.input.value.trim() === "") {
        const back = editing.row.spot.after ?? editing.row.spot.parent;
        endField();
        paint();
        focusRow(back === null ? here : back.id !== null && rows.has(back.id) ? back.id : back.key);
        return;
      }
      const key = fieldKey()!;
      leaveField();
      const spot = spotAfter(placed(), key);
      if (spot !== null) newRow(spot);
      return;
    }
    // WebKitGTK names Shift+Tab only by its code.
    const tab = event.key === "Tab" || (event.key === "Unidentified" && event.code === "Tab");
    if (tab && editing.kind !== "synopsis") {
      event.preventDefault();
      if (editing.kind === "new") {
        const spot = (event.shiftKey ? unnestedSpot : nestedSpot)(placed(), editing.row.spot);
        if (spot !== null) { editing.row.spot = spot; paint(); }
        return;
      }
      moveRow(editing.id, event.shiftKey ? "outdent" : "indent");
    }
  }

  function moveRow(key: string, direction: MoveDirection): void {
    const all = placed();
    const node = all.find((candidate) => candidate.key === key);
    if (node?.item == null) return;
    if (direction === "indent") {
      const item = node.item;
      const above = items.filter((other) => other.parent_id === item.parent_id);
      const over = above[above.indexOf(item) - 1];
      if (over === undefined || !holdsRows(over.type)) return;
    }
    enqueue(async () => { if (!destroyed) await deps.move(key, direction); });
  }

  list.addEventListener("keydown", (event) => {
    if (isCompositionKey(event) || !(event.target instanceof HTMLElement) || !event.target.classList.contains("plan-title")) return;
    const key = event.target.closest<HTMLElement>(".plan-row")?.dataset.key;
    if (key === undefined || isContextMenuChord(event)) return;
    const arrows: Record<string, MoveDirection> = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "outdent", ArrowRight: "indent" };
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      const direction = arrows[event.key];
      if (direction === undefined) return;
      event.preventDefault();
      moveRow(key, direction);
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const keys = [...list.querySelectorAll<HTMLElement>(".plan-row")].map((row) => row.dataset.key!);
    const at = keys.indexOf(key);
    const to = event.key === "ArrowUp" ? at - 1 : event.key === "ArrowDown" ? at + 1
      : event.key === "Home" ? 0 : event.key === "End" ? keys.length - 1 : null;
    if (to !== null) {
      event.preventDefault();
      focusRow(keys[Math.max(0, Math.min(keys.length - 1, to))]!);
    } else if (event.key === "F2") {
      event.preventDefault();
      editTitle(key);
    }
  });

  const api: PlanPanel = {
    open() {
      panel.hidden = false;
      // Another surface may have written one since.
      synopses.clear();
      synopsisAsked.clear();
      const active = deps.activeId();
      const at = placed().findIndex((node) => node.key === active);
      if (at >= 0) { start = Math.floor(at / PLAN_PAGE_SIZE) * PLAN_PAGE_SIZE; here = active; }
      paint();
      focusRow(here);
      rows.get(here ?? "")?.scrollIntoView?.({ block: "nearest" });
    },
    close() {
      leaveField();
      panel.hidden = true;
    },
    isOpen: () => !panel.hidden,
    setItems(next) { items = chapterItemsIn(next); paint(); },
    setCounts(next) { counts = next; paint(); },
    synopsisChanged(id) {
      synopses.delete(id);
      synopsisAsked.delete(id);
      paint();
    },
    activeChanged() {
      const active = deps.activeId();
      if (!panel.contains(doc.activeElement) && field === null) {
        const at = placed().findIndex((node) => node.key === active);
        if (at >= 0) { start = Math.floor(at / PLAN_PAGE_SIZE) * PLAN_PAGE_SIZE; here = active; }
      }
      paint();
    },
    hasUnsaved() {
      if (waiting > 0 || added.some((row) => row.failed)) return true;
      if ([...titles.values(), ...bodies.values()].some((typed) => typed.failed)) return true;
      if (field === null) return false;
      const text = field.input.value.trim();
      return field.kind === "new" ? text !== "" : text !== field.before && !(field.kind === "title" && text === "");
    },
    async settled() {
      leaveField();
      while (waiting > 0) await chain;
    },
    destroy() {
      destroyed = true;
      field = null;
      shell.destroy();
      panel.remove();
    },
  };
  return api;
}
