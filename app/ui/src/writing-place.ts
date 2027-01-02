// Where the writer stopped: put back when a book opens, and kept current while
// it is open. Kept by the host on this device, never in the book.

export interface WritingPlace {
  scene: string;
  from: number;
  to: number;
  /** The id of a selected figure or note, rather than text. */
  atom?: string;
  /** How far down the page the caret was, as a share of the page's height.
   *  Absent when the page was not shown. */
  height?: number;
}

/** Long enough that steady typing never stops for it. */
const QUIET_MS = 2000;
/** Fonts and pictures that arrive late move the text under a restored caret. */
const SETTLING_MS = 3000;
/** Where a caret goes when its height is not known. */
const UNKNOWN_HEIGHT = 1 / 3;

export interface WritingPlaceKeeper {
  /** The caret or the page may have moved. */
  changed(): void;
  /** Save now what is still waiting. Never rejects. */
  settle(): Promise<void>;
  destroy(): void;
}

export function keepWritingPlace(deps: {
  /** What was saved last time, and is still where the editor stands. */
  restored: WritingPlace | null;
  /** The scrolling page, and the text in it. */
  page: HTMLElement;
  content: HTMLElement;
  /** Scroll until the caret is this far down. False while nothing is shown. */
  showCaretAt(height: number): boolean;
  /** Null while something other than a scene is open. */
  read(): WritingPlace | null;
  save(place: WritingPlace): Promise<unknown>;
}): WritingPlaceKeeper {
  const { restored, page } = deps;
  const listening = new AbortController();
  let saved = restored === null ? "" : JSON.stringify(restored);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settling: ReturnType<typeof setTimeout> | undefined;
  let resized: ResizeObserver | undefined;
  let restoring = false;
  let shown = false;

  const finishRestoring = (): void => {
    restoring = false;
    clearTimeout(settling);
    resized?.disconnect();
  };

  const restore = (): void => {
    if (!restoring || !deps.showCaretAt(restored?.height ?? UNKNOWN_HEIGHT) || shown) return;
    shown = true;
    settling = setTimeout(finishRestoring, SETTLING_MS);
  };

  const save = async (): Promise<void> => {
    clearTimeout(timer);
    timer = undefined;
    if (restoring) return;
    const place = deps.read();
    const next = JSON.stringify(place);
    if (place === null || next === saved) return;
    saved = next;
    try {
      await deps.save(place);
    } catch {
      // The next book opens a little further from where it was left. Nothing
      // the writer made is at stake, so nothing interrupts them.
      saved = "";
    }
  };

  const changed = (): void => {
    if (restoring) return;
    clearTimeout(timer);
    timer = setTimeout(() => void save(), QUIET_MS);
  };

  page.addEventListener("scroll", changed, { signal: listening.signal, passive: true });
  if (restored !== null) {
    restoring = true;
    // The writer's own first act wins over a page that is still settling.
    for (const type of ["pointerdown", "wheel", "keydown"]) {
      document.addEventListener(type, () => { if (shown) finishRestoring(); },
        { signal: listening.signal, capture: true, passive: true });
    }
    resized = new ResizeObserver(restore);
    resized.observe(page);
    resized.observe(deps.content);
    restore();
  }

  return {
    changed,
    settle: save,
    destroy(): void {
      listening.abort();
      clearTimeout(timer);
      finishRestoring();
    },
  };
}

/** What the host answered, or null when it is no place this page can use. */
export function parseWritingPlace(value: unknown): WritingPlace | null {
  if (typeof value !== "object" || value === null) return null;
  const place = value as Partial<WritingPlace>;
  if (typeof place.scene !== "string" || typeof place.from !== "number" || typeof place.to !== "number") return null;
  return place as WritingPlace;
}
