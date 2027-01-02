// app/ui/src/preview-rail.ts
// THE SIDE RAIL: the book as a FILE, beside the prose it is made of, with the
// four options that change it and the Save that writes it.
//
// ONE RAIL FOR BOTH BOOK FORMATS, and that is a decision rather than an
// economy. This was built for the EPUB; it also shows a proof copy for the PDF. Two rails
// would be two answers to where a preview lives, two Closes, two Save controls
// and two places to forget the six stylesheet lists -- and the FOUR OPTIONS ARE
// THE SAME OPTIONS, because `design.glyph` and `design.chapter` are the book\u2019s
// design and not a format\u2019s. What the format decides is what the rail reads,
// what it paints and what a Save writes.
//
// A RAIL AND NOT A PANEL, and that is the load-bearing distinction. Every panel
// in this application dismisses on a capture-phase outside click, and a preview
// that vanished the moment the writer clicked back into their prose would be a
// preview nobody could work beside. So there is no `closeOnOutsideClick` here,
// there is a Close control instead, and a test says so by name.
//
// IT IS THE THIRD GRID COLUMN, not an overlay anchored to the bar. Every other
// surface in this page is absolutely positioned against `#project-bar`
// precisely so the bar's 39px click-geometry constant is untouched; this one
// takes width from `#editor`, which is the bill the design record says arrives
// here. The column is `0` when the rail is closed, so a run that never opens it
// measures exactly what it measured before.
//
// NOTHING HERE COMPOSES XHTML. The host renders the archive, unzips it, and
// hands back what it read; this unit parses those bytes and paints them. That
// is the publishing track's constraint (c), and it means the rail can only
// disagree with the file when the file is wrong.
//
// NOTHING REPAINTS ON ITS OWN UNLESS THE WRITER ASKS. A render is O(the
// manuscript) -- 240-300 ms at the `stress` fixture -- and this application's
// keystroke path is measured and gated. The rail renders when it is opened,
// when Refresh is pressed and when an option is changed, and it DRAINS the
// flush scheduler first, so what it shows is the book as saved. That is what an
// export is. The one addition is the opt-in refresh after a pause (off by
// default): it rides the save scheduler's state TRANSITIONS, never an edit, and
// fires only after a quiet spell with the rail open.
//
// THE WIDTH IS THE WRITER'S, within bounds: a divider in the rail's own grid
// cell resizes it from 420px to about half the window, and the request is kept
// per device. The rail stays the third column and a closed rail still measures
// zero. The width it is given goes to side-layout.ts, which lets the
// navigator step aside when the prose beside the rail would fall below a
// readable measure, and makes the rail the whole workspace (no divider) when
// no split fits.
//
// THE FRAMES ARE COSMETIC. With the device frame on, the same painted bytes sit
// in a generic e-reader (paged by CSS columns) or tablet (one whole leaf); the
// host's EPUB documents and proof leaves are never recomposed for it.
import { createPreviewWindow, type PreviewWindow } from "./preview-window";
import { isCompositionKey } from "./composition-key";
import { formatNumber, plural, t } from "./i18n";
import {
  SINKS,
  STYLE_FLAGS,
  gutterVerdict,
  scaleFor,
  shrinkFor,
  scopeStylesheet,
  type ChapterStyle,
  type ChapterStyleView,
  type EpubPreview,
  type PdfPreview,
  type StyleFlag,
} from "./preview";
import { createProofPageSetup, type ProofPageSetup } from "./proof-page-setup";
import { localDecimal, type BookDesign, type BookDesignView } from "./book-design";
import type { SaveState } from "./store/flush";
import {
  canSnapHalf,
  clampPage,
  clampWidth,
  defaultStorage,
  halfWidth,
  keyWidth,
  maxWidth,
  pageCount,
  parsePref,
  readDevice,
  resolveWidth,
  serializePref,
  snapWidth,
  writeDevice,
  RAIL_MIN_WIDTH,
  type DeviceStorage,
  type RailPref,
} from "./preview-rail-layout";
import { decideSideLayout, reportSide } from "./side-layout";

/** Which book the rail is showing. The ids are the host\u2019s
 *  (`export::Format::id`), exactly as `export-formats.ts` restates them. */
export const PREVIEW_FORMATS = ["epub", "pdf"] as const;
export type PreviewFormat = (typeof PREVIEW_FORMATS)[number];

/** The id the stylesheet is scoped to, and the element the documents land in.
 *  One constant, because the scoping and the painting must name one element. */
const PAGES_ID = "preview-pages";

/** Device-local keys: how wide the rail is, whether the book is shown inside a
 *  device frame, and whether the preview refreshes itself after a pause. */
export const RAIL_WIDTH_KEY = "garret.preview.rail-width";
export const RAIL_FRAME_KEY = "garret.preview.frame";
export const RAIL_AUTO_KEY = "garret.preview.auto-refresh";

/** The pause after the last edit before an enabled auto-refresh renders. */
export const IDLE_REFRESH_MS = 3000;

