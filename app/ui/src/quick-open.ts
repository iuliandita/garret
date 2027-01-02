// app/ui/src/quick-open.ts
// Ctrl+P: type part of a title, press Return, land in that scene.
//
// The navigator already has type-ahead, and this is not a second copy of it.
// Type-ahead jumps to the next row whose title STARTS with what you type, in
// walk order, and it only works while focus is in the navigator. That is a
// good way to move a few rows; it is not a way to reach chapter forty of a book
// you are three hundred scenes into, because you have to be looking at the tree
// and you have to know the title's first letters.
//
// This filters the whole manuscript on a substring, from anywhere in the
// application, without the writer's hands leaving the keyboard.
//
// SUBSTRING, not fuzzy subsequence. A subsequence match ranks "Harbour" against
// "H...a...r" and produces results a writer cannot predict or explain; when it
// surprises them, there is nothing to learn. A substring match is a rule anyone
// can hold in their head, and a writer who gets no results knows exactly why.
//
// The list is the OUTLINE'S LIVE WALK, read at open time and never cached: a
// scene created a moment ago must be reachable, and a Map built at mount answers
// `undefined` for it - the defect the outline slice shipped once, where a
// created row appeared and clicking it did nothing.
//
// COMMANDS COME AFTER TITLES and only once something is typed. They are the
// menu's own items, asked for at open time, so a command has one name, one
// chord and one action wherever it is reached.
import { isCompositionKey } from "./composition-key";
import { formatNumber, plural, t } from "./i18n";
import { closeOnOutsideClick } from "./dismiss-outside";
import { foldForFind, trimQuery } from "./find-locate";
import type { MenuCommand } from "./menu-bar";
import { isOpenableType } from "./open";

/** What the panel needs of an item. A structural subset of the store's
 *  ProjectItem rather than that type itself, so a test can build one without a
 *  position string and a revision it has no opinion about. */
export interface QuickOpenItem {
  id: string;
  title: string;
  type: string;
  parent_id?: string | null;
}

export interface QuickOpenDeps {
  /** The bar element from index.html. The panel is positioned absolutely
   *  against #project-bar, so this contributes nothing to the strip. */
  container: HTMLElement;
  /** The LIVE walk. Called on every open, never cached. */
  items: () => readonly QuickOpenItem[];
  /** Opens a scene, through the page's existing activation path so everything
   *  already true about opening stays true and is not restated here. It also
   *  selects the scene's row once the scene is open. */
  openItem: (itemId: string) => void;
  /** Moves the navigator's selection to a part or a chapter. */
  selectItem: (itemId: string) => void;
  /** What the application menu can run. Read on every open, so a label that
   *  depends on the selection is the one the writer reads and runs. */
  commands?: () => readonly MenuCommand[];
  /** Where focus goes when the panel is dismissed without choosing. */
  onDismiss: () => void;
}

export interface QuickOpen {
  /** Open the panel and put the caret in the field, as Ctrl+P does. For the
   *  application menu's item: one binding, two callers. */
  open(): void;
  destroy(): void;
}

/** How many rows the panel will paint.
 *
 *  A cap, not a page. At `stress` a two-character query matches thousands of
 *  titles, and a writer scrolling a list of thousands has not been helped -
 *  they have been handed the manuscript back. The status line says how many
 *  matched, so the number is never hidden; the answer to "too many" is a longer
 *  query, and the panel says so. */
const SHOWN_LIMIT = 40;

/** Matches, in walk order, capped.
 *
 *  Exported for its own tests: the ranking rule is the whole behaviour of this
 *  unit and it must be falsifiable without a DOM.
 *
 *  Order is TITLE-PREFIX matches first, then the rest, each keeping walk order.
 *  A writer typing "harb" wants "Harbour Lights" before "The Old Harbour", and
 *  within each group the manuscript's own order is the only one that means
 *  anything - alphabetical would scatter a book's chapters. */
