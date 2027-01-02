import { createDraftingTools, type MobileDrafting } from "./drafting";
import { createEditor, schema, countWordsIn, readableBody, plaintextLabels, type Editor } from "../../ui/src/editor";
import { flushAnchorsFor, MAX_MAPPED_COMMENTS, type CommentAnchor } from "../../ui/src/comments";
import { parseSceneBody } from "../../ui/src/review-fragments";
import { createSession, type Session } from "../../ui/src/session";
import { createFlushScheduler, type FlushEntry, type FlushAck, type FlushAttribution, type FlushEdits } from "../../ui/src/store/flush";
import { plaintext } from "../../ui/src/document-projections";
import { mobileMessages } from "./messages";
import { refusedDocumentId } from "../../ui/src/document-format";
import type { WritingPosition } from "./position";

export interface MobileDocument {
  item_id: string;
  body: string;
  rev: number;
  comments: readonly CommentAnchor[];
  /** Notes in the scenes before this one, under the book's numbering. */
  note_offset: number;
}
export interface MobileContext { id: string; title: string; kind: "part" | "chapter" | "front" | "back" | "matter" }
export interface MobileScene { id: string; title: string; depth: number; context?: readonly MobileContext[] }
export interface MobileWorkspaceOptions {
  figurePreview?(itemId: string, instanceId: string, assetId: string): Promise<import("../../ui/src/document-reader").FigurePreview>;
  bookTitle: string;
  locale: "en" | "de";
  theme: "light" | "dark";
  scenes: readonly MobileScene[];
  initial: MobileDocument;
  initialPosition?: WritingPosition;
  positionUnavailable?: boolean;
  savePosition?(position: WritingPosition): void;
  // The native adapter captures the project generation. Never read a later
  // global project identity when a delayed save reaches this boundary.
  loadDoc(itemId: string): Promise<MobileDocument>;
  flush(entries: FlushEntry[], attribution?: FlushAttribution[], edits?: FlushEdits): Promise<FlushAck[]>;
  createScene?(title: string, currentSceneId: string): Promise<{ scenes: MobileScene[]; item_id: string }>;
  drafting?: MobileDrafting;
  textSize?: number;
  saveTextSize?(size: number): boolean;
  localDay(): string;
  exportBook?(): Promise<void>;
  beforeLeave?(): Promise<void>;
  onLeave(): void;
}
export interface MobileWorkspace {
  readonly editor: Editor;
  openScene(itemId: string): Promise<boolean>;
  drain(): Promise<boolean>;
  close(): Promise<boolean>;
  back(): void;
}

