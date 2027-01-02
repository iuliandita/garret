import { element as node } from "./element";
import { schema, type Editor } from "../../ui/src/editor";
import { locateFieldMatches, trimQuery, wholeCharacters, type FieldLocator } from "../../ui/src/find-locate";
import { t } from "../../ui/src/i18n";
import { MATTER_ROOT_TYPES } from "../../ui/src/item-types";
import { mobileMessages } from "./messages";
import type { MobileScene } from "./workspace";

export interface StructureItem { id: string; parent_id: string | null; type: string; title: string; rev: number; depth: number }
export interface MobileGoals { target: string; today: number | null; collecting: boolean; available: boolean }
export interface MobileComment { id: number; body: string; quote: string; anchor_from: number; anchor_to: number; resolved: boolean; orphaned: boolean }
export interface MobileReference { skipped: number; notes: { title: string; body: string }[]; cast: { name: string; summary: string; aliases: string[]; fields: { label: string; value: string }[] }[] }
export interface MobileDrafting {
  structure(): Promise<StructureItem[]>;
  rename(itemId: string, title: string, baseRev: number): Promise<MobileScene[]>;
  move(itemId: string, newParentId: string | null, afterId: string | null, baseRev: number): Promise<MobileScene[]>;
  find(query: string, currentScene: string): Promise<{ results: { item_id: string; title: string; snippet: string; matches: number; locators?: FieldLocator[] }[]; truncated: boolean; skipped: number }>;
  goals(day: string, target?: string): Promise<MobileGoals>;
  notes(itemId: string): Promise<{ body: string } | null>;
  saveNotes(itemId: string, body: string): Promise<unknown>;
  reference(): Promise<MobileReference>;
  comments(itemId: string): Promise<MobileComment[]>;
  resolve(itemId: string, commentId: number): Promise<MobileComment[]>;
}
interface Options {
  root: HTMLElement; actions: HTMLElement; locale: "en" | "de";
  host: MobileDrafting; editor: Editor;
  activeId(): string; drain(): Promise<boolean>; localDay(): string;
  lock(value: boolean): void; available(): boolean;
  reload(scenes: MobileScene[]): void; openScene(id: string): Promise<boolean>;
  textSize: number; saveTextSize(size: number): boolean;
}
function button(text: string, action: () => void) {
  const result = node("button", text); result.type = "button";
  result.addEventListener("click", action); return result;
}
function field(text: string, input: HTMLElement) {
  const label = node("label", text); label.append(input); return label;
}
export function createDraftingTools(opts: Options) {
  const m = mobileMessages(opts.locale);
  const counted = (n: number, one: string, many: string) => n === 1 ? one : many.replace("{n}", n.toLocaleString(opts.locale));
  let active: HTMLDialogElement | undefined;
  let pending = false;
  let unsaved: (() => (() => Promise<void>) | null) | undefined;
  let size = opts.textSize;
  const applySize = () => opts.root.style.setProperty("--prose-size", `${size}px`);
  applySize();
  function open(title: string, render: (content: HTMLElement, run: (work: () => Promise<void>) => void, close: () => void) => Promise<void>) {
    if (!opts.available() || active) return;
    const id = opts.activeId();
    const dialog = node("dialog"); dialog.className = "mobile-outline mobile-drafting";
    dialog.setAttribute("aria-label", title); dialog.dataset.sceneId = id;
    const header = node("header"); const content = node("div"); content.className = "mobile-drafting-content";
    const error = node("p"); error.setAttribute("role", "alert"); error.hidden = true;
    const close = () => {
      if (pending) return;
      const save = unsaved?.();
      if (!save) { dialog.close(); finish(); return; }
      // Leaving keeps the text. A failed save keeps the dialog open with it.
      run(async () => { await save(); pending = false; close(); });
    };
    const dismiss = button(m.close, close);
    header.append(node("h2", title), dismiss); dialog.append(header, error, content);
    opts.root.querySelector<HTMLDialogElement>(".mobile-outline[open]")?.close();
    opts.lock(true); opts.root.append(dialog); active = dialog;
    function finish() {
      if (active !== dialog) return;
      active = undefined; unsaved = undefined;
      const workspaceError = dialog.querySelector<HTMLElement>(".mobile-error");
      if (workspaceError) opts.root.querySelector("header")!.after(workspaceError);
      dialog.remove(); opts.lock(false);
      opts.root.querySelector<HTMLButtonElement>('[data-action="outline"]')?.focus();
    }
    dialog.addEventListener("cancel", event => { event.preventDefault(); close(); });
    dialog.addEventListener("close", finish);
    const run = (work: () => Promise<void>) => {
      if (pending) return;
      pending = true; error.hidden = true;
      const controls = [...dialog.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("button,input,select,textarea")];
      for (const control of controls) control.disabled = true;
      dialog.setAttribute("aria-busy", "true");
      void work().catch(() => { error.textContent = m.operationError; error.hidden = false; })
        .finally(() => { pending = false; for (const control of controls) control.disabled = false; dialog.setAttribute("aria-busy", "false"); });
    };
    dialog.showModal();
    run(async () => {
      if (!await opts.drain()) throw new Error("save failed");
      await render(content, run, close);
    });
  }
  function add(title: string, render: Parameters<typeof open>[1]) {
    opts.actions.append(button(title, () => open(title, render)));
  }
  add(m.rename, async (content, run, close) => {
    const id = opts.activeId();
    const items = await opts.host.structure(); const item = items.find(item => item.id === id)!;
    const form = node("form"); const input = node("input"); input.required = true; input.maxLength = 120; input.value = item.title;
    const submit = node("button", m.saveAction); submit.type = "submit";
    form.append(field(m.sceneTitle, input), submit); content.append(form);
    form.addEventListener("submit", event => { event.preventDefault(); if (!input.value.trim()) return; run(async () => {
      opts.reload(await opts.host.rename(id, input.value.trim(), item.rev));
      // Release after the acknowledged mutation, without allowing another submit.
      pending = false; close();
    }); });
    input.focus(); input.select();
  });
  add(m.move, async (content, run, close) => {
    const id = opts.activeId(); const items = await opts.host.structure(); const item = items.find(item => item.id === id)!;
    const descendants = new Set([id]);
    for (const row of items) if (row.parent_id && descendants.has(row.parent_id)) descendants.add(row.id);
    const parent = node("select"); const after = node("select");
    const option = (value: string, text: string) => { const result = node("option", text); result.value = value; return result; };
    const title = (row: StructureItem) => row.title || (row.type === "part" ? m.untitledPart : row.type === "chapter" ? m.untitledChapter : m.untitled);
    parent.append(option("", m.manuscript));
    for (const row of items) if (!descendants.has(row.id) && (["part", "chapter", "scene", "front", "back"].includes(row.type) || row.id === item.parent_id)) parent.append(option(row.id, `${"\u00a0".repeat(Math.min(row.depth, 6) * 2)}${title(row)}`));
    parent.value = item.parent_id ?? "";
    // At the top, front and back matter keep their own places in the book
    // whatever is moved past them, so a scene cannot be put after one.
    const inside = (parentId: string | null) => items.filter(row => row.parent_id === parentId
      && (parentId !== null || !MATTER_ROOT_TYPES.includes(row.type)));
    function neighbors() {
      after.replaceChildren(option("", m.first));
      for (const row of inside(parent.value || null)) if (row.id !== id) after.append(option(row.id, title(row)));
    }
    neighbors();
    const siblings = inside(item.parent_id); const index = siblings.findIndex(row => row.id === id);
    after.value = siblings[index - 1]?.id ?? "";
    parent.addEventListener("change", neighbors);
    const form = node("form"); const submit = node("button", m.move); submit.type = "submit";
    form.append(field(m.destination, parent), field(m.after, after), submit); content.append(form);
    form.addEventListener("submit", event => { event.preventDefault(); run(async () => {
      opts.reload(await opts.host.move(id, parent.value || null, after.value || null, item.rev)); pending = false; close();
    }); });
  });
  add(m.search, async (content, run, close) => {
    const form = node("form"); const input = node("input"); input.type = "search"; input.required = true; input.maxLength = 1000;
    const scene = node("button", m.searchScene); scene.type = "submit";
    const results = node("nav"); const status = node("div"); status.setAttribute("role", "status");
    function jump(id: string, query: string, locator?: FieldLocator) {
      close();
      void opts.openScene(id).then(ok => {
        if (ok) { opts.editor.revealMatch(query, locator); opts.editor.focus(); }
      });
    }
    form.append(field(m.query, input), scene, button(m.searchBook, () => {
      const query = trimQuery(input.value); if (!query) return;
      results.replaceChildren(); status.replaceChildren();
      run(async () => {
        const found = await opts.host.find(query, opts.activeId());
        for (const message of [found.results.length ? "" : m.noResults, found.truncated ? m.searchLimited : "", found.skipped ? m.searchSkipped : ""]) if (message) status.append(node("p", message));
        for (const hit of found.results) {
          const fields = new Set<string>();
          const targets = hit.locators?.filter(locator => {
            const place = [locator.field, locator.instance_id].join(" ");
            if (fields.has(place)) return false;
            fields.add(place); return true;
          });
          for (const [index, locator] of (targets?.length ? targets : [undefined]).entries()) {
            const result = button(hit.title || m.untitled, () => jump(hit.item_id, query, locator));
            if (hit.snippet) result.append(node("small", [locator && locator.field !== "prose" ? t(`document.field.${locator.field}`) : "", locator?.snippet ?? (index ? query : hit.snippet)].filter(Boolean).join(": ")));
            results.append(result);
          }
        }
      });
    }));
    form.addEventListener("submit", event => {
      event.preventDefault(); const query = trimQuery(input.value); if (!query) return;
      const doc = schema.nodeFromJSON(JSON.parse(opts.editor.serialize())); const matches = locateFieldMatches(doc, query);
      results.replaceChildren(); status.replaceChildren(node("p", matches.length ? counted(matches.length, m.searchMatchesOne, m.searchMatches) : m.noResults));
      if (matches.length > 200) status.append(node("p", m.sceneSearchLimited));
      for (const range of matches.slice(0, 200)) {
        const prose = range.locator.field === "prose";
        const limit = range.text.length;
        const [from, to] = wholeCharacters(range.text, Math.max(0, range.textFrom - 35), Math.min(limit, range.textTo + 35));
        const context = range.text.slice(from, to);
        const snippet = [prose ? "" : t(`document.field.${range.locator.field}`),
          `${from ? "…" : ""}${context}${to < limit ? "…" : ""}`].filter(Boolean).join(": ");
        results.append(button(snippet, () => jump(opts.activeId(), query, range.locator)));
      }
    });
    content.append(form, status, results); input.focus();
  });
  add(m.goals, async (content, run) => {
    const form = node("form"); const input = node("input"); input.type = "number"; input.min = "0"; input.max = "1000000"; input.step = "1"; input.required = true;
    const status = node("p"); status.setAttribute("role", "status");
    let day = ""; let kept = "";
    async function show(target?: string, typed = true) {
      const today = opts.localDay();
      const goals = await opts.host.goals(today, target);
      // A read nobody asked for gives way to a save, and leaves a number that
      // is being typed.
      if (!typed && (pending || day === today || !form.isConnected)) return;
      day = today; paint(goals, !typed && input.value !== kept);
    }
    function paint(goals: MobileGoals, keep: boolean) {
      kept = goals.target === "off" ? "0" : goals.target;
      if (!keep) input.value = kept;
      status.textContent = !goals.available || goals.today === null ? m.goalUnavailable
        : `${m.today}: ${goals.today.toLocaleString(opts.locale)}${goals.target === "off" ? "" : ` / ${Number(goals.target).toLocaleString(opts.locale)}`}`;
      if (!goals.collecting) status.textContent += ` ${m.goalPaused}`;
    }
    await show();
    const submit = node("button", m.saveAction); submit.type = "submit";
    form.append(field(m.dailyTarget, input), submit); content.append(status, form);
    form.addEventListener("submit", event => { event.preventDefault(); const value = Number(input.value); if (!Number.isInteger(value) || value < 0 || value > 1_000_000) return; run(() => show(value === 0 ? "off" : String(value))); });
    // The dialog can stay open past midnight, also while the phone sleeps.
    const newDay = () => {
      if (!form.isConnected) { clearInterval(timer); document.removeEventListener("visibilitychange", newDay); return; }
      if (pending || document.visibilityState === "hidden" || opts.localDay() === day) return;
      // The count on screen is the day before's. `day` stays, so the next look
      // asks again.
      void show(undefined, false).catch(() => {
        if (!pending && form.isConnected && opts.localDay() !== day) status.textContent = m.goalUnavailable;
      });
    };
    const timer = setInterval(newDay, 60_000);
    document.addEventListener("visibilitychange", newDay);
  });
  add(m.synopsis, async (content, run) => {
    const id = opts.activeId(); const notes = await opts.host.notes(id);
    const input = node("textarea"); input.value = notes?.body ?? ""; input.rows = 8;
    const status = node("p"); status.setAttribute("role", "status");
    let kept = input.value;
    // One write at a time, each taking the text as it is by then. A save sent
    // to the background may still be running when the writer changes the text
    // back, so leaving waits for it and then compares again.
    let running: Promise<unknown> | undefined;
    const save = async () => {
      while (running) await running.catch(() => undefined);
      const text = input.value;
      if (text !== kept) {
        running = opts.host.saveNotes(id, text).finally(() => { running = undefined; });
        await running; kept = text;
      }
      if (input.value === text) status.textContent = m.saved;
    };
    unsaved = () => input.value === kept && !running ? null : save;
    content.append(node("p", m.synopsisHint), field(m.synopsisField, input), button(m.saveAction, () => run(save)), status);
    input.addEventListener("input", () => { status.textContent = m.unsaved; });
  });
  add(m.reference, async content => {
    const reference = await opts.host.reference(); const input = node("input"); input.type = "search";
    const list = node("div");
    if (reference.skipped) content.append(node("p", counted(reference.skipped, m.referenceSkippedOne, m.referenceSkipped)));
    function paint() {
      const query = input.value.trim().toLocaleLowerCase(opts.locale); list.replaceChildren();
      for (const [title, records] of [[m.bible, reference.notes], [m.cast, reference.cast.map(member => ({ title: member.name, body: [member.summary, ...member.aliases, ...member.fields.map(field => `${field.label}: ${field.value}`)].join("\n") }))]] as const) {
        const matches = records.filter(row => `${row.title}\n${row.body}`.toLocaleLowerCase(opts.locale).includes(query));
        if (!matches.length) continue;
        list.append(node("h3", title));
        for (const row of matches) { const detail = node("details"); detail.append(node("summary", row.title || m.untitled), node("p", row.body)); list.append(detail); }
      }
      if (!list.childElementCount) list.append(node("p", m.noReferences));
    }
    input.addEventListener("input", paint); content.append(field(m.lookup, input), list); paint();
  });
  add(m.comments, async (content, run, close) => {
    const id = opts.activeId();
    function paint(comments: MobileComment[], settled?: MobileComment["id"]) {
      content.replaceChildren();
      opts.editor.setCommentAnchors(comments.map(comment => ({ id: comment.id, from: comment.anchor_from, to: comment.anchor_to, resolved: comment.resolved })));
      if (!comments.length) content.append(node("p", m.noComments));
      for (const comment of comments) {
        const article = node("article"); article.append(node("blockquote", comment.quote), node("p", comment.body));
        if (comment.orphaned) article.append(node("p", m.orphaned));
        else article.append(button(m.showPassage, () => { close(); opts.editor.selectRange(comment.anchor_from, comment.anchor_to); opts.editor.focus(); }));
        if (comment.resolved) article.append(node("p", m.resolved));
        else article.append(button(m.resolve, () => run(async () => paint(await opts.host.resolve(id, comment.id), comment.id))));
        content.append(article);
        // The button that settled it is gone with the old list.
        if (comment.id === settled) { article.tabIndex = -1; article.focus(); }
      }
    }
    paint(await opts.host.comments(id));
  });
  add(m.textSize, async content => {
    const input = node("input"); input.type = "range"; input.min = "16"; input.max = "28"; input.step = "1"; input.value = String(size);
    const value = node("output", String(size)); const error = node("p"); error.setAttribute("role", "alert");
    input.addEventListener("input", () => {
      const next = Number(input.value);
      if (!opts.saveTextSize(next)) { error.textContent = m.operationError; input.value = String(size); return; }
      size = next; value.textContent = String(size); error.textContent = ""; applySize();
    });
    content.append(node("p", m.textSizeHint), field(m.textSize, input), value, error);
  });
  return { background() {
    const save = pending ? null : unsaved?.();
    // The dialog stays open with the text, so closing it reports a failure.
    if (save) void save().catch(() => undefined);
  }, back() { if (!active) return false; if (!pending) active.querySelector<HTMLButtonElement>("header button")!.click(); return true; } };
}