export interface PreviewRailDeps {
  /** The rail's own grid column from index.html. */
  readonly container: HTMLElement;
  /** Drains the flush scheduler. An export is "as saved", and so is a preview
   *  OF an export -- `drain()`, never `settled()`, for `export-bar.ts`'s
   *  recorded reason. */
  drain(): Promise<void>;
  /** Renders the book as an EPUB and reads the archive back. */
  read(): Promise<EpubPreview>;
  /** One figure image of the EPUB, by a key `read` listed, as a data URI. */
  readFigure(key: string): Promise<string>;
  /** Lays the book out as a proof copy and reads the leaves back. */
  readProof(): Promise<PdfPreview>;
  /** The four options, and the ornaments the host offers. */
  readStyle(): Promise<ChapterStyleView>;
  /** Records the whole style and answers with what landed. */
  writeStyle(style: ChapterStyle): Promise<ChapterStyle>;
  readDesign(): Promise<BookDesignView>;
  writeDesign(design: BookDesign): Promise<BookDesign>;
  /** Hands off to the export the menu already has, as EPUB. NOT a second
   *  export path: `export-bar.ts` owns the drain, the single-flight latch and
   *  the notice, and a rail with its own would be a second answer to what
   *  happened. */
  saveAs(format: PreviewFormat): void;
  onNotice(message: string): void;
  /** Where focus goes when the writer dismisses the rail. */
  onDismiss(): void;
  /** Device-local storage for the three preferences above. Absent means the
   *  webview's own; null means none, and the preferences last the session. */
  storage?: DeviceStorage | null;
  /** The window's width, read when the rail opens and when the window resizes. */
  windowWidth?: () => number;
  idleMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface PreviewRail {
  open(format: PreviewFormat): Promise<void>;
  /** Which book is on screen, or null when the rail is closed. */
  format(): PreviewFormat | null;
  close(): void;
  isOpen(): boolean;
  /** The save scheduler's transitions, for the optional refresh after a pause.
   *  Transitions only: this must never be wired to a keystroke. */
  saveStateChanged(state: SaveState): void;
  /** Saved text changed without the editor saving it, as a book-wide replace
   *  or a restore does. */
  sourceChanged(): void;
  /** The book's design changed somewhere else. A control here writes every
   *  chapter setting it holds, so the old ones must not stay. */
  designReplaced(): void;
  /** The page setup or the font changed somewhere else: the proof's own controls
   *  are read again, and the pages wait for a refresh like any other change. */
  designChanged(): void;
  /** A setting made here is being written, also after the rail was closed. */
  saving(): boolean;
  settled(): Promise<void>;
  destroy(): void;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function createPreviewRail(deps: PreviewRailDeps): PreviewRail {
  const { container } = deps;

  const rail = document.createElement("aside");
  rail.id = "preview-rail";
  // A COMPLEMENTARY REGION, not a dialog. It is not modal, it does not trap
  // focus, and it sits beside the prose rather than over it -- which is the one
  // thing that makes it different from every panel in this page.
  rail.setAttribute("role", "complementary");
  // The label and the heading name the FORMAT, and both are rewritten on every
  // open: a rail labelled "EPUB preview" while it shows a proof copy is a
  // region a screen-reader user is told the wrong thing about.
  rail.setAttribute("aria-label", t("preview.epub.label"));
  rail.tabIndex = -1;
  rail.hidden = true;

  const head = document.createElement("div");
  head.id = "preview-rail-head";
  const heading = document.createElement("h2");
  heading.textContent = t("preview.epub.label");
  const refresh = button("preview-refresh", t("preview.refresh"));
  const saveAs = button("preview-save-as", t("preview.save-as"));
  saveAs.dataset.weight = "primary";
  const closeControl = button("preview-close", t("preview.close"));
  const actions = document.createElement("div");
  actions.id = "preview-actions";
  actions.append(refresh, saveAs, closeControl);
  head.append(heading, actions);

  const ornamentGroup = document.createElement("div");
  ornamentGroup.id = "preview-ornament";
  ornamentGroup.setAttribute("role", "group");
  ornamentGroup.setAttribute("aria-label", t("preview.name.ornament"));
  const ornamentLegend = document.createElement("span");
  ornamentLegend.className = "preview-legend";
  ornamentLegend.setAttribute("aria-hidden", "true");
  ornamentLegend.textContent = t("preview.legend.ornament");
  const ornamentChoices = document.createElement("div");
  ornamentChoices.className = "preview-choices";
  ornamentGroup.append(ornamentLegend, ornamentChoices);

  const flagGroup = document.createElement("div");
  flagGroup.id = "preview-chapter";
  flagGroup.setAttribute("role", "group");
  flagGroup.setAttribute("aria-label", t("preview.name.chapter"));
  const flagLegend = document.createElement("span");
  flagLegend.className = "preview-legend";
  flagLegend.setAttribute("aria-hidden", "true");
  flagLegend.textContent = t("preview.legend.chapter");
  const flagChoices = document.createElement("div");
  flagChoices.className = "preview-choices";
  const flagButtons = new Map<StyleFlag, HTMLButtonElement>();
  for (const flag of STYLE_FLAGS) {
    const control = button(`preview-flag-${flag}`, t(`preview.option.${flag}`));
    control.dataset.previewFlag = flag;
    flagChoices.append(control);
    flagButtons.set(flag, control);
  }
  flagGroup.append(flagLegend, flagChoices);

  /** A named group of mutually exclusive toggles, painted by aria-pressed like
   *  every other option here. `attribute` is the data attribute the click
   *  handler reads. */
  function choiceGroup(
    id: string,
    legendKey: string,
    nameKey: string,
    attribute: "previewPosition" | "previewSink",
    values: readonly string[],
    labelKey: string,
  ): HTMLDivElement {
    const group = document.createElement("div");
    group.id = id;
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", t(nameKey));
    const legend = document.createElement("span");
    legend.className = "preview-legend";
    legend.setAttribute("aria-hidden", "true");
    legend.textContent = t(legendKey);
    const choices = document.createElement("div");
    choices.className = "preview-choices";
    for (const value of values) {
      const control = button(`${id}-${value}`, t(`${labelKey}.${value}`));
      control.dataset[attribute] = value;
      choices.append(control);
    }
    group.append(legend, choices);
    return group;
  }
  const positionGroup = choiceGroup(
    "preview-position", "preview.legend.position", "preview.name.position",
    "previewPosition", ["below", "above"], "preview.position",
  );
  const sinkGroup = choiceGroup(
    "preview-sink", "preview.legend.sink", "preview.name.sink",
    "previewSink", SINKS, "preview.sink",
  );

  const note = document.createElement("p");
  note.id = "preview-note";
  note.textContent = t("preview.epub.note");

  const summary = document.createElement("p");
  summary.id = "preview-summary";
  summary.setAttribute("role", "status");

  const options = document.createElement("div");
  options.id = "preview-options";
  options.hidden = true;
  options.append(ornamentGroup, positionGroup, sinkGroup, flagGroup);
  const optionsToggle = button("preview-options-toggle", t("preview.options"));
  optionsToggle.setAttribute("aria-label", t("preview.options"));
  optionsToggle.setAttribute("aria-expanded", "false");
  optionsToggle.setAttribute("aria-controls", options.id);
  optionsToggle.addEventListener("click", () => {
    options.hidden = !options.hidden;
    optionsToggle.setAttribute("aria-expanded", String(!options.hidden));
  });

  // HOW THE BOOK IS SHOWN, which is not what the book is. Both are toggles on
  // the rail and neither touches the options or the host.
  const frameToggle = button("preview-frame-toggle", t("preview.frame.toggle"));
  const autoToggle = button("preview-auto-toggle", t("preview.auto.toggle"));
  const toolbar = document.createElement("div");
  toolbar.id = "preview-toolbar";
  toolbar.append(optionsToggle, frameToggle, autoToggle);

  const styleElement = document.createElement("style");
  styleElement.id = "preview-style";

  const pages = document.createElement("div");
  pages.id = PAGES_ID;

  // THE DIVIDER IS A SIBLING OF THE RAIL, in the rail's own grid cell. It rides
  // the rail's left edge without being a child of a scroller, so it does not
  // scroll away with the options, and it adds no column: a closed rail still
  // measures 0.
  const divider = document.createElement("div");
  divider.id = "preview-divider";
  divider.setAttribute("role", "separator");
  divider.setAttribute("aria-orientation", "vertical");
  divider.setAttribute("aria-controls", rail.id);
  divider.setAttribute("aria-label", t("preview.divider.name"));
  divider.tabIndex = 0;
  divider.hidden = true;

  // THE DEVICE FRAME, assembled once and mounted only while it is on. With the
  // frame off `pages` is a direct child of the rail exactly as it was before
  // frames existed. The frame is cosmetic: what is inside is the same painted
  // bytes, laid out in columns (EPUB) or one leaf at a time (proof).
  const bezel = document.createElement("div");
  bezel.id = "preview-frame";
  const screen = document.createElement("div");
  screen.id = "preview-screen";
  const pager = document.createElement("div");
  pager.id = "preview-pager";
  pager.setAttribute("role", "group");
  pager.setAttribute("aria-label", t("preview.frame.pager"));
  const previousPage = button("preview-page-previous", t("preview.frame.previous"));
  const nextPage = button("preview-page-next", t("preview.frame.next"));
  const pageLabel = document.createElement("span");
  pageLabel.id = "preview-page-label";
  pager.append(previousPage, pageLabel, nextPage);
  const approximate = document.createElement("p");
  approximate.id = "preview-frame-label";
  approximate.textContent = t("preview.frame.approximate");
  bezel.append(screen, pager, approximate);

  rail.append(head, toolbar, options, note, summary, styleElement, pages);
  container.append(divider, rail);
  let pageSetup: ProofPageSetup | null = null;

  let destroyed = false;
  /** What the host last told us the four options are. Null while nothing has
   *  been read, which is the only state in which a control must do nothing. */
  let style: ChapterStyle | null = null;
  let glyphs: ChapterStyleView["glyphs"] = [];
  /** Which book is being shown, or null while the rail has never been opened.
   *  Read by the render, by Refresh and by Save as, so all three act on the
   *  format the writer is looking at rather than on the one a menu item last
   *  named. */
  let showing: PreviewFormat | null = null;
  /** An answer resolving after a newer render, after a close, or after teardown
   *  must not paint: the writer would be shown a book they have left. */
  let generation = 0;
  let lifecycle = 0;
  let styleWrite: Promise<void> | null = null;

  const storage = deps.storage === undefined ? defaultStorage() : deps.storage;
  const windowWidth = deps.windowWidth ?? ((): number => window.innerWidth);
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((handle: unknown): void => clearTimeout(handle as number));
  const idleMs = deps.idleMs ?? IDLE_REFRESH_MS;

  // ---- width ---------------------------------------------------------------
  // What the writer asked for, not what is on screen: the request is clamped
  // against the window as it is now (see preview-rail-layout.ts).
  let widthPref: RailPref | null = parsePref(readDevice(storage, RAIL_WIDTH_KEY));
  let appliedWidth = RAIL_MIN_WIDTH;
  let drag: { pointerId: number; right: number } | null = null;

  function paintDivider(): void {
    const w = windowWidth();
    const full = decideSideLayout({ windowWidth: w, sideWidth: appliedWidth, navColumn: false, navKept: false }) === "full";
    divider.hidden = rail.hidden || full;
    divider.setAttribute("aria-valuemin", String(RAIL_MIN_WIDTH));
    divider.setAttribute("aria-valuemax", String(maxWidth(w)));
    divider.setAttribute("aria-valuenow", String(appliedWidth));
    const half = canSnapHalf(w) && appliedWidth === halfWidth(w);
    divider.setAttribute(
      "aria-valuetext",
      t(half ? "preview.divider.value-half" : "preview.divider.value", {
        width: formatNumber(appliedWidth),
      }),
    );
  }

  function setWidth(px: number): void {
    appliedWidth = px;
    rail.style.setProperty("--preview-rail-width", `${px}px`);
    if (!rail.hidden) reportSide("rail", px);
    paintDivider();
    relayout();
  }

  /** Re-apply the stored request to the current window. */
  function applyWidth(): void {
    setWidth(resolveWidth(widthPref, windowWidth()));
  }

  function remember(pref: RailPref): void {
    widthPref = pref;
    writeDevice(storage, RAIL_WIDTH_KEY, serializePref(pref));
  }

  function chooseWidth(px: number): void {
    const w = windowWidth();
    const next = clampWidth(px, w);
    setWidth(next);
    remember(canSnapHalf(w) && next === halfWidth(w) ? { kind: "half" } : { kind: "width", px: next });
  }

  function toggleHalf(): void {
    const w = windowWidth();
    if (!canSnapHalf(w)) return;
    if (appliedWidth === halfWidth(w)) {
      setWidth(RAIL_MIN_WIDTH);
      remember({ kind: "width", px: RAIL_MIN_WIDTH });
    } else {
      setWidth(halfWidth(w));
      remember({ kind: "half" });
    }
  }

  const onDividerKeyDown = (event: Event): void => {
    if (!(event instanceof KeyboardEvent) || isCompositionKey(event)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      toggleHalf();
      return;
    }
    const next = keyWidth(event.key, appliedWidth, event.shiftKey, windowWidth());
    if (next === null) return;
    event.preventDefault();
    chooseWidth(next);
  };

  const onDividerPointerDown = (event: Event): void => {
    if (!(event instanceof PointerEvent) || event.button !== 0 || rail.hidden) return;
    // No selection starts in the prose behind the handle, and focus stays where
    // it was: a writer who drags the divider keeps their caret, and the arrow
    // keys keep moving it. The divider is still a tab stop for keyboard users.
    event.preventDefault();
    drag = { pointerId: event.pointerId, right: rail.getBoundingClientRect().right };
    divider.dataset.dragging = "true";
    divider.setPointerCapture?.(event.pointerId);
  };

  const onDividerPointerMove = (event: Event): void => {
    if (!(event instanceof PointerEvent) || drag === null || event.pointerId !== drag.pointerId) return;
    setWidth(clampWidth(drag.right - event.clientX, windowWidth()));
  };

  const endDrag = (event: Event): void => {
    if (!(event instanceof PointerEvent) || drag === null || event.pointerId !== drag.pointerId) return;
    const right = drag.right;
    drag = null;
    delete divider.dataset.dragging;
    divider.releasePointerCapture?.(event.pointerId);
    // A cancel keeps what the last move showed; only a release can snap.
    if (event.type === "pointerup") chooseWidth(snapWidth(right - event.clientX, windowWidth()));
  };

  const onWindowResize = (): void => {
    if (rail.hidden) return;
    applyWidth();
  };

  divider.addEventListener("keydown", onDividerKeyDown);
  divider.addEventListener("pointerdown", onDividerPointerDown);
  divider.addEventListener("pointermove", onDividerPointerMove);
  divider.addEventListener("pointerup", endDrag);
  divider.addEventListener("pointercancel", endDrag);
  divider.addEventListener("dblclick", toggleHalf);

  // ---- device frame and paging --------------------------------------------
  let frameOn = readDevice(storage, RAIL_FRAME_KEY) === "1";
  let pageIndex = 0;
  let epubWindow: PreviewWindow | null = null;
  let observer: ResizeObserver | null = null;

  const framed = (): boolean => frameOn && showing !== null && !rail.hidden;

  function destroyEpubWindow(): void {
    epubWindow?.destroy();
    epubWindow = null;
  }

  // FIGURES ARE FETCHED ONCE PER KEY. Their names are content hashes, so a
  // refresh that repeats a key needs nothing again; the cache lives until the
  // rail closes, reopens or is destroyed, which is also when the book can
  // change. A load that finishes after that is dropped rather than cached.
  const figureUris = new Map<string, string>();
  const figureLoads = new Map<string, Promise<string | null>>();

  function dropFigures(): void {
    figureUris.clear();
    figureLoads.clear();
  }

  function figureLoad(key: string): Promise<string | null> {
    const pending = figureLoads.get(key);
    if (pending !== undefined) return pending;
    const owner = lifecycle;
    const load = (async (): Promise<string | null> => {
      try {
        const uri = await deps.readFigure(key);
        if (destroyed || owner !== lifecycle) return null;
        figureUris.set(key, uri);
        return uri;
      } catch (error: unknown) {
        console.error(key, error);
        return null;
      }
    })().finally(() => {
      if (figureLoads.get(key) === load) figureLoads.delete(key);
    });
    figureLoads.set(key, load);
    return load;
  }

  function pageFromScroll(): number {
    return Math.round(pages.scrollLeft / (pages.clientWidth || 1));
  }

  function leaves(): HTMLElement[] {
    return [...pages.children].filter(
      (child): child is HTMLElement => child instanceof HTMLElement && child.classList.contains("proof-leaf"),
    );
  }

  function pageTotal(): number {
    if (showing === "pdf") return Math.max(1, leaves().length);
    return pageCount(pages.scrollWidth, pages.clientWidth);
  }

  function paintToggle(control: HTMLButtonElement, on: boolean): void {
    control.setAttribute("aria-pressed", String(on));
  }

  /** Mount or unmount the frame around `pages` and bring the paging up to date. */
  function placeFrame(): void {
    const on = framed();
    bezel.dataset.device = showing === "pdf" ? "tablet" : "ereader";
    if (on && pages.parentElement !== screen) {
      screen.append(pages);
      rail.append(bezel);
    } else if (!on && pages.parentElement !== rail) {
      rail.append(pages);
      bezel.remove();
    }
    if (on) {
      pages.dataset.framed = "true";
      pages.tabIndex = 0;
      pages.setAttribute("role", "group");
      pages.setAttribute("aria-label", t(showing === "pdf" ? "preview.frame.screen-pdf" : "preview.frame.screen-epub"));
    } else {
      delete pages.dataset.framed;
      pages.removeAttribute("tabindex");
      pages.removeAttribute("role");
      pages.removeAttribute("aria-label");
    }
    relayout();
  }

  function paintPager(count: number): void {
    const empty = pages.childElementCount === 0;
    pageLabel.textContent = empty
      ? ""
      : t("preview.frame.page", { page: formatNumber(pageIndex + 1), pages: formatNumber(count) });
    previousPage.disabled = empty || pageIndex <= 0;
    nextPage.disabled = empty || pageIndex >= count - 1;
  }

  /** Re-measure after anything that can change a layout: a paint, a resize, a
   *  width change, an image arriving. */
  function relayout(): void {
    if (destroyed || rail.hidden || showing === null) return;
    if (!framed()) {
      epubWindow?.update();
      if (showing === "pdf" && pages.dataset.proof !== undefined) fit();
      return;
    }
    epubWindow?.update();
    const count = pageTotal();
    if (showing === "epub") pageIndex = pageFromScroll();
    pageIndex = clampPage(pageIndex, count);
    if (showing === "pdf") {
      leaves().forEach((leaf, index) => leaf.classList.toggle("is-current", index === pageIndex));
      fit();
    } else {
      // The columns are one page wide, so a page is one clientWidth.
      pages.scrollLeft = pageIndex * pages.clientWidth;
      epubWindow?.update();
      pageIndex = pageFromScroll();
    }
    paintPager(count);
  }

  function turn(delta: number): void {
    if (!framed()) return;
    const count = pageTotal();
    const next = clampPage(pageIndex + delta, count);
    if (next === pageIndex) return;
    pageIndex = next;
    if (showing === "epub") pages.scrollLeft = next * pages.clientWidth;
    relayout();
  }

  const onPagesKeyDown = (event: Event): void => {
    if (!(event instanceof KeyboardEvent) || isCompositionKey(event) || !framed()) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    switch (event.key) {
      case "ArrowRight":
      case "PageDown":
        event.preventDefault();
        turn(1);
        return;
      case "ArrowLeft":
      case "PageUp":
        event.preventDefault();
        turn(-1);
        return;
      case "Home":
        event.preventDefault();
        turn(-pageIndex);
        return;
      case "End":
        event.preventDefault();
        // The last document may occupy more pages than its unvisited estimate.
        if (showing === "epub") {
          epubWindow?.revealLast();
          pages.scrollLeft = (pageTotal() - 1) * pages.clientWidth;
          relayout();
        } else turn(pageTotal());
        return;
    }
  };
  pages.addEventListener("keydown", onPagesKeyDown);
  // Cover and ornament images arrive after the paint and change the page count.
  pages.addEventListener("load", relayout, true);

  function setFrame(on: boolean): void {
    const position = epubWindow?.position();
    frameOn = on;
    writeDevice(storage, RAIL_FRAME_KEY, on ? "1" : "0");
    paintToggle(frameToggle, on);
    pageIndex = 0;
    placeFrame();
    epubWindow?.resetLayout(position);
    pageIndex = pageFromScroll();
    relayout();
  }

  // ---- refresh after a pause ----------------------------------------------
  // OFF BY DEFAULT, and driven by the save scheduler's TRANSITIONS rather than
  // by any edit: the scheduler flushes about once a second while someone types
  // and announces "pending" on the first unflushed edit, so a timer armed on
  // "saved" and cleared on "pending" only ever fires after a real pause. Nothing
  // here runs per keystroke, and with the rail closed nothing runs at all.
  let autoOn = readDevice(storage, RAIL_AUTO_KEY) === "1";
  let idleTimer: unknown = null;
  /** The book has been edited since the last paint. */
  let stale = false;
  /** The scheduler's last announcement: saved, as opposed to pending or failed. */
  let saveIdle = true;

  function cancelIdle(): void {
    if (idleTimer === null) return;
    clearTimer(idleTimer);
    idleTimer = null;
  }

  function armIdle(): void {
    cancelIdle();
    idleTimer = setTimer(() => {
      idleTimer = null;
      void render();
    }, idleMs);
  }

  function setAuto(on: boolean): void {
    autoOn = on;
    writeDevice(storage, RAIL_AUTO_KEY, on ? "1" : "0");
    paintToggle(autoToggle, on);
    if (!on) cancelIdle();
    // Turned on over a book that has changed since it was painted: catch up
    // after the same pause rather than waiting for another edit.
    else if (stale && !rail.hidden && saveIdle) armIdle();
  }
  paintToggle(frameToggle, frameOn);
  paintToggle(autoToggle, autoOn);

  function updateStyleControls(): void {
    const disabled = destroyed || Boolean(rail.hidden) || style === null || styleWrite !== null;
    for (const control of options.querySelectorAll<HTMLButtonElement>("button")) control.disabled = disabled;
  }
  updateStyleControls();

  function button(id: string, label: string): HTMLButtonElement {
    const control = document.createElement("button");
    control.id = id;
    control.type = "button";
    control.textContent = label;
    return control;
  }

  /** aria-pressed on every option, never a class on the chosen one: "which of
   *  these is in effect" is what a toggle button's pressed state means, and it
   *  has to reach a screen reader. The design panel's rule. */
  function paintOptions(): void {
    if (style === null) return;
    for (const control of ornamentChoices.querySelectorAll<HTMLButtonElement>("button")) {
      const value = control.dataset.previewGlyph ?? "";
      control.setAttribute("aria-pressed", String(value === (style.glyph ?? "")));
    }
    for (const [flag, control] of flagButtons) {
      control.setAttribute("aria-pressed", String(style[flag]));
    }
    for (const control of positionGroup.querySelectorAll<HTMLButtonElement>("button")) {
      control.setAttribute(
        "aria-pressed",
        String((control.dataset.previewPosition === "above") === style.ornament_above),
      );
    }
    for (const control of sinkGroup.querySelectorAll<HTMLButtonElement>("button")) {
      control.setAttribute("aria-pressed", String(control.dataset.previewSink === style.sink));
    }
  }

  function buildOrnaments(): void {
    ornamentChoices.replaceChildren();
    // NONE FIRST and it is a real choice rather than the absence of one: what
    // an absent ornament means is "the plainest book", and a writer turning one
    // off needs somewhere to press.
    const none = document.createElement("button");
    none.type = "button";
    none.textContent = t("preview.glyph.none");
    none.dataset.previewGlyph = "";
    ornamentChoices.append(none);
    for (const glyph of glyphs) {
      const control = document.createElement("button");
      control.type = "button";
      // THE ORNAMENT IS ITS OWN LABEL, and the catalog supplies the NAME for a
      // screen reader. A row of buttons reading "Asterism" tells a writer
      // nothing about what their book will look like; a row of buttons reading
      // the ornaments tells them exactly.
      control.textContent = glyph.ornament;
      control.setAttribute("aria-label", t(`preview.glyph.${glyph.id}`));
      control.dataset.previewGlyph = glyph.id;
      ornamentChoices.append(control);
    }
  }

  /** Each count with its own noun: one page can hold several sections. */
  const bookSize = (view: { items: number; words: number }): { sections: string; words: string } => ({
    sections: plural("preview.count.sections", view.items, { count: formatNumber(view.items) }),
    words: plural("preview.count.words", view.words, { count: formatNumber(view.words) }),
  });

  /** Paint the documents the host read out of the archive. */
  function paintPreview(view: EpubPreview): void {
    const position = epubWindow?.position();
    saySummary([
      t("preview.epub.summary", bookSize(view)),
    ]);
    // THE BOOK'S OWN STYLESHEET, scoped. A stylesheet this page cannot scope is
    // SAID rather than half applied -- see `scopeStylesheet`.
    const scoped = scopeStylesheet(view.css, `#${PAGES_ID} .epub-document`);
    styleElement.textContent = scoped ?? "";
    const painted: Node[] = [];
    if (scoped === null) painted.push(line(t("preview.error.stylesheet")));
    destroyEpubWindow();
    epubWindow = createPreviewWindow(pages, view, {
      framed,
      problem: (name) => line(t("preview.error.document", { name })),
      coverAlt: () => t("preview.cover.alt"),
      figureCached: (key) => figureUris.get(key),
      figureLoad,
    });
    // NOT A PROOF. The attribute is removed rather than left, exactly as
    // `data-theme` is removed rather than set to `system`: a hook that is true
    // for the wrong surface works by accident until a rule is added for it.
    delete pages.dataset.proof;
    pages.replaceChildren(...painted, ...epubWindow.elements);
    placeFrame();
    epubWindow.restore(position);
    if (framed()) pageIndex = pageFromScroll();
    relayout();
  }

  /** Paint the leaves the printer was handed.
   *
   *  NOT XHTML. An EPUB document is XML and is parsed strictly, which is the
   *  whole of what that check buys; a proof leaf is HTML the engine itself
   *  serialised out of its own DOM, so parsing it as XML would fail on an
   *  `<img>` and report the writer's book as broken when nothing is. */
  function paintProof(view: PdfPreview): void {
    destroyEpubWindow();
    const lines: string[] = [
      t("preview.pdf.summary", {
        pages: plural("preview.count.pages", view.leaves, { count: formatNumber(view.leaves) }),
        ...bookSize(view),
      }),
    ];
    // WHAT WAS MEASURED, NOT WHAT WAS ASKED FOR. This
    // application ships no font files, and a writer whose machine lacks the
    // face "gets something else and is told nothing". They are told now.
    if (!view.font_resolved) {
      lines.push(t("preview.pdf.font-missing", { font: view.font }));
    }
    for (const [index, figure] of (view.figures ?? []).entries()) {
      if (figure.warning) lines.push(t(figure.flag ? "figure.proof-flag" : "figure.proof-warning", {
        number: formatNumber(index + 1), dpi: formatNumber(Math.floor(figure.dpi)),
      }));
    }
    // Another open gap: the gutter minimum is banded by page count, which
    // nothing knew until a book was laid out.
    const verdict = gutterVerdict(view.gutter_minimum_um, view.inner_um);
    if (verdict !== "unknown") {
      lines.push(t(`preview.pdf.gutter.${verdict}`, {
        pages: formatNumber(view.leaves),
        minimum: millimetres(view.gutter_minimum_um ?? 0),
        inner: millimetres(view.inner_um),
      }));
    }
    if (view.truncated) {
      lines.push(
        t("preview.pdf.truncated", {
          shown: formatNumber(view.pages.length),
          leaves: formatNumber(view.leaves),
        }),
      );
    }
    saySummary(lines);

    const scoped = scopeStylesheet(view.css, `#${PAGES_ID}`);
    styleElement.textContent = scoped ?? "";
    const painted: Node[] = [];
    if (scoped === null) painted.push(line(t("preview.error.stylesheet")));
    for (const leaf of view.pages) {
      const parsed = new DOMParser().parseFromString(leaf, "text/html");
      const element = parsed.body.firstElementChild;
      if (element === null) continue;
      painted.push(document.importNode(element, true));
    }
    // THE ATTRIBUTE THE STYLESHEET KEYS ON, written here rather than left to a
    // `:has()` selector: the recorded rule is to assert the attribute a unit
    // sets, because a `getComputedStyle` assertion under happy-dom is vacuous.
    pages.dataset.proof = "true";
    pages.replaceChildren(...painted);
    for (const link of pages.querySelectorAll<HTMLAnchorElement>("a[href]")) {
      link.tabIndex = -1;
      link.setAttribute("aria-disabled", "true");
    }
    placeFrame();
  }

  /** Shrink the leaves so a whole page fits the rail.
   *
   *  A LAYOUT READ, TAKEN ONCE PER PAINT. A proof leaf is 6 inches wide and the
   *  rail is not; without this the outer margin of every page -- the one a
   *  writer is checking -- is off the edge of the column. The rule itself is
   *  `scaleFor`, out in `preview.ts` where a mutation can reach it. */
  function fit(): void {
    const on = framed();
    const leaf = on ? leaves().find((candidate) => candidate.classList.contains("is-current")) : pages.firstElementChild;
    if (!(leaf instanceof HTMLElement)) return;
    // `clientWidth` INCLUDES THE PADDING and the leaf sits inside it, so
    // scaling against it makes every leaf exactly the padding too wide -- which
    // is a horizontal scrollbar under the book and the outer margin of every
    // page off the edge. Found by looking at the first capture.
    const box = window.getComputedStyle(pages);
    const inset = parseFloat(box.paddingLeft) + parseFloat(box.paddingRight);
    const width = pages.clientWidth - (Number.isFinite(inset) ? inset : 0);
    let scale = scaleFor(width, leaf.offsetWidth);
    if (on) {
      // A TABLET SHOWS THE WHOLE PAGE: the scale answers to the height as well,
      // and the leaf is centred by a translate because a transform does not
      // move the box it leaves behind.
      const height = pages.clientHeight - (Number.isFinite(inset) ? inset : 0);
      scale = Math.min(scale, scaleFor(height, leaf.offsetHeight));
      pages.style.setProperty("--proof-x", [String(Math.max(0, (pages.clientWidth - leaf.offsetWidth * scale) / 2)), "px"].join(""));
      pages.style.setProperty("--proof-y", [String(Math.max(0, (pages.clientHeight - leaf.offsetHeight * scale) / 2)), "px"].join(""));
    }
    pages.style.setProperty("--proof-scale", String(scale));
    // The height the transform stops using. Without it the rail scrolls a
    // page-sized column of blank paper after every leaf.
    pages.style.setProperty(
      "--proof-shrink",
      [String(shrinkFor(leaf.offsetHeight, scale)), "px"].join(""),
    );
  }

  function sentence(text: string): HTMLElement {
    const element = document.createElement("span");
    element.textContent = text;
    return element;
  }

  /** Put the summary's sentences on the screen AND in its accessible name.
   *
   *  `#preview-summary` is `role="status"`, and WebKitGTK maps that to an ATK
   *  STATUS BAR WHOSE CHILDREN IT PRUNES. A walk of the live application read the node as `status
   *  bar name="" text="" kids=0` while "40 sections, 2000 words." was on the
   *  screen in front of the writer: the one sentence saying what this rail is
   *  showing reached assistive technology as nothing at all. `#word-count`
   *  carries its figures in an `aria-label` for exactly this reason and says so
   *  in its own header; `banner.ts` and the timeline's status line do the same.
   *  This is that fix, and it is the third statement of one WebKitGTK fact.
   *
   *  ONE FUNCTION FOR BOTH FORMATS, so the archive's summary and the proof's
   *  cannot drift into one being readable and the other not. The name is the
   *  same words in the same order, never a second phrasing: a screen-reader
   *  user and a sighted one are looking at one sentence.
   *
   *  WHAT THIS FIXES IS THAT THE SENTENCE CAN BE READ AT ALL. A live region
   *  announces its CONTENTS changing, and the contents are the half WebKitGTK
   *  prunes; naming the node makes the figures reachable on demand and does not
   *  by itself restore the announcement. Whether an actual screen reader speaks
   *  the change on this engine is untested here and is not claimed. */
  function saySummary(sentences: readonly string[]): void {
    summary.replaceChildren(...sentences.map(sentence));
    if (sentences.length === 0) {
      // Cleared rather than left, `#word-count`'s own rule: a name left behind
      // has the rail answer with the last book's figures until the next paint.
      summary.removeAttribute("aria-label");
      return;
    }
    summary.setAttribute("aria-label", sentences.join(" "));
  }

  /** Micrometres as millimetres, for a sentence a writer reads.
   *
   *  THE ONLY ARITHMETIC ON THIS SURFACE, and it is a unit conversion rather
   *  than a measurement: `covers.ts`'s rule is that the page holds no threshold,
   *  and the threshold here arrived from the host. The design panel converts the
   *  same way and neither stores what it displayed. */
  function millimetres(um: number): string {
    return localDecimal(String(Math.round(um / 10) / 100));
  }

  function line(text: string): HTMLElement {
    const element = document.createElement("p");
    element.className = "preview-problem";
    element.textContent = text;
    return element;
  }

  /** ONE RENDER AT A TIME. A render is O(the manuscript); the generation
   *  checks below discard a stale answer but cannot stop its work, so a request
   *  made while one is running (Refresh, an option, the idle timer) only marks
   *  that another is owed, and exactly one follow-up runs after it finishes. */
  let rendering: Promise<void> | null = null;
  let renderOwed = false;

  function render(): Promise<void> {
    if (rendering !== null) {
      renderOwed = true;
      return rendering;
    }
    rendering = (async (): Promise<void> => {
      try {
        do {
          renderOwed = false;
          await renderOnce();
        } while (renderOwed && !destroyed && !rail.hidden);
      } finally {
        rendering = null;
        renderOwed = false;
      }
    })();
    return rendering;
  }

  async function renderOnce(): Promise<void> {
    if (destroyed || rail.hidden || showing === null) return;
    const wanted = showing;
    // Whatever was pending is being answered now.
    stale = false;
    cancelIdle();
    generation += 1;
    const mine = generation;
    try {
      // BOTH AWAITS INSIDE ONE TRY, and the drain first: a preview built over a
      // failed save would show the book without the writer's last sentence and
      // still be called their book.
      await deps.drain();
      // THE FORMAT IS READ BEFORE THE AWAIT AND CHECKED AFTER IT, on the
      // generation's own rule: a Refresh pressed for a proof must not paint an
      // archive because the rail was reopened as an EPUB while it ran.
      if (destroyed || rail.hidden || mine !== generation || showing !== wanted) return;
      if (wanted === "pdf") {
        const view = await deps.readProof();
        if (destroyed || mine !== generation || showing !== wanted) return;
        paintProof(view);
        return;
      }
      const view = await deps.read();
      if (destroyed || mine !== generation || showing !== wanted) return;
      paintPreview(view);
    } catch (error: unknown) {
      if (destroyed || rail.hidden || mine !== generation) return;
      // STALE AGAIN: the paint this render owed did not happen. `stale` alone
      // (no idle timer, which would retry a persistent error every pause) lets
      // turning Auto-refresh on, or the next save, try once more.
      stale = true;
      // NOT AN EMPTY RAIL. A catch that painted the no-documents state would
      // report a host that could not answer as a book with nothing in it --
      // the recorded `renderImports([])` defect.
      destroyEpubWindow();
      pages.replaceChildren();
      saySummary([]);
      relayout();
      deps.onNotice(t("preview.error.load", { error: messageOf(error) }));
    }
  }

  function commit(next: ChapterStyle): void {
    if (destroyed || rail.hidden || style === null || styleWrite !== null) return;
    const owner = lifecycle;
    const pending = (async (): Promise<void> => {
      try {
        const landed = await deps.writeStyle(next);
        if (destroyed || rail.hidden || owner !== lifecycle) return;
        style = landed;
        paintOptions();
        void render();
      } catch (error: unknown) {
        if (destroyed || rail.hidden || owner !== lifecycle) return;
        // Pressed states still describe the last acknowledged style.
        deps.onNotice(t("preview.error.style", { error: messageOf(error) }));
      }
    })().finally(() => {
      if (styleWrite === pending) styleWrite = null;
      updateStyleControls();
    });
    styleWrite = pending;
    updateStyleControls();
  }

  const onClick = (event: Event): void => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    // A LINK IN THE PREVIEW IS INERT, and this is not a nicety. The generated
    // contents is a list of anchors whose hrefs resolve inside the CONTAINER;
    // this page is served from `tauri://localhost/index.html`, so following one
    // takes the whole webview to a document that is not there and the
    // application is gone, with no way back short of relaunching it. Found by
    // looking at the first capture.
    //
    // The href is LEFT ON THE ELEMENT rather than stripped: what is painted is
    // the document as the file holds it, and rewriting its markup to make the
    // preview safe would be the preview showing something the file does not
    // say. What is suppressed is the navigation, which is the page's business
    // and not the book's.
    if (target.closest(`#${PAGES_ID} a`) !== null) {
      event.preventDefault();
      return;
    }
    if (target.closest("#preview-close") !== null) {
      close();
      deps.onDismiss();
      return;
    }
    if (target.closest("#preview-save-as") !== null) {
      if (showing !== null) deps.saveAs(showing);
      return;
    }
    if (target.closest("#preview-refresh") !== null) {
      void render();
      return;
    }
    if (target.closest("#preview-frame-toggle") !== null) {
      setFrame(!frameOn);
      return;
    }
    if (target.closest("#preview-auto-toggle") !== null) {
      setAuto(!autoOn);
      return;
    }
    if (target.closest("#preview-page-previous") !== null) {
      turn(-1);
      return;
    }
    if (target.closest("#preview-page-next") !== null) {
      turn(1);
      return;
    }
    const current = style;
    if (destroyed || rail.hidden || current === null || styleWrite !== null) return;
    const ornament = target.closest<HTMLElement>("[data-preview-glyph]");
    if (ornament !== null) {
      const value = ornament.dataset.previewGlyph ?? "";
      // Narrowed against the list the host sent, so a value that reached the
      // DOM by any other route cannot be stored. `design-panel.ts`'s rule.
      if (value !== "" && !glyphs.some((g) => g.id === value)) return;
      void commit({ ...current, glyph: value === "" ? null : value });
      return;
    }
    const position = target.closest<HTMLElement>("[data-preview-position]")?.dataset.previewPosition;
    if (position === "above" || position === "below") {
      void commit({ ...current, ornament_above: position === "above" });
      return;
    }
    const sink = target.closest<HTMLElement>("[data-preview-sink]")?.dataset.previewSink;
    if (sink !== undefined && (SINKS as readonly string[]).includes(sink)) {
      void commit({ ...current, sink: sink as ChapterStyle["sink"] });
      return;
    }
    const flag = target.closest<HTMLElement>("[data-preview-flag]")?.dataset.previewFlag;
    if (flag !== undefined && (STYLE_FLAGS as readonly string[]).includes(flag)) {
      const key = flag as StyleFlag;
      void commit({ ...current, [key]: !current[key] });
    }
  };

  const onKeyDown = (event: Event): void => {
    if (!(event instanceof KeyboardEvent) || isCompositionKey(event)) return;
    if (event.key !== "Escape") return;
    event.preventDefault();
    close();
    deps.onDismiss();
  };

  function close(): void {
    // A CLOSE BUMPS THE GENERATION, so a render still in flight cannot paint
    // into a rail the writer has already dismissed.
    generation += 1;
    lifecycle += 1;
    pageSetup?.hide();
    destroyEpubWindow();
    pages.replaceChildren();
    rail.hidden = true;
    divider.hidden = true;
    reportSide("rail", null);
    drag = null;
    stale = false;
    dropFigures();
    cancelIdle();
    window.removeEventListener("resize", onWindowResize);
    observer?.disconnect();
    style = null;
    updateStyleControls();
  }

  /** Read what the controls show, then paint the book. */
  async function settings(format: PreviewFormat, opening: number): Promise<void> {
    const setupReady = format === "pdf"
      ? (pageSetup ??= createProofPageSetup(rail, {
          readDesign: deps.readDesign,
          writeDesign: deps.writeDesign,
          refresh: render,
          onNotice: deps.onNotice,
        }, note)).show()
      : Promise.resolve();
    try {
      await setupReady;
      await styleWrite;
      if (destroyed || rail.hidden || opening !== lifecycle) return;
      const answer = await deps.readStyle();
      if (destroyed || rail.hidden || opening !== lifecycle) return;
      style = answer.style;
      glyphs = answer.glyphs;
      buildOrnaments();
      paintOptions();
      updateStyleControls();
    } catch (error: unknown) {
      if (destroyed || rail.hidden || opening !== lifecycle) return;
      deps.onNotice(t("preview.error.style", { error: messageOf(error) }));
    }
    await render();
  }

  rail.addEventListener("click", onClick);
  rail.addEventListener("keydown", onKeyDown);

  return {
    async open(format: PreviewFormat): Promise<void> {
      if (destroyed) return;
      // A REOPEN IN ANOTHER FORMAT BUMPS THE GENERATION, so a render still in
      // flight for the book the writer has left cannot paint over the one they
      // asked for.
      generation += 1;
      const opening = ++lifecycle;
      style = null;
      updateStyleControls();
      showing = format;
      if (format !== "pdf") pageSetup?.hide();
      rail.setAttribute("aria-label", t(`preview.${format}.label`));
      heading.textContent = t(`preview.${format}.label`);
      note.textContent = t(`preview.${format}.note`);
      // THE NAME GOES WITH THE SENTENCES. A reopen that emptied the summary but
      // left its accessible name would announce the PREVIOUS book's figures
      // over the one the writer just asked for.
      saySummary([]);
      destroyEpubWindow();
      dropFigures();
      pages.replaceChildren();
      styleElement.textContent = "";
      rail.hidden = false;
      stale = false;
      saveIdle = true;
      cancelIdle();
      pageIndex = 0;
      applyWidth();
      placeFrame();
      window.addEventListener("resize", onWindowResize);
      if (observer === null && typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(() => relayout());
      }
      observer?.observe(pages);
      // THE RAIL, not a control inside it: landing on an option would look like
      // a setting had been reached for.
      rail.focus();
      await settings(format, opening);
    },
    close,
    designReplaced(): void {
      if (destroyed || rail.hidden || showing === null) return;
      style = null;
      updateStyleControls();
      void settings(showing, ++lifecycle);
    },
    designChanged(): void {
      if (destroyed || rail.hidden) return;
      stale = true;
      if (saveIdle && autoOn) armIdle();
      if (showing === "pdf") void pageSetup?.show();
    },
    saving: () => styleWrite !== null || pageSetup?.saving() === true,
    async settled(): Promise<void> {
      await styleWrite;
      await pageSetup?.settled();
    },
    isOpen(): boolean {
      return !rail.hidden;
    },
    saveStateChanged(state: SaveState): void {
      if (destroyed || rail.hidden) return;
      if (state === "saved") {
        saveIdle = true;
        if (stale && autoOn) armIdle();
        return;
      }
      saveIdle = false;
      cancelIdle();
      if (state === "pending") stale = true;
    },
    sourceChanged(): void {
      if (destroyed || rail.hidden) return;
      stale = true;
      if (saveIdle && autoOn) armIdle();
    },
    format(): PreviewFormat | null {
      return rail.hidden ? null : showing;
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      lifecycle += 1;
      reportSide("rail", null);
      pageSetup?.destroy();
      dropFigures();
      cancelIdle();
      window.removeEventListener("resize", onWindowResize);
      observer?.disconnect();
      destroyEpubWindow();
      pages.removeEventListener("keydown", onPagesKeyDown);
      pages.removeEventListener("load", relayout, true);
      rail.removeEventListener("click", onClick);
      rail.removeEventListener("keydown", onKeyDown);
      container.replaceChildren();
    },
  };
}