export function matchItems(
  items: readonly QuickOpenItem[],
  query: string,
): { shown: QuickOpenItem[]; total: number } {
  const needle = foldForFind(trimQuery(query));
  if (needle.length === 0) {
    // Everything, in walk order. An empty field is not "no results" - the panel
    // opens on it, and a panel that opens empty looks broken.
    return { shown: items.slice(0, SHOWN_LIMIT), total: items.length };
  }
  const prefix: QuickOpenItem[] = [];
  const rest: QuickOpenItem[] = [];
  for (const item of items) {
    const folded = foldForFind(item.title);
    if (folded.startsWith(needle)) prefix.push(item);
    else if (folded.includes(needle)) rest.push(item);
  }
  const all = [...prefix, ...rest];
  return { shown: all.slice(0, SHOWN_LIMIT), total: all.length };
}

/** The commands a query names: in full, by the start of their words, anywhere in
 *  them, then by the menu they stand under. */
export function matchCommands(commands: readonly MenuCommand[], query: string): MenuCommand[] {
  const needle = foldForFind(trimQuery(query));
  if (needle.length === 0) return [];
  const rank = (command: MenuCommand): number => {
    const label = foldForFind(command.label);
    if (label === needle) return 0;
    if (label.startsWith(needle)) return 1;
    if (label.includes(needle)) return 2;
    return command.path.some((menu) => foldForFind(menu).includes(needle)) ? 3 : 4;
  };
  const ranked = commands.map((command) => ({ command, rank: rank(command) }));
  return [0, 1, 2, 3].flatMap((at) => ranked.filter((entry) => entry.rank === at).map((entry) => entry.command));
}

type Choice = { item: QuickOpenItem } | { command: MenuCommand };