export function createMobileWorkspace(mount: HTMLElement, opts: MobileWorkspaceOptions): MobileWorkspace {
  const m = mobileMessages(opts.locale);
  let scenes = [...opts.scenes];
  /** The document, refused if this build cannot hold it. A comment whose
   *  passage is gone keeps its old position, which can lie past the end of a
   *  scene that has become shorter, so it is moved inside. */
  function checked(doc: MobileDocument, expectedId: string) {
    if (doc.item_id !== expectedId || !Number.isSafeInteger(doc.rev) || doc.rev < 0) throw new Error(m.unsupported);
    try {
      const json = readableBody(doc.body);
      if (!json) throw new Error(m.unsupported);
      const parsed = parseSceneBody(JSON.stringify(json), schema);
      const ids = new Set<number>();
      if (doc.comments.length > MAX_MAPPED_COMMENTS) throw new Error(m.unsupported);
      const end = parsed.content.size;
      // Text typed where a passage was deleted leaves its range reversed.
      const comments = doc.comments.map(anchor =>
        Number.isSafeInteger(anchor.from) && Number.isSafeInteger(anchor.to) && anchor.from >= anchor.to
          ? { ...anchor, from: Math.min(anchor.from, end), to: Math.min(anchor.to, end) } : anchor);
      for (const anchor of comments) {
        if (!Number.isSafeInteger(anchor.id) || ids.has(anchor.id)
          || !Number.isSafeInteger(anchor.from) || !Number.isSafeInteger(anchor.to)
          || anchor.from < 0 || anchor.to < 0 || anchor.from > end || anchor.to > end
          || typeof anchor.resolved !== "boolean") throw new Error(m.unsupported);
        ids.add(anchor.id);
      }
      return { json: parsed.toJSON(), comments };
    }
    catch { throw new Error(m.unsupported); }
  }
  const initial = checked(opts.initial, opts.initial.item_id);
  if (!opts.scenes.some(scene => scene.id === opts.initial.item_id)) throw new Error(m.unsupported);
  const root = document.createElement("section");
  root.className = "mobile-workspace";
  root.dataset.theme = opts.theme;
  root.lang = opts.locale;
  root.innerHTML = `<header class="mobile-header"><button type="button" data-action="books"></button><div class="mobile-book-title"></div><button type="button" data-action="outline"></button></header>
    <div class="mobile-error" role="alert" hidden></div>
    <main class="mobile-page"><h1 class="mobile-scene-title"></h1><div class="mobile-prose"></div></main>
    <div class="mobile-tools" role="group"></div>
    <footer class="mobile-footer"><span class="mobile-save" role="status"></span><span class="mobile-words"></span></footer>
    <dialog class="mobile-outline"><header><h2></h2><button type="button" data-action="close-outline"></button></header><nav></nav></dialog>`;
  const get = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const books = get<HTMLButtonElement>('[data-action="books"]');
  const outlineButton = get<HTMLButtonElement>('[data-action="outline"]');
  const outline = get<HTMLDialogElement>("dialog");
  const error = get(".mobile-error");
  const heading = get(".mobile-scene-title");
  const save = get(".mobile-save");
  const words = get(".mobile-words");
  const tools = get(".mobile-tools");
  books.textContent = m.books;
  outlineButton.textContent = m.outline;
  outlineButton.setAttribute("aria-haspopup", "dialog");
  outline.setAttribute("aria-label", m.outline);
  get(".mobile-book-title").textContent = opts.bookTitle;
  get(".mobile-outline h2").textContent = m.outline;
  get('[data-action="close-outline"]').textContent = m.close;
  tools.setAttribute("aria-label", m.writing);
  let session: Session;
  let editor: Editor;
  let busy = false;
  let closed = false;
  let countFrame: number | undefined;
  let positionTimer: ReturnType<typeof setTimeout> | undefined;
  let restoreFrame: number | undefined;
  let restoringPosition = true;
  let recovery: HTMLDialogElement | undefined;
  const page = get(".mobile-page");
  function finishRestore() {
    if (!restoringPosition) return;
    if (restoreFrame !== undefined) { cancelAnimationFrame(restoreFrame); restoreFrame = undefined; }
    const position = opts.initialPosition;
    if (position?.sceneId === session.activeDocId()) {
      page.scrollTop = Math.min(position.scrollTop, Math.max(0, page.scrollHeight - page.clientHeight));
    }
    restoringPosition = false;
  }
  function rememberPosition() {
    if (!session || !editor || closed || restoringPosition) return;
    if (positionTimer !== undefined) { clearTimeout(positionTimer); positionTimer = undefined; }
    try {
      opts.savePosition?.({ sceneId: session.activeDocId(), ...editor.selection(), scrollTop: page.scrollTop });
    } catch { if (!flusher.failed()) showError(m.positionError); }
  }
  function schedulePosition() {
    if (busy || closed || restoringPosition || positionTimer !== undefined) return;
    positionTimer = setTimeout(rememberPosition, 150);
  }
  page.addEventListener("scroll", schedulePosition, { passive: true });
  const markButtons = new Map<string, HTMLButtonElement>();
  const showError = (message: string) => {
    const modal = [...root.querySelectorAll<HTMLDialogElement>("dialog[open]")].find(dialog => dialog.querySelector("header"));
    const target = modal ?? root;
    if (error.parentElement !== target) {
      if (modal) modal.querySelector("header")!.after(error);
      else root.querySelector("header")!.after(error);
    }
    error.textContent = message;
    error.hidden = false;
    if (flusher.failed()) {
      const copy = document.createElement("button"); copy.type = "button"; copy.textContent = m.recoverText;
      copy.addEventListener("click", () => {
        if (recovery?.open) return;
        const dialog = document.createElement("dialog"); recovery = dialog;
        dialog.className = "mobile-outline mobile-recovery";
        dialog.setAttribute("aria-label", m.recoverText);
        const hint = document.createElement("p"); hint.textContent = m.recoveryHint;
        const field = document.createElement("textarea"); field.readOnly = true;
        field.setAttribute("aria-label", m.recoverText);
        const doc = schema.nodeFromJSON(JSON.parse(editor.serialize()));
        field.value = plaintext(doc.content, plaintextLabels());
        const dismiss = document.createElement("button"); dismiss.type = "button"; dismiss.textContent = m.close;
        dismiss.addEventListener("click", () => dialog.close());
        dialog.addEventListener("close", () => { dialog.remove(); recovery = undefined; }, { once: true });
        dialog.append(hint, field, dismiss); root.append(dialog); dialog.showModal(); field.focus(); field.select();
      });
      error.append(copy);
    }
  };
  const flusher = createFlushScheduler({
    invoke: (entries, attribution, edits) => opts.flush(entries, attribution, edits),
    commentsOf: id => flushAnchorsFor(session.activeDocId(), id, editor.commentsCapped(), editor.commentAnchors()),
    wordCountOf: body => countWordsIn(schema.nodeFromJSON(JSON.parse(body))),
    localDay: opts.localDay,
    onFailure: message => {
      const refused = refusedDocumentId(message);
      showError(refused === null ? m.saveError : m.formatRefused.replace("{scene}", scenes.find(scene => scene.id === refused)?.title || refused));
    },
    onStateChange: state => { save.textContent = m[state]; save.dataset.state = state; },
  });
  function refreshCount() {
    const count = editor.wordCount();
    words.textContent = `${count.toLocaleString(opts.locale)} ${count === 1 ? m.word : m.words}`;
  }
  function refresh() {
    if (!editor) return;
    schedulePosition();
    const marks = editor.activeMarks();
    for (const [key, button] of markButtons) button.setAttribute("aria-pressed", String(marks[key as keyof typeof marks]));
  }
  editor = createEditor(get(".mobile-prose"), { kind: "pmjson", json: initial.json }, {
    endsInText: true,
    figurePreview: opts.figurePreview ? (instanceId, assetId) => opts.figurePreview!(session?.activeDocId() ?? opts.initial.item_id, instanceId, assetId) : undefined,
    onAtomEditRefused: () => showError(m.atomsReadOnly),
    onClipboardRefused: () => showError(m.clipboardRefused),
    onChange: change => {
      session.noteChange(change);
      if (countFrame === undefined) countFrame = requestAnimationFrame(() => {
        countFrame = undefined;
        if (!closed) refreshCount();
      });
    }, onStateChange: refresh,
  });
  const loading: { incoming?: MobileDocument } = {};
  const loadedDocument = (): MobileDocument | undefined => loading.incoming;
  session = createSession({
    editor, flusher, docId: opts.initial.item_id,
    loadDoc: async id => {
      const doc = await opts.loadDoc(id);
      loading.incoming = { ...doc, comments: checked(doc, id).comments };
      return doc;
    },
  });
  flusher.register(opts.initial.item_id, opts.initial.rev);
  editor.setCommentAnchors(initial.comments);
  editor.setNoteOffset(opts.initial.note_offset);
  save.textContent = m.saved;
  save.dataset.state = "saved";
  const actions: [string, string, () => void, string?][] = [
    ["B", m.bold, () => editor.toggleBold(), "bold"],
    ["I", m.italic, () => editor.toggleItalic(), "italic"],
    ["U", m.underline, () => editor.toggleUnderline(), "underline"],
    ["↶", m.undo, () => editor.undo()], ["↷", m.redo, () => editor.redo()],
  ];
  for (const [label, name, action, mark] of actions) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.setAttribute("aria-label", name);
    button.title = name;
    button.addEventListener("pointerdown", event => event.preventDefault());
    button.addEventListener("click", () => { if (!busy && !closed) { action(); editor.focus(); } });
    if (mark) markButtons.set(mark, button);
    tools.append(button);
  }
  const sceneButtons = new Map<string, HTMLButtonElement>();
  const contextTitle = (parent: MobileContext) => parent.title || (parent.kind === "part" ? m.untitledPart : parent.kind === "chapter" ? m.untitledChapter : m.untitled);
  function drawScenes() {
    sceneButtons.clear();
    get(".mobile-outline nav").replaceChildren();
    let previous: readonly MobileContext[] = [];
    for (const scene of scenes) {
    const context = scene.context ?? [];
    let shared = 0;
    while (shared < context.length && previous[shared]?.id === context[shared].id) shared++;
    for (let index = shared; index < context.length; index++) {
      const parent = context[index];
      const label = document.createElement("h3");
      label.className = "mobile-outline-context";
      label.textContent = contextTitle(parent);
      label.style.paddingInlineStart = `${16 + Math.min(index, 4) * 12}px`;
      get(".mobile-outline nav").append(label);
    }
    previous = context;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = scene.title || m.untitled;
    if (context.length) button.setAttribute("aria-label", [
      ...context.map(parent => contextTitle(parent)),
      scene.title || m.untitled,
    ].join(", "));
    button.style.paddingInlineStart = `${16 + Math.min(Math.max(scene.depth, 0), 4) * 12}px`;
    button.addEventListener("click", () => { void openScene(scene.id); });
    sceneButtons.set(scene.id, button);
    get(".mobile-outline nav").append(button);
    }
  }
  drawScenes();
  if (opts.createScene) {
    const form = document.createElement("form");
    const label = document.createElement("label"); label.textContent = m.sceneTitle;
    const input = document.createElement("input"); input.required = true; input.maxLength = 120;
    label.append(input);
    const submit = document.createElement("button"); submit.type = "submit"; submit.textContent = m.addScene;
    form.append(label, submit);
    outline.append(form);
    form.addEventListener("submit", event => {
      event.preventDefault();
      const submittedDraft = input.value;
      const title = submittedDraft.trim();
      if (!title || busy || closed) return;
      void (async () => {
        setBusy(true);
        try {
          if (!await drain()) { showError(m.saveError); return; }
          const result = await opts.createScene!(title, session.activeDocId());
          if (!result.scenes.some(scene => scene.id === result.item_id)
            || !result.scenes.some(scene => scene.id === session.activeDocId())) throw new Error(m.openError);
          scenes = result.scenes;
          drawScenes();
          if (input.value === submittedDraft) input.value = "";
          setBusy(false);
          if (!await openScene(result.item_id)) showError(m.openError);
        } catch { showError(m.operationError); }
        finally { setBusy(false); }
      })();
    });
  }
  if (opts.exportBook) {
    const transfer = document.createElement("button"); transfer.type = "button"; transfer.textContent = m.exportBook;
    transfer.addEventListener("click", () => {
      if (busy || closed) return;
      setBusy(true);
      void (async () => {
        if (!await drain()) { showError(m.saveError); return; }
        if (outline.open) outline.close();
        await opts.exportBook!();
      })().catch(() => showError(m.operationError)).finally(() => setBusy(false));
    });
    outline.append(transfer);
  }
  const draftingActions = document.createElement("div");
  draftingActions.className = "mobile-drafting-actions";
  outline.querySelector("header")!.after(draftingActions);
  const drafting = opts.drafting ? createDraftingTools({
    root, actions: draftingActions, locale: opts.locale, host: opts.drafting, editor,
    activeId: () => session.activeDocId(), drain, localDay: opts.localDay,
    lock: setBusy, available: () => !busy && !closed,
    reload: updated => { scenes = updated; drawScenes(); sceneChanged(); void renumber(); }, openScene,
    textSize: opts.textSize ?? 19, saveTextSize: opts.saveTextSize ?? (() => false),
  }) : undefined;
  let numbering = 0;
  /** A moved scene changes how many notes come before the open one. Only the
   *  latest answer counts. */
  async function renumber(): Promise<void> {
    const id = session.activeDocId();
    const mine = ++numbering;
    const wanted = (): boolean => !closed && mine === numbering;
    try {
      const { note_offset } = await opts.loadDoc(id);
      if (wanted()) editor.setNoteOffset(note_offset);
    } catch { if (wanted()) showError(m.numberingFailed); }
  }
  function sceneChanged() {
    const id = session.activeDocId();
    heading.textContent = scenes.find(scene => scene.id === id)?.title || m.untitled;
    for (const [sceneId, button] of sceneButtons) {
      if (sceneId === id) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
    refresh();
    refreshCount();
  }
  function setBusy(value: boolean) {
    busy = value;
    editor.setEditable(!value);
    root.setAttribute("aria-busy", String(value));
    for (const button of root.querySelectorAll<HTMLButtonElement>("button")) button.disabled = value;
  }
  async function openScene(id: string): Promise<boolean> {
    if (closed || busy || !sceneButtons.has(id)) return false;
    if (flusher.failed()) { showError(m.saveError); return false; }
    finishRestore();
    rememberPosition();
    setBusy(true);
    loading.incoming = undefined;
    try {
      const result = await session.switchTo(id);
      if (result !== "switched" && result !== "same") {
        showError(flusher.failed() ? m.saveError : m.openError);
        return false;
      }
      const loaded = loadedDocument();
      if (result === "switched" && loaded) {
        editor.setCommentAnchors(loaded.comments);
        numbering += 1;
        editor.setNoteOffset(loaded.note_offset);
        page.scrollTop = 0;
      }
      error.hidden = true;
      sceneChanged();
      rememberPosition();
      if (outline.open) outline.close();
      return true;
    } finally { setBusy(false); }
  }
  async function drain() {
    if (closed) return true;
    await session.flushPending();
    return !flusher.failed();
  }
  async function close() {
    if (closed) return true;
    if (busy) return false;
    finishRestore();
    rememberPosition();
    setBusy(true);
    if (!await drain()) { setBusy(false); return false; }
    try { await opts.beforeLeave?.(); }
    catch { showError(m.closeError); setBusy(false); return false; }
    closed = true;
    flusher.stop();
    if (countFrame !== undefined) cancelAnimationFrame(countFrame);
    if (restoreFrame !== undefined) cancelAnimationFrame(restoreFrame);
    if (positionTimer !== undefined) clearTimeout(positionTimer);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pagehide", onBackground);
    window.removeEventListener("mobile-background", onBackground);
    editor.destroy();
    root.remove();
    return true;
  }
  const onBackground = () => { finishRestore(); rememberPosition(); drafting?.background(); void drain(); };
  const onVisibility = () => { if (document.visibilityState === "hidden") onBackground(); };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", onBackground);
  window.addEventListener("mobile-background", onBackground);
  books.addEventListener("click", () => { void close().then(ok => { if (ok) opts.onLeave(); }); });
  outlineButton.addEventListener("click", () => {
    if (!error.hidden) outline.querySelector("header")!.after(error);
    outline.showModal();
  });
  get('[data-action="close-outline"]').addEventListener("click", () => outline.close());
  outline.addEventListener("close", () => { if (!outline.open) root.querySelector("header")!.after(error); });
  sceneChanged();
  mount.append(root);
  const position = opts.initialPosition;
  if (position?.sceneId === opts.initial.item_id) editor.restoreSelection(position.from, position.to, position.atom);
  restoreFrame = requestAnimationFrame(() => {
    restoreFrame = undefined;
    if (closed) return;
    finishRestore();
    rememberPosition();
    if (opts.positionUnavailable && !flusher.failed()) showError(m.positionError);
  });
  return { editor, openScene, drain, close, back() {
    if (recovery?.open) recovery.close();
    else if (drafting?.back()) return;
    else if (outline.open) outline.close();
    else {
      const note = root.querySelector<HTMLButtonElement>('.document-endnote-reader button[aria-expanded="true"]');
      if (note) { note.click(); note.focus(); }
      else books.click();
    }
  } };
}