export function createQuickOpen(deps: QuickOpenDeps): QuickOpen {
  const { container } = deps;
  container.replaceChildren();

  const panel = document.createElement("div");
  panel.id = "quick-open-panel";
  panel.setAttribute("role", "dialog");
  // Nothing here traps focus, and aria-modal="true" would tell a screen reader
  // the rest of the page is inert when it is not. Same as the find panel.
  panel.setAttribute("aria-modal", "false");
  panel.setAttribute("aria-label", t("quick-open.panel.label"));
  panel.hidden = true;

  const input = document.createElement("input");
  input.id = "quick-open-query";
  input.type = "text";
  input.placeholder = t("quick-open.query.label");
  input.setAttribute("aria-label", t("quick-open.query.label"));
  // The listbox this field drives, and the row it has highlighted. Without both,
  // a screen reader announces the typing and nothing about what it selected.
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-expanded", "true");
  input.setAttribute("aria-controls", "quick-open-results");
  input.setAttribute("aria-autocomplete", "list");

  const status = document.createElement("div");
  status.id = "quick-open-status";
  status.setAttribute("role", "status");

  const results = document.createElement("div");
  results.id = "quick-open-results";
  results.setAttribute("role", "listbox");
  results.setAttribute("aria-label", t("quick-open.results.label"));

  panel.append(input, status, results);
  container.append(panel);

  let destroyed = false;
  /** The rows currently painted, and which one is highlighted. */
  let shown: Choice[] = [];
  let active = 0;
  let commands: readonly MenuCommand[] = [];
  /** What held the keyboard before the panel did: a command acts from there. */
  let before: Element | null = null;

  const rows = (): HTMLElement[] => [...results.querySelectorAll<HTMLElement>('[role="option"]')];

  function paintCommands(matches: readonly MenuCommand[]): HTMLElement {
    const group = document.createElement("div");
    group.id = "quick-open-commands";
    group.setAttribute("role", "group");
    group.setAttribute("aria-labelledby", "quick-open-commands-label");
    const heading = document.createElement("div");
    heading.id = "quick-open-commands-label";
    heading.textContent = t("quick-open.commands");
    group.append(heading);
    for (const command of matches) {
      const row = document.createElement("div");
      row.id = `quick-open-row-${command.id}`;
      row.setAttribute("role", "option");
      row.dataset.commandId = command.id;
      const label = document.createElement("span");
      label.textContent = command.label;
      const where = document.createElement("span");
      where.className = "quick-open-path";
      where.textContent = command.path.join(" / ");
      row.append(label, where);
      if (command.unavailable !== undefined) {
        row.setAttribute("aria-disabled", "true");
        const why = document.createElement("span");
        why.className = "quick-open-why";
        why.textContent = command.unavailable;
        row.append(why);
      } else if (command.shortcut) {
        const keys = document.createElement("span");
        keys.className = "quick-open-keys";
        keys.textContent = command.shortcut;
        row.append(keys);
      }
      group.append(row);
    }
    return group;
  }

  function paint(): void {
    const items = deps.items();
    const byId = new Map(items.map((item) => [item.id, item]));
    const { shown: matches, total } = matchItems(items, input.value);
    const found = matchCommands(commands, input.value);
    shown = [...matches.map((item) => ({ item })), ...found.map((command) => ({ command }))];
    active = 0;
    const frag = document.createDocumentFragment();
    for (const [index, item] of matches.entries()) {
      const row = document.createElement("div");
      row.id = `quick-open-row-${item.id}`;
      row.setAttribute("role", "option");
      row.dataset.itemId = item.id;
      row.dataset.itemType = item.type;
      row.setAttribute("aria-selected", index === 0 ? "true" : "false");
      row.textContent = item.title;
      const path: string[] = [];
      const seen = new Set([item.id]);
      let parent = item.parent_id;
      while (parent && !seen.has(parent)) {
        seen.add(parent);
        const ancestor = byId.get(parent);
        if (!ancestor) break;
        path.unshift(ancestor.title);
        parent = ancestor.parent_id;
      }
      if (path.length) {
        const context = document.createElement("span");
        context.className = "quick-open-path";
        context.textContent = path.join(" / ");
        row.append(context);
      }
      frag.appendChild(row);
    }
    if (found.length > 0) frag.append(paintCommands(found));
    results.replaceChildren(frag);
    const foundCount = found.length === 0 ? "" : plural("quick-open.command-count", found.length, { count: formatNumber(found.length) });
    if (total === 0 && found.length > 0) {
      status.textContent = foundCount;
      markActive();
      return;
    }
    if (total === 0) {
      status.textContent = t("quick-open.none", { query: input.value.trim() });
    } else if (total > matches.length) {
      // The cap is SAID, never silent. A panel showing forty of nine hundred
      // without saying so is a panel that has quietly answered a different
      // question than the one asked.
      status.textContent = t("quick-open.truncated", {
        total: formatNumber(total),
        shown: matches.length,
      });
    } else {
      status.textContent = plural("quick-open.count", total, {
        count: formatNumber(total),
      });
    }
    if (foundCount !== "") status.append(` ${foundCount}`);
    markActive();
  }

  function markActive(): void {
    const painted = rows();
    for (const [index, row] of painted.entries()) {
      row.setAttribute("aria-selected", index === active ? "true" : "false");
    }
    const current = painted[active];
    if (current !== undefined) {
      // The field keeps focus; this is what tells a screen reader which row the
      // field's own arrow keys have landed on. Moving focus onto the rows would
      // mean Shift+Tab to correct a typo, and would put forty rows in the page's
      // tab order - the same rule the find panel's results follow.
      input.setAttribute("aria-activedescendant", current.id);
      // scrollIntoView rather than arithmetic: the list is a plain scrolling
      // block, not a virtual one, so the browser knows where the row is.
      current.scrollIntoView({ block: "nearest" });
    } else {
      input.removeAttribute("aria-activedescendant");
    }
  }

  function setOpen(open: boolean): void {
    panel.hidden = !open;
  }

  function runCommand(command: MenuCommand): void {
    if (command.unavailable !== undefined) {
      status.textContent = command.unavailable;
      return;
    }
    setOpen(false);
    // The editor takes its own focus back, caret and all; anything else that
    // had the keyboard is simply given it again.
    if (before instanceof HTMLElement && before.isConnected && before !== document.body && before.closest("[contenteditable]") === null) before.focus();
    else deps.onDismiss();
    command.run();
  }

  function choose(choice: Choice | undefined): void {
    if (choice === undefined) return;
    if ("command" in choice) {
      runCommand(choice.command);
      return;
    }
    const { item } = choice;
    // Closed BEFORE the item is reached, not after. Opening a scene moves focus
    // into the editor, and a panel still up over the prose the writer just asked
    // for is the find panel's recorded mistake - it took a whole slice and a
    // screenshot to notice, because no gate could see it.
    setOpen(false);
    // Only a scene holds a document. A part or a chapter is selected and no
    // more, which is the honest answer to "take me there" for a row that
    // cannot open. A scene's row is selected by `openItem`, once it is open:
    // Delete, a create and Alt+Arrow act on the selection, and a scene that
    // failed to open must not become the one they act on.
    if (isOpenableType(item.type)) deps.openItem(item.id);
    else deps.selectItem(item.id);
  }

  const onInputKeyDown = (event: Event): void => {
    if (!(event instanceof KeyboardEvent) || isCompositionKey(event)) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (shown.length === 0) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      active = (active + step + shown.length) % shown.length;
      markActive();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      choose(shown[active]);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      deps.onDismiss();
    }
  };

  const onInput = (): void => {
    paint();
  };

  const onResultsClick = (event: Event): void => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const row = target.closest<HTMLElement>('[role="option"]');
    if (row !== null) choose(shown[rows().indexOf(row)]);
  };

  // ON THE DOCUMENT, for the same two reasons Ctrl+F is: the editor's keymap
  // only fires while the editor holds focus, and `navigator.handleKey` is driven
  // DIRECTLY by the synthetic measurement workload tens of thousands of times a
  // soak - a panel opened from in there would open tens of thousands of times
  // during a run whose numbers are then reported as the application's.
  const onDocumentKeyDown = (event: Event): void => {
    if (!(event instanceof KeyboardEvent) || isCompositionKey(event)) return;
    if (event.key !== "p" && event.key !== "P") return;
    if (!event.ctrlKey && !event.metaKey) return;
    if (event.altKey) return;
    // WebKit prints on this chord. Without preventDefault the writer gets a
    // print dialog over the panel they asked for.
    event.preventDefault();
    openPanel();
  };

  function openPanel(): void {
    if (panel.hidden) before = document.activeElement;
    commands = deps.commands?.() ?? [];
    setOpen(true);
    // Cleared, unlike the find panel's query. Quick open is a jump, not a
    // search: the writer is going somewhere new, and the previous destination
    // is not a useful starting point. select() would leave the old text visible
    // and one keystroke from being restored, which is a different promise.
    input.value = "";
    paint();
    input.focus();
  }

  input.addEventListener("keydown", onInputKeyDown);
  input.addEventListener("input", onInput);
  results.addEventListener("click", onResultsClick);
  document.addEventListener("keydown", onDocumentKeyDown);
  const stopOutsideClick = closeOnOutsideClick(
    panel,
    () => !panel.hidden,
    () => setOpen(false),
  );

  return {
    open(): void {
      openPanel();
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      input.removeEventListener("keydown", onInputKeyDown);
      input.removeEventListener("input", onInput);
      results.removeEventListener("click", onResultsClick);
      // THE TWO THAT MATTER. Both are on the document, so they outlive these
      // elements and would accumulate one live closure per project switch.
      document.removeEventListener("keydown", onDocumentKeyDown);
      stopOutsideClick();
      container.replaceChildren();
    },
  };
}
