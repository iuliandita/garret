import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { mountTimeline, type TimelineMount } from "../src/timeline-view";
import type { CastMemberRow } from "../src/cast-panel";
import type { QuickOpenItem } from "../src/quick-open";

if (typeof globalThis.document === "undefined") GlobalRegistrator.register();

/** happy-dom has no rAF; run the callback synchronously, matching
 *  recorder.test.ts's own `installImmediateRaf`. */
function installImmediateRaf(): () => void {
  const original = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb: FrameRequestCallback): number => {
    cb(0);
    return 0;
  };
  return () => {
    globalThis.requestAnimationFrame = original;
  };
}

function baseBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    kind: "timeline",
    version: 1,
    scale: { unit: "day", zero: "", calendar: null, eras: [] },
    tracks: [{ id: "t1", name: "Ines", kind: "thread", colour: 1 }],
    branches: [],
    events: [
      { id: "v1", title: "Publishes survey", at: 10, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" },
    ],
    ...overrides,
  });
}

function items(): QuickOpenItem[] {
  return [{ id: "it-1", title: "Chapter One", type: "scene" }];
}

function cast(): CastMemberRow[] {
  return [];
}


/** A DOMRect-shaped stub, happy-dom's own getBoundingClientRect gap:
 *  every rect is 0x0 by default, so tests that need a real geometry
 *  relationship (widthPx's header-vs-events-layer offset, a tick sharing
 *  an event's origin) stub the specific elements they read, cast-card.test.ts's
 *  own pattern. */
function rect(width: number, height: number, left = 0, top = 0): DOMRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

describe("mountTimeline", () => {
  let container: HTMLElement;
  let restoreRaf: () => void;

  beforeEach(() => {
    restoreRaf = installImmediateRaf();
    container = document.createElement("main");
    container.id = "editor";
    document.body.append(container);
  });

  afterEach(() => {
    restoreRaf();
    document.body.replaceChildren();
  });

  function mount(body: string, overrides: Partial<Parameters<typeof mountTimeline>[0]> = {}): {
    mount: TimelineMount;
    dirty: string[];
    opened: string[];
    notices: string[];
    dones: string[];
  } {
    const dirty: string[] = [];
    const opened: string[] = [];
    const notices: string[] = [];
    const dones: string[] = [];
    const m = mountTimeline({
      container,
      body,
      onDirty: (b) => dirty.push(b),
      openScene: (id) => opened.push(id),
      cast,
      items,
      onNotice: (msg) => notices.push(msg),
      onDone: (msg) => dones.push(msg),
      ...overrides,
    });
    return { mount: m, dirty, opened, notices, dones };
  }

  test("renders one lane per track and one button per event", () => {
    const { mount: m } = mount(baseBody());
    expect(container.querySelectorAll(".timeline-lane")).toHaveLength(1);
    expect(container.querySelectorAll(".tl-event")).toHaveLength(1);
    m.destroy();
  });

  test("a second event on the same day opens for its title, and saving returns the keyboard to it", () => {
    const { mount: m, dirty } = mount(baseBody({ events: [] }));
    const card = (): HTMLElement => document.querySelector<HTMLElement>("#timeline-card")!;
    const add = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "+ Event")!;
    for (const title of ["first", "second"]) {
      add.click();
      expect(card().hidden).toBe(false);
      const field = card().querySelector<HTMLInputElement>("input")!;
      field.value = title; field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(card().hidden).toBe(true);
      expect(document.activeElement?.matches(title === "first" ? ".tl-event" : ".tl-dot")).toBe(true);
    }
    expect((JSON.parse(dirty.at(-1)!).events as { title: string }[]).map((event) => event.title)).toEqual(["first", "second"]);
    m.destroy();
  });

  test("deleting from the card keeps the keyboard on the way", () => {
    const { mount: m, dirty } = mount(baseBody());
    container.querySelector<HTMLButtonElement>(".tl-event")!.click();
    const remove = (): HTMLButtonElement => [...document.querySelectorAll<HTMLButtonElement>("#timeline-card button")].at(-1)!;
    remove().click();
    expect(document.activeElement).toBe(remove());
    remove().click();
    expect(dirty).toHaveLength(1);
    expect(document.activeElement?.id).toBe("timeline-lanes");
    m.destroy();
  });

  test("a track that is an event's only lane is kept, and the page says why", () => {
    const { mount: m, dirty, notices } = mount(baseBody());
    container.querySelector<HTMLButtonElement>(".timeline-lane-action")!.click();
    document.querySelector<HTMLButtonElement>("#timeline-track-delete")!.click();
    expect(dirty).toEqual([]);
    expect(notices).toEqual(["1 event is only on this track. Move or delete it first."]);
    m.destroy();
  });

  test("adds and removes the timeline-open class on #editor", () => {
    const { mount: m } = mount(baseBody());
    expect(container.classList.contains("timeline-open")).toBe(true);
    m.destroy();
    expect(container.classList.contains("timeline-open")).toBe(false);
  });

  // Mutation target 6: switching away must leave NOTHING of the lanes in #editor.
  test("destroy leaves the lanes out of #editor entirely", () => {
    const { mount: m } = mount(baseBody());
    expect(container.querySelector("#timeline-view")).not.toBeNull();
    m.destroy();
    expect(container.querySelector("#timeline-view")).toBeNull();
    expect(container.querySelector(".tl-event")).toBeNull();
  });

  test("an empty tracks list shows the empty state and hides the lanes", () => {
    const { mount: m } = mount(baseBody({ tracks: [], events: [] }));
    const empty = container.querySelector<HTMLElement>("#timeline-empty");
    const lanes = container.querySelector<HTMLElement>("#timeline-lanes");
    expect(empty?.hidden).toBe(false);
    expect(lanes?.hidden).toBe(true);
    m.destroy();
  });

  // Mutation target 4: a newer body must never reach onDirty.
  test("a newer-version body renders read-only and never calls onDirty", () => {
    const body = JSON.stringify({ kind: "timeline", version: 2 });
    const { mount: m, dirty } = mount(body);
    const notice = container.querySelector<HTMLElement>("#timeline-notice");
    expect(notice?.hidden).toBe(false);
    expect(container.querySelector<HTMLElement>("#timeline-toolbar")?.hidden).toBe(true);
    // Nothing in this state offers a mutation, so the only way to prove
    // onDirty is never called is that no path here can reach it -- checked
    // by construction: the toolbar and lanes are hidden and the module holds
    // no `timeline` to mutate.
    expect(dirty).toEqual([]);
    m.destroy();
  });

  test("an invalid body renders read-only with its own sentence", () => {
    const { mount: m, dirty } = mount("not json");
    const notice = container.querySelector<HTMLElement>("#timeline-notice");
    expect(notice?.hidden).toBe(false);
    expect(dirty).toEqual([]);
    m.destroy();
  });

  test("+ Track opens a kind menu; A thread adds a thread track, calls onDirty, and clears the empty state", () => {
    const { mount: m, dirty } = mount(baseBody({ tracks: [], events: [] }));
    const addTrack = container.querySelector<HTMLButtonElement>("#timeline-empty button");
    addTrack?.click();
    const thread = document.getElementById("timeline-track-kind-thread") as HTMLButtonElement;
    expect(thread).not.toBeNull();
    thread.click();
    expect(dirty).toHaveLength(1);
    const parsed = JSON.parse(dirty[0]!);
    expect(parsed.tracks).toHaveLength(1);
    expect(parsed.tracks[0].kind).toBe("thread");
    expect(container.querySelector<HTMLElement>("#timeline-empty")?.hidden).toBe(true);
    m.destroy();
  });

  test("+ Track's A cast member opens a member picker, and choosing one adds a cast track", () => {
    const { mount: m, dirty } = mount(baseBody({ tracks: [], events: [] }), {
      cast: () => [{ id: "c1", name: "Thren" } as CastMemberRow],
    });
    const addTrack = container.querySelector<HTMLButtonElement>("#timeline-empty button");
    addTrack?.click();
    const castOption = document.getElementById("timeline-track-kind-cast") as HTMLButtonElement;
    castOption.click();
    const memberOption = document.getElementById("timeline-cast-pick-c1") as HTMLButtonElement;
    expect(memberOption).not.toBeNull();
    memberOption.click();
    expect(dirty).toHaveLength(1);
    const parsed = JSON.parse(dirty[0]!);
    expect(parsed.tracks).toHaveLength(1);
    expect(parsed.tracks[0]).toMatchObject({ kind: "cast", memberId: "c1", name: "Thren" });
    m.destroy();
  });

  test("track menus respond to arrows and Escape without changing the timeline", () => {
    const { mount: m, dirty } = mount(baseBody({ tracks: [], events: [] }), {
      cast: () => [{ id: "c1", name: "Thren" }, { id: "c2", name: "Ines" }] as CastMemberRow[],
    });
    const addTrack = container.querySelector<HTMLButtonElement>("#timeline-empty button")!;
    addTrack.click();
    const key = (value: string) => document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true }),
    );
    key("ArrowDown");
    expect(document.activeElement?.id).toBe("timeline-track-kind-cast");
    (document.activeElement as HTMLButtonElement).click();
    key("ArrowDown");
    expect(document.activeElement?.id).toBe("timeline-cast-pick-c2");
    key("ArrowUp");
    expect(document.activeElement?.id).toBe("timeline-cast-pick-c1");
    const otherSurface = document.createElement("input");
    document.body.append(otherSurface);
    otherSurface.focus();
    key("ArrowDown");
    expect(document.activeElement === otherSurface).toBe(true);
    otherSurface.remove();
    document.getElementById("timeline-cast-pick-c1")?.focus();
    key("Escape");
    expect(document.getElementById("timeline-cast-member-menu")?.hidden).toBe(true);
    expect(document.activeElement).toBe(addTrack);
    expect(dirty).toHaveLength(0);
    m.destroy();
  });

  test("double-click on a lane's empty space creates an event there", () => {
    const { mount: m, dirty } = mount(baseBody({ events: [] }));
    const layer = container.querySelector<HTMLElement>(".timeline-lane-events")!;
    layer.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, clientX: 50, clientY: 5 }));
    expect(dirty).toHaveLength(1);
    const parsed = JSON.parse(dirty[0]!);
    expect(parsed.events).toHaveLength(1);
    m.destroy();
  });

  // CAPTURE-FOUND: "Kellstide 1, year 1 after Kell" ticks overlapped
  // their neighbours at every zoom; with a calendar a tick reads month and
  // day only (the band row names the year) and ticks stand 130px apart.
  test("zooming out never zooms in once a far event is deleted", () => {
    const at = (id: string, day: number) => ({ id, title: id, at: day, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" });
    const { mount: m } = mount(baseBody({ events: [at("v1", 0), at("v2", 3_000_000)] }));
    const fitted = m.view().pxPerUnit;
    for (let i = 0; i < 2; i++) {
      const far = container.querySelector<HTMLElement>('[data-event-id="v2"]')!;
      far.focus(); far.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    }
    expect(container.querySelectorAll(".tl-event")).toHaveLength(1);
    container.querySelector<HTMLElement>("#timeline-view")!.dispatchEvent(new KeyboardEvent("keydown", { key: "-", bubbles: true }));
    expect(m.view().pxPerUnit).toBeCloseTo(fitted, 9);
    m.destroy();
  });

  test("a long timeline shows every event after Fit, with a bounded number of bands", () => {
    const calendar = { yearLabel: "Year {n}", epochYear: 1, months: [{ name: "Frost", days: 30, season: "Winter" }] };
    const at = (id: string, day: number) => ({ id, title: id, at: day, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" });
    for (const far of [3_000_000, 1e300]) {
      const { mount: m } = mount(baseBody({ scale: { unit: "day", zero: "", calendar, eras: [] }, events: [at("v1", 0), at("v2", far)] }));
      expect(container.querySelectorAll(".tl-event")).toHaveLength(2);
      const bands = container.querySelectorAll(".timeline-calendar-band-item").length;
      expect(bands).toBeGreaterThan(0);
      expect(bands).toBeLessThan(60);
      // Zooming goes on from there instead of jumping to the usual floor.
      const fitted = m.view().pxPerUnit;
      const root = container.querySelector<HTMLElement>("#timeline-view")!;
      root.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true }));
      expect(m.view().pxPerUnit / fitted).toBeCloseTo(1.15, 5);
      root.dispatchEvent(new KeyboardEvent("keydown", { key: "-", bubbles: true }));
      root.dispatchEvent(new KeyboardEvent("keydown", { key: "-", bubbles: true }));
      expect(m.view().pxPerUnit / fitted).toBeCloseTo(1, 5);
      m.destroy();
    }
  });

  test("calendar ticks read month and day, at least 130px apart", () => {
    const calendar = {
      months: Array.from({ length: 10 }, (_, i) => ({ name: `M${i + 1}`, days: 36, season: "S" })),
      yearLabel: "year {n}",
      epochYear: 1,
    };
    const { mount: m } = mount(baseBody({ scale: { unit: "day", zero: "", calendar, eras: [] }, events: [
      { id: "v1", title: "A", at: 0, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" },
      { id: "v2", title: "B", at: 600, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" },
    ] }));
    const ticks = [...container.querySelectorAll<HTMLElement>(".timeline-tick")];
    expect(ticks.length).toBeGreaterThan(2);
    for (const tick of ticks) expect(tick.querySelector("span")?.textContent).toMatch(/^M\d+ \d+$/);
    const lefts = ticks.map((tk) => Number.parseFloat(tk.style.left)).sort((a, b) => a - b);
    for (let i = 1; i < lefts.length; i++) expect(lefts[i]! - lefts[i - 1]!).toBeGreaterThanOrEqual(130);
    m.destroy();
  });

  // CAPTURE-FOUND: two point events 40px apart painted over each other.
  test("a point event's box stops short of the next item on its lane", () => {
    const { mount: m } = mount(baseBody({ events: [
      { id: "v1", title: "Longer title here", at: 100, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" },
      { id: "v2", title: "B", at: 101, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" },
    ] }));
    // Fit clamps at MAX_PX_PER_UNIT = 64, so the two sit 64px apart: over
    // collapse's minimum footprint (two boxes, not a dot), under a label's width.
    expect(m.view().pxPerUnit).toBe(64);
    const first = container.querySelector<HTMLElement>('[data-event-id="v1"]')!;
    const second = container.querySelector<HTMLElement>('[data-event-id="v2"]')!;
    expect(first.style.maxWidth).toBe("58px");
    expect(second.style.maxWidth).toBe("220px");
    m.destroy();
  });

  // RIG-FOUND: capturing on pointerdown retargeted dblclick to #timeline-lanes,
  // and a stationary double-click on empty lane space created nothing.
  test("a stationary press does not capture the pointer; a 4px move does", () => {
    const { mount: m } = mount(baseBody({ events: [] }));
    const lanesEl = container.querySelector<HTMLElement>("#timeline-lanes")!;
    const captured: number[] = [];
    lanesEl.setPointerCapture = (id: number) => { captured.push(id); };
    const layer = container.querySelector<HTMLElement>(".timeline-lane-events")!;
    const down = (x: number) => new PointerEvent("pointerdown", { bubbles: true, clientX: x, pointerId: 7 });
    const move = (x: number) => new PointerEvent("pointermove", { bubbles: true, clientX: x, pointerId: 7 });
    layer.dispatchEvent(down(50));
    layer.dispatchEvent(move(52));
    layer.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 7 }));
    expect(captured).toEqual([]);
    layer.dispatchEvent(down(50));
    layer.dispatchEvent(move(60));
    expect(captured).toEqual([7]);
    m.destroy();
  });

  test("Fit changes the view to frame the events", () => {
    const { mount: m } = mount(baseBody({ events: [
      { id: "v1", title: "A", at: 0, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" },
      { id: "v2", title: "B", at: 1000, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" },
    ] }));
    const fitted = m.view();
    const zoomInBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Zoom in")!;
    zoomInBtn.click();
    expect(m.view().pxPerUnit).not.toBe(fitted.pxPerUnit);
    const fitBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Fit")!;
    fitBtn.click();
    expect(m.view().pxPerUnit).toBeCloseTo(fitted.pxPerUnit, 6);
    m.destroy();
  });

  // BLOCKER (review): Fit measured #editor's own width, 140px wider than
  // the events layer events are actually positioned against (the
  // .timeline-lane-header beside it) -- the farthest event of a document
  // fit to a 1200px window centred at screen x=1384, off the pane.
  test("Fit frames events within the events layer's own width, not #editor's", () => {
    const { mount: m } = mount(
      baseBody({
        events: [
          { id: "v1", title: "A", at: 0, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" },
          { id: "v2", title: "B", at: 1000, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" },
        ],
      }),
    );
    container.getBoundingClientRect = () => rect(1200, 800);
    const header = container.querySelector<HTMLElement>(".timeline-lane .timeline-lane-header")!;
    header.getBoundingClientRect = () => rect(140, 44);
    const eventsLayer = container.querySelector<HTMLElement>(".timeline-lane-events")!;
    const eventsLayerWidth = 1060;
    eventsLayer.getBoundingClientRect = () => rect(eventsLayerWidth, 44);

    const fitBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Fit")!;
    fitBtn.click();

    const events = container.querySelectorAll<HTMLElement>(".tl-event");
    expect(events.length).toBeGreaterThan(0);
    for (const btn of events) {
      const left = Number.parseFloat(btn.style.left);
      expect(left).toBeGreaterThanOrEqual(0);
      expect(left).toBeLessThanOrEqual(eventsLayerWidth);
    }
    m.destroy();
  });

  test.each(["mount", "setBody"])("%s Fit measures mounted lanes and reserves the complete rightmost button", (route) => {
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (): DOMRect {
      if (this === container) return rect(1200, 800);
      if (this.isConnected && this.classList.contains("timeline-lane-header")) return rect(140, 44);
      if (this.isConnected && this.classList.contains("timeline-lane-events")) return rect(1060, 44, 140);
      return original.call(this);
    };
    try {
      const body = baseBody({ events: [
        { id: "v1", title: "Start", at: 0, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" },
        { id: "v2", title: "Rightmost event with a long label", at: 1000, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" },
      ] });
      const { mount: m, dirty } = mount(route === "mount" ? body : baseBody({ tracks: [], events: [] }));
      if (route === "setBody") m.setBody(body);
      expect(m.view().widthPx).toBe(1060);
      const last = container.querySelector<HTMLElement>('[data-event-id="v2"]')!;
      expect(Number.parseFloat(last.style.left) + Number.parseFloat(last.style.maxWidth)).toBeLessThanOrEqual(1060);
      const initialScale = m.view().pxPerUnit;
      [...container.querySelectorAll("button")].find(b => b.textContent === "Fit")!.click();
      expect(m.view().pxPerUnit).toBe(initialScale);
      expect(dirty).toEqual([]);
      m.destroy();
    } finally {
      Element.prototype.getBoundingClientRect = original;
    }
  });

  test("opening draws each event once", () => {
    const original = document.createElement;
    const made: HTMLElement[] = [];
    document.createElement = function (this: Document, tag: string) {
      const element = original.call(this, tag) as HTMLElement;
      made.push(element);
      return element;
    } as Document["createElement"];
    try {
      const { mount: m } = mount(baseBody());
      const shown = container.querySelectorAll("[data-event-id]").length;
      expect(shown).toBeGreaterThan(0);
      expect(made.filter((element) => element.dataset.eventId !== undefined)).toHaveLength(shown);
      m.destroy();
    } finally {
      document.createElement = original;
    }
  });

  // RIG-FOUND (review): the scale strip positioned ticks from the pane's
  // own x=0 while events start 140px later, so every tick sat 140px left
  // of the unit it labelled.
  test("a tick and an event at the same unit share the same x offset", () => {
    const { mount: m } = mount(baseBody({ events: [
      { id: "v1", title: "A", at: 0, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" },
    ] }));
    const spacer = container.querySelector<HTMLElement>("#timeline-scale > .timeline-lane-header");
    const header = container.querySelector<HTMLElement>(".timeline-lane .timeline-lane-header");
    expect(spacer).not.toBeNull();
    expect(header).not.toBeNull();
    // The scale's spacer and every lane's header share ONE CSS rule
    // (.timeline-lane-header), which is what keeps the ticks container's
    // x=0 aligned with the events layer's x=0 -- structurally, not by a
    // number restated in two places that could drift apart.
    expect(spacer!.className).toBe(header!.className);

    const view = m.view();
    const btn = container.querySelector<HTMLElement>(".tl-event")!;
    const expectedLeft = (0 - view.originUnit) * view.pxPerUnit;
    expect(Number.parseFloat(btn.style.left)).toBeCloseTo(expectedLeft, 5);
    m.destroy();
  });

  test("normal writing does not expose diagnostic status", () => {
    const { mount: m } = mount(baseBody());
    expect(container.querySelector("#timeline-status")).toBeNull();
    m.destroy();
  });

  test("explicit diagnostics reports zoom p95 and a visible count", () => {
    const { mount: m } = mount(baseBody(), { diagnostics: true });
    const status = container.querySelector<HTMLElement>("#timeline-status")!;
    expect(status.textContent).toMatch(/zoom p95 \d+ ms, visible \d+/);
    expect(status.getAttribute("aria-label")).toBe(status.textContent);
    m.destroy();
  });

  // MAJOR (review): onActivity used to fire once PER wheel/pointermove
  // event, racing chrome-fade.ts's own wake-on-mousemove listener (which
  // fires in the same dispatch and would immediately undo the arm). The
  // view now debounces: nothing fires until the pointer has been still
  // inside the lanes for POINTER_STILL_DEBOUNCE_MS.
  test("a pointer move debounces into one onActivity call after stillness, not one per event", () => {
    jest.useFakeTimers();
    try {
      let stillCalls = 0;
      const { mount: m } = mount(baseBody(), { onActivity: () => stillCalls++ });
      const lanesEl = container.querySelector<HTMLElement>("#timeline-lanes")!;
      const wheel = () =>
        lanesEl.dispatchEvent(
          new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 10, clientX: 10, clientY: 10 }),
        );
      wheel();
      wheel();
      wheel();
      expect(stillCalls).toBe(0);
      jest.advanceTimersByTime(299);
      expect(stillCalls).toBe(0);
      jest.advanceTimersByTime(1);
      expect(stillCalls).toBe(1);
      m.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  test("Delete arms on the first press and deletes on the second", () => {
    const { mount: m, dirty } = mount(baseBody());
    const btn = container.querySelector<HTMLButtonElement>(".tl-event")!;
    btn.focus();
    const root = container.querySelector<HTMLElement>("#timeline-view")!;
    root.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    expect(dirty).toEqual([]); // armed, not deleted
    expect(container.querySelector(".tl-event[data-armed]")).not.toBeNull();
    root.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    expect(dirty).toHaveLength(1);
    expect(JSON.parse(dirty[0]!).events).toHaveLength(0);
    m.destroy();
  });

  test("holding Delete removes nothing more", () => {
    const at = (id: string, day: number): Record<string, unknown> =>
      ({ id, title: id, at: day, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" });
    const { mount: m, dirty } = mount(baseBody({ events: [at("v1", 0), at("v2", 50), at("v3", 100)] }));
    container.querySelector<HTMLButtonElement>(".tl-event")!.focus();
    const press = (repeat: boolean): void =>
      void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, repeat }));
    press(false);
    for (let i = 0; i < 5; i++) press(true);
    expect(dirty).toEqual([]);
    press(false);
    for (let i = 0; i < 5; i++) press(true);
    expect(JSON.parse(dirty.at(-1)!).events).toHaveLength(2);
    expect(container.querySelector(".tl-event[data-armed]")).toBeNull();
    m.destroy();
  });

  test("clicking another event saves the edited one and opens the other as it is now", () => {
    const at = (id: string, day: number): Record<string, unknown> =>
      ({ id, title: id, at: day, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" });
    const { mount: m, dirty } = mount(baseBody({ events: [at("v1", 0), at("v2", 100)] }));
    const button = (id: string): HTMLButtonElement => container.querySelector(`.tl-event[data-event-id=${id}]`)!;
    const card = document.getElementById("timeline-card")!;
    const edit = (): void => [...card.querySelectorAll("button")].find((b) => b.textContent === "Edit")!.click();
    button("v1").click();
    edit();
    card.querySelector("textarea")!.value = "typed";
    button("v2").click();
    expect(JSON.parse(dirty.at(-1)!).events[0].note).toBe("typed");
    expect(card.querySelector("h2")!.textContent).toBe("v2");
    edit();
    card.querySelector("textarea")!.value = "second";
    button("v2").click();
    expect(card.textContent).toContain("second");
    m.destroy();
  });

  test("nothing else changes under a form that cannot be saved", () => {
    const { mount: m, dirty } = mount(baseBody());
    container.querySelector<HTMLButtonElement>(".tl-event")!.click();
    const card = document.getElementById("timeline-card")!;
    [...card.querySelectorAll("button")].find((b) => b.textContent === "Edit")!.click();
    card.querySelector("textarea")!.value = "typed";
    const box = card.querySelector<HTMLInputElement>("[data-track-id]")!;
    box.checked = false;
    const addTrack = [...container.querySelectorAll("button")].find((b) => b.textContent === "+ Event")!;
    addTrack.click();
    expect(dirty).toEqual([]);
    expect(card.querySelector("textarea")!.value).toBe("typed");
    box.checked = true;
    expect(m.commit()).toBe(true);
    expect(JSON.parse(dirty.at(-1)!).events[0].note).toBe("typed");
    m.destroy();
  });

  test("an open form closes when the timeline is locked", () => {
    const { mount: m } = mount(baseBody());
    container.querySelector<HTMLButtonElement>(".tl-event")!.click();
    const card = document.getElementById("timeline-card")!;
    expect(card.hidden).toBe(false);
    m.setEditable(false);
    expect(card.hidden).toBe(true);
    m.destroy();
  });

  test("a stored day past the safe range still paints", () => {
    const { mount: m } = mount(baseBody({ events: [
      { id: "v1", title: "far", at: 1e18, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" },
    ] }));
    expect(container.querySelectorAll(".tl-event")).toHaveLength(1);
    m.destroy();
  });

  test("deleting the last event returns focus to the programmatically focusable lanes", () => {
    const { mount: m } = mount(baseBody());
    container.querySelector<HTMLButtonElement>(".tl-event")!.focus();
    const root = container.querySelector<HTMLElement>("#timeline-view")!;
    for (let i = 0; i < 2; i++) root.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    expect(container.querySelectorAll(".tl-event, .tl-dot")).toHaveLength(0);
    expect(container.querySelector<HTMLElement>("#timeline-lanes")!.tabIndex).toBe(-1);
    expect(document.activeElement?.id).toBe("timeline-lanes");
    m.destroy();
  });

  // Mutation target 5: Delete must not delete on the first press.
  test("a single Delete press never removes the event", () => {
    const { mount: m, dirty } = mount(baseBody());
    const btn = container.querySelector<HTMLButtonElement>(".tl-event")!;
    btn.focus();
    const root = container.querySelector<HTMLElement>("#timeline-view")!;
    root.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    expect(dirty).toEqual([]);
    m.destroy();
  });

  test("an event deleted or undone takes its open card along", () => {
    const { mount: m, dirty } = mount(baseBody({ events: [] }));
    const root = container.querySelector<HTMLElement>("#timeline-view")!;
    const create = (): void => { container.querySelector<HTMLElement>(".timeline-lane-events")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, clientX: 50, clientY: 5 })); };
    const card = document.getElementById("timeline-card")!;
    for (const remove of [
      () => { root.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true })); },
      () => {
        for (let i = 0; i < 2; i++) {
          const event = container.querySelector<HTMLElement>(".tl-event")!;
          event.focus(); event.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
        }
      },
    ]) {
      create(); expect(card.hidden).toBe(false);
      remove();
      expect([JSON.parse(dirty.at(-1)!).events, card.hidden]).toEqual([[], true]);
    }
    m.destroy();
  });

  test("a new event under a deleted one's id is not already agreed to", () => {
    const { mount: m, dirty } = mount(baseBody({ events: [] }));
    const root = container.querySelector<HTMLElement>("#timeline-view")!;
    const create = (): void => { container.querySelector<HTMLElement>(".timeline-lane-events")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, clientX: 50, clientY: 5 })); };
    const press = (): void => {
      const event = container.querySelector<HTMLElement>(".tl-event")!;
      event.focus(); event.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    };
    create(); press();
    root.dispatchEvent(new KeyboardEvent("keydown", { key: "+", bubbles: true }));
    container.querySelector<HTMLElement>(".timeline-lane-events")!.focus();
    const buttons = (): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>("#timeline-card button")];
    container.querySelector<HTMLElement>(".tl-event")!.click();
    for (let i = 0; i < 2; i++) buttons().find((b) => b.textContent === (i === 0 ? "Delete" : "Delete for good?"))!.click();
    expect(JSON.parse(dirty.at(-1)!).events).toEqual([]);
    create(); press();
    expect(JSON.parse(dirty.at(-1)!).events).toHaveLength(1);
    m.destroy();
  });

  test("Ctrl+Z undoes the last mutation and Ctrl+Shift+Z redoes it", () => {
    const { mount: m, dirty } = mount(baseBody({ tracks: [], events: [] }));
    const addTrack = container.querySelector<HTMLButtonElement>("#timeline-empty button")!;
    addTrack.click();
    (document.getElementById("timeline-track-kind-thread") as HTMLButtonElement).click();
    expect(JSON.parse(dirty[dirty.length - 1]!).tracks).toHaveLength(1);
    const root = container.querySelector<HTMLElement>("#timeline-view")!;
    root.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }));
    expect(JSON.parse(dirty[dirty.length - 1]!).tracks).toHaveLength(0);
    root.dispatchEvent(new KeyboardEvent("keydown", { key: "Z", ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(JSON.parse(dirty[dirty.length - 1]!).tracks).toHaveLength(1);
    m.destroy();
  });

  test("an operation lock refuses floating scale commits and undo without losing the undo entry", () => {
    let allowed = true;
    const { mount: m, dirty } = mount(baseBody({ tracks: [], events: [] }), { canEdit: () => allowed });
    try {
      container.querySelector<HTMLButtonElement>("#timeline-empty button")!.click();
      (document.getElementById("timeline-track-kind-thread") as HTMLButtonElement).click();
      expect(dirty.length).toBe(1);
      const editScale = container.querySelector<HTMLButtonElement>("#timeline-toolbar button")!;
      editScale.click();
      const input = document.querySelector<HTMLInputElement>("#timeline-scale-panel input")!;
      input.value = "hour"; input.dispatchEvent(new Event("input"));
      const save = document.querySelector<HTMLButtonElement>(".timeline-scale-buttons button")!;
      allowed = false; save.click();
      const root = container.querySelector<HTMLElement>("#timeline-view")!;
      root.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }));
      expect(dirty.length).toBe(1);
      expect(container.querySelector("#timeline-scale-label")?.textContent).toBe("Scale: day");
      allowed = true;
      root.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }));
      expect(JSON.parse(dirty.at(-1)!).tracks.length).toBe(0);
    } finally { m.destroy(); }
  });

  test("an edited scale is unsaved work, and committing it saves it", () => {
    const { mount: m, dirty } = mount(baseBody());
    try {
      container.querySelector<HTMLButtonElement>("#timeline-toolbar button")!.click();
      expect([m.hasUnsaved(), m.commit()]).toEqual([false, true]);
      const input = document.querySelector<HTMLInputElement>("#timeline-scale-panel input")!;
      input.value = "hour"; input.dispatchEvent(new Event("input"));
      expect([m.hasUnsaved(), dirty.length]).toEqual([true, 0]);
      expect([m.commit(), m.hasUnsaved(), JSON.parse(dirty.at(-1)!).scale.unit]).toEqual([true, false, "hour"]);
    } finally { m.destroy(); }
  });

  test("Edit scale again keeps a form that could not be saved", () => {
    const { mount: m, dirty } = mount(baseBody());
    try {
      const edit = container.querySelector<HTMLButtonElement>("#timeline-toolbar button")!;
      const unit = () => document.querySelector<HTMLInputElement>("#timeline-scale-panel input")!;
      edit.click();
      unit().value = "hour"; unit().dispatchEvent(new Event("input"));
      document.getElementById("timeline-scale-calendar-toggle")!.click();
      edit.click();
      expect([unit().value, m.hasUnsaved(), dirty.length]).toEqual(["hour", true, 0]);
      document.getElementById("timeline-scale-calendar-toggle")!.click();
      edit.click();
      expect([unit().value, m.hasUnsaved(), dirty.length]).toEqual(["hour", false, 1]);
    } finally { m.destroy(); }
  });

  test("a readable timeline put in place of a newer one takes its warning away", () => {
    const { mount: m } = mount(baseBody({ version: 99 }));
    try {
      const notice = container.querySelector<HTMLElement>("#timeline-notice")!;
      const toolbar = container.querySelector<HTMLElement>("#timeline-toolbar")!;
      expect([notice.hidden, toolbar.hidden]).toEqual([false, true]);
      m.setBody(baseBody());
      expect([notice.hidden, toolbar.hidden, container.querySelectorAll(".tl-event").length]).toEqual([true, false, 1]);
    } finally { m.destroy(); }
  });

  test("the arrows pass over a track with nothing on it", () => {
    const track = (id: string) => ({ id, name: id, kind: "thread", colour: 1 });
    const event = (id: string, on: string) => ({ id, title: id, at: 10, until: null, tracks: [on], branch: null, scene: null, cast: [], note: "" });
    const { mount: m } = mount(baseBody({ tracks: ["t1", "t2", "t3", "t4"].map(track), events: [event("v1", "t1"), event("v2", "t4")] }));
    try {
      const root = container.querySelector<HTMLElement>("#timeline-view")!;
      const at = () => document.activeElement!.outerHTML;
      const go = (key: string) => root.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      container.querySelector<HTMLButtonElement>(".tl-event")!.focus();
      const first = at();
      go("ArrowDown");
      const second = at();
      expect(second).toContain("v2");
      go("ArrowDown");
      expect(at()).toBe(second);
      go("ArrowUp");
      expect(at()).toBe(first);
    } finally { m.destroy(); }
  });

  test("replacing a timeline retires the old body's undo and floating forms", () => {
    const { mount: m, dirty } = mount(baseBody({ tracks: [], events: [] }));
    try {
      container.querySelector<HTMLButtonElement>("#timeline-empty button")!.click();
      (document.getElementById("timeline-track-kind-thread") as HTMLButtonElement).click();
      container.querySelector<HTMLButtonElement>("#timeline-toolbar button")!.click();
      const scale = document.getElementById("timeline-scale-panel")!;
      expect(scale.hidden).toBe(false);
      m.setBody(baseBody());
      expect(scale.hidden).toBe(true);
      const count = dirty.length;
      container.querySelector<HTMLElement>("#timeline-view")!.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }));
      expect(dirty.length).toBe(count);
      expect(container.querySelectorAll(".tl-event").length).toBe(1);
    } finally { m.destroy(); }
  });

  test("setBody re-parses and repaints from a fresh body", () => {
    const { mount: m } = mount(baseBody());
    expect(container.querySelectorAll(".tl-event")).toHaveLength(1);
    m.setBody(baseBody({ events: [] }));
    expect(container.querySelectorAll(".tl-event")).toHaveLength(0);
    m.destroy();
  });

  test("opening the card over an event and pressing Open scene calls openScene", () => {
    const { mount: m, opened } = mount(
      baseBody({
        events: [
          { id: "v1", title: "A", at: 10, until: null, tracks: ["t1"], branch: null, scene: "it-1", cast: [], note: "" },
        ],
      }),
    );
    const btn = container.querySelector<HTMLButtonElement>(".tl-event")!;
    btn.click();
    const card = document.getElementById("timeline-card")!;
    expect(card.hidden).toBe(false);
    const openSceneBtn = [...card.querySelectorAll("button")].find((b) => b.textContent === "Open scene")!;
    openSceneBtn.click();
    expect(opened).toEqual(["it-1"]);
    m.destroy();
  });

  describe("branch keyboard navigation", () => {
    function branchKeyboardBody(): string {
      const event = (id: string, at: number, tracks: string[], branch: string | null) => ({
        id, title: id, at, until: null, tracks, branch, scene: null, cast: [], note: "",
      });
      return baseBody({
        tracks: [
          { id: "t1", name: "First", kind: "thread", colour: 1 },
          { id: "t2", name: "Second", kind: "thread", colour: 2 },
        ],
        branches: [
          { id: "b1", name: "One", forkAt: 0, forkTrack: "t1", writing: false },
          { id: "b2", name: "Two", forkAt: 0, forkTrack: "t1", writing: false },
        ],
        events: [event("main", 0, ["t1"], null), event("main2", 1000, ["t2"], null),
          event("meeting", 200, ["t1", "t2"], "b1"), event("next", 400, ["t1"], "b1"),
          event("other", 200, ["t1", "t2"], "b2")],
      });
    }

    function press(key: string): void {
      container.querySelector<HTMLElement>("#timeline-view")!
        .dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    }

    function button(eventId: string, trackId: string, branchId: string): HTMLButtonElement {
      return [...container.querySelectorAll<HTMLButtonElement>(".tl-event")].find((el) =>
        el.dataset.eventId === eventId && el.dataset.trackId === trackId && el.dataset.branchId === branchId)!;
    }

    test("main and every branch retain their own Tab entry while arrows stay inside the group", () => {
      const { mount: m, dirty } = mount(branchKeyboardBody());
      const entries = () => [...container.querySelectorAll<HTMLButtonElement>(".tl-event, .tl-dot")]
        .filter((el) => el.tabIndex === 0).map((el) => el.dataset.branchId).sort();
      expect(entries()).toEqual(["", "b1", "b2"]);
      button("meeting", "t1", "b1").focus();
      press("ArrowRight");
      expect((document.activeElement as HTMLElement).dataset.eventId).toBe("next");
      press("ArrowDown");
      expect((document.activeElement as HTMLElement).dataset.eventId).toBe("meeting");
      expect((document.activeElement as HTMLElement).dataset.trackId).toBe("t2");
      press("ArrowDown");
      expect((document.activeElement as HTMLElement).dataset.branchId).toBe("b1");
      expect(entries()).toEqual(["", "b1", "b2"]);
      button("main", "t1", "").focus();
      press("ArrowDown");
      expect((document.activeElement as HTMLElement).dataset.eventId).toBe("main2");
      expect(dirty).toEqual([]);
      m.destroy();
    });

    test("Enter anchors a meeting card to the focused track copy", () => {
      const { mount: m } = mount(branchKeyboardBody());
      let firstReads = 0;
      let secondReads = 0;
      button("meeting", "t1", "b1").getBoundingClientRect = () => { firstReads++; return rect(100, 30); };
      const second = button("meeting", "t2", "b1");
      second.getBoundingClientRect = () => { secondReads++; return rect(100, 30, 200, 300); };
      second.focus();
      press("Enter");
      expect(secondReads).toBeGreaterThan(0);
      expect(firstReads).toBe(0);
      expect(document.getElementById("timeline-card")?.hidden).toBe(false);
      m.destroy();
    });

    test("delete arming, disarming, repaint and removal preserve the branch and track copy", () => {
      const { mount: m, dirty } = mount(branchKeyboardBody());
      button("meeting", "t2", "b1").focus();
      press("Delete");
      expect((document.activeElement as HTMLElement).dataset.trackId).toBe("t2");
      expect((document.activeElement as HTMLElement).dataset.branchId).toBe("b1");
      press("ArrowUp");
      expect((document.activeElement as HTMLElement).dataset.trackId).toBe("t1");
      press("+");
      expect((document.activeElement as HTMLElement).dataset.eventId).toBe("meeting");
      expect((document.activeElement as HTMLElement).dataset.branchId).toBe("b1");
      press("Delete");
      press("Delete");
      expect((document.activeElement as HTMLElement).dataset.eventId).toBe("next");
      expect((document.activeElement as HTMLElement).dataset.branchId).toBe("b1");
      expect(JSON.parse(dirty.at(-1)!).branches.map((b: { writing: boolean }) => b.writing)).toEqual([false, false]);
      m.destroy();
    });

    test("zooming an event into a dot preserves its branch and track focus", () => {
      const { mount: m, dirty } = mount(branchKeyboardBody());
      button("next", "t1", "b1").focus();
      for (let i = 0; i < 16; i++) press("-");
      const active = document.activeElement as HTMLElement;
      expect(active.classList.contains("tl-dot")).toBe(true);
      expect(active.dataset.eventIds?.split(",")).toContain("next");
      expect(active.dataset.branchId).toBe("b1");
      expect(active.dataset.trackId).toBe("t1");
      press("ArrowDown");
      expect((document.activeElement as HTMLElement).dataset.branchId).toBe("b1");
      expect((document.activeElement as HTMLElement).dataset.trackId).toBe("t2");
      expect(dirty).toEqual([]);
      m.destroy();
    });

    test("collapsed branch dots get a Tab entry and keep focus in the same track when separated", () => {
      const body = JSON.parse(branchKeyboardBody());
      body.events.find((e: { id: string }) => e.id === "main2").at = 100000;
      body.events.find((e: { id: string }) => e.id === "next").at = 201;
      const { mount: m } = mount(JSON.stringify(body));
      const dot = [...container.querySelectorAll<HTMLButtonElement>(".tl-dot")]
        .find((el) => el.dataset.branchId === "b1")!;
      expect(dot.tabIndex).toBe(0);
      expect(dot.dataset.trackId).toBe("t1");
      dot.closest<HTMLElement>(".timeline-lane-events")!.getBoundingClientRect = () => rect(800, 32);
      const anchor = dot.closest<HTMLElement>(".tl-dot-anchor")!;
      anchor.getBoundingClientRect = () => rect(20, 20, Number.parseFloat(anchor.style.left), 12);
      dot.focus();
      press("Enter");
      expect((document.activeElement as HTMLElement).dataset.branchId).toBe("b1");
      expect((document.activeElement as HTMLElement).dataset.trackId).toBe("t1");
      expect((document.activeElement as HTMLElement).dataset.eventId).toBe("meeting");
      const first = button("meeting", "t1", "b1");
      const second = button("next", "t1", "b1");
      expect(Math.floor(Number.parseFloat(second.style.left))
        - Math.ceil(Number.parseFloat(first.style.left) + Number.parseFloat(first.style.maxWidth))).toBeGreaterThanOrEqual(4);
      m.destroy();
    });
  });

  // ------------------------------------------------------- branches

  describe("branches", () => {
    function branchBody(): string {
      return JSON.stringify({
        kind: "timeline",
        version: 1,
        scale: { unit: "day", zero: "", calendar: null, eras: [] },
        tracks: [
          { id: "t1", name: "Ines", kind: "thread", colour: 1 },
          { id: "t2", name: "Danse", kind: "thread", colour: 2 },
        ],
        branches: [{ id: "b1", name: "Danse wins", forkAt: 100, forkTrack: "t2", writing: false }],
        events: [
          { id: "v1", title: "Main after", at: 150, until: null, tracks: ["t2"], branch: null, scene: null, cast: [], note: "" },
          { id: "v2", title: "Branch event", at: 200, until: null, tracks: ["t2"], branch: "b1", scene: null, cast: [], note: "" },
        ],
      });
    }

    // NIT (review): the dialog carried no aria-labelledby to its own heading.
    test("+ Branch opens a dialog labelled by its own heading", () => {
      const { mount: m } = mount(branchBody());
      const addBranch = [...container.querySelectorAll<HTMLButtonElement>("#timeline-toolbar button")].find(
        (b) => b.textContent === "+ Branch",
      )!;
      addBranch.click();
      const dialog = document.getElementById("timeline-branch-form")!;
      const labelId = dialog.getAttribute("aria-labelledby");
      expect(labelId).not.toBeNull();
      expect(document.getElementById(labelId!)?.tagName).toBe("H2");
      m.destroy();
    });

    test("a branch is not forked at a day that is not a whole number", () => {
      const { mount: m, dirty } = mount(branchBody());
      [...container.querySelectorAll<HTMLButtonElement>("#timeline-toolbar button")].find((b) => b.textContent === "+ Branch")!.click();
      const dialog = document.getElementById("timeline-branch-form")!;
      const at = dialog.querySelector<HTMLInputElement>("input[type=number]")!;
      const create = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Create")!;
      at.value = "3.5";
      create.click();
      expect([dialog.hidden, dirty.length]).toEqual([false, 0]);
      at.value = "3";
      create.click();
      expect([dialog.hidden, JSON.parse(dirty[0]!).branches.at(-1).forkAt]).toEqual([true, 3]);
      m.destroy();
    });

    test("draws a lane group under the main lanes with the header sentence", () => {
      const { mount: m } = mount(branchBody());
      const group = container.querySelector(".timeline-branch-group");
      expect(group).not.toBeNull();
      expect(group?.querySelector(".timeline-branch-header")?.textContent).toContain("Danse wins");
      m.destroy();
    });

    // Mutation target 7's own case at the view layer: the swap must be
    // provable through the SERIALIZED body, not merely the DOM.
    test("'Make this the one I am writing' sets writing on the body, exclusively", () => {
      const { mount: m, dirty } = mount(branchBody());
      const writeBtn = [...container.querySelectorAll<HTMLButtonElement>(".timeline-branch-header button")].find(
        (b) => b.textContent === "Make this the one I am writing",
      )!;
      writeBtn.click();
      expect(dirty).toHaveLength(1);
      const parsed = JSON.parse(dirty[0]!);
      expect(parsed.branches).toHaveLength(1);
      expect(parsed.branches[0].writing).toBe(true);
      expect(document.activeElement?.id).toBe("timeline-lanes");
      m.destroy();
    });

    test("Delete branch is armed on the first press and deletes its events on the second", () => {
      const { mount: m, dirty, dones } = mount(branchBody());
      const deleteBtn = () =>
        [...container.querySelectorAll<HTMLButtonElement>(".timeline-branch-header button")].find(
          (b) => b.textContent === "Delete branch" || b.textContent === "Delete for good?",
        )!;
      deleteBtn().click();
      expect(dirty).toEqual([]);
      expect(deleteBtn().textContent).toBe("Delete for good?");
      // MINOR (review): the count is announced on the ARMING press too, not
      // only after the writer has already agreed.
      expect(dones).toEqual(["Deletes 1 event with it."]);
      deleteBtn().click();
      expect(dirty).toHaveLength(1);
      const parsed = JSON.parse(dirty[0]!);
      expect(parsed.branches).toHaveLength(0);
      expect(parsed.events.find((e: { id: string }) => e.id === "v2")).toBeUndefined();
      expect(parsed.events.find((e: { id: string }) => e.id === "v1")).toBeDefined();
      expect(dones).toEqual(["Deletes 1 event with it.", "Deletes 1 event with it."]);
      m.destroy();
    });

    test("a branch that changed since the first press is announced again", () => {
      const { mount: m, dirty, dones } = mount(branchBody());
      const armed = (): HTMLButtonElement => container.querySelector<HTMLButtonElement>(".timeline-branch-delete")!;
      armed().click();
      container.querySelector<HTMLElement>(".timeline-branch-group .timeline-lane-events")!
        .dispatchEvent(new MouseEvent("dblclick", { bubbles: true, clientX: 50, clientY: 5 }));
      const before = dirty.length;
      armed().click();
      expect([dirty.length, dones.at(-1)]).toEqual([before, "Deletes 2 events with it."]);
      armed().click();
      expect(JSON.parse(dirty.at(-1)!).branches).toEqual([]);
      m.destroy();
    });

    test("another event in place of the announced one is announced again", () => {
      const { mount: m, dirty } = mount(branchBody());
      const armed = (): HTMLButtonElement => container.querySelector<HTMLButtonElement>(".timeline-branch-delete")!;
      armed().click();
      container.querySelector<HTMLElement>('[data-event-id="v2"]')!.click();
      for (const label of ["Delete", "Delete for good?"]) [...document.querySelectorAll<HTMLButtonElement>("#timeline-card button")].find((b) => b.textContent === label)!.click();
      container.querySelector<HTMLElement>(".timeline-branch-group .timeline-lane-events")!
        .dispatchEvent(new MouseEvent("dblclick", { bubbles: true, clientX: 50, clientY: 5 }));
      expect(JSON.parse(dirty.at(-1)!).events.map((e: { id: string }) => e.id)).toEqual(["v1", "v2"]);
      armed().click();
      expect(JSON.parse(dirty.at(-1)!).branches).toHaveLength(1);
      m.destroy();
    });

    test("a body put in place asks again before anything in it is deleted", () => {
      const { mount: m, dirty } = mount(branchBody());
      const armed = (): HTMLButtonElement => container.querySelector<HTMLButtonElement>(".timeline-branch-delete")!;
      armed().click();
      expect(document.activeElement).toBe(armed());
      const event = container.querySelector<HTMLButtonElement>('[data-event-id="v1"]')!;
      event.focus(); event.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
      m.setBody(branchBody());
      expect(armed().textContent).toBe("Delete branch");
      expect(container.querySelector("[data-armed]")).toBeNull();
      armed().click();
      const again = container.querySelector<HTMLButtonElement>('[data-event-id="v1"]')!;
      again.focus(); again.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
      expect(dirty).toEqual([]);
      armed().click();
      expect(dirty).toHaveLength(1);
      expect(document.activeElement?.id).toBe("timeline-lanes");
      m.destroy();
    });

    test("the card's branch select moves an event between main and a branch", () => {
      const { mount: m, dirty } = mount(branchBody());
      const btn = [...container.querySelectorAll<HTMLButtonElement>(".tl-event")].find((b) => b.textContent === "Main after")!;
      btn.click();
      const card = document.getElementById("timeline-card")!;
      const editBtn = [...card.querySelectorAll("button")].find((b) => b.textContent === "Edit")!;
      editBtn.click();
      const select = card.querySelector<HTMLSelectElement>("select")!;
      // The main-line option carries the empty string; a real branch's id
      // otherwise (design section 2's own "exactly one of {main, branches}").
      const branchOption = [...select.options].find((o) => o.textContent === "Danse wins")!;
      select.value = branchOption.value;
      const saveBtn = [...card.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
      saveBtn.click();
      const parsed = JSON.parse(dirty[dirty.length - 1]!);
      expect(parsed.events.find((e: { id: string }) => e.id === "v1").branch).toBe("b1");
      m.destroy();
    });

    // BLOCKER (review): double-click inside a branch group's own lane must
    // create the event on the REAL track (never the composite "b1:t2" a
    // first draft used, which no lane owns and `laneAssignment` drops
    // silently) and with `branch` set to that group.
    test("double-click inside a branch group's lane creates an event with the real track and that branch", () => {
      const { mount: m, dirty } = mount(branchBody());
      const groupLayer = container.querySelector<HTMLElement>(".timeline-branch-group .timeline-lane-events")!;
      groupLayer.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, clientX: 50, clientY: 5 }));
      expect(dirty).toHaveLength(1);
      const parsed = JSON.parse(dirty[0]!);
      const created = parsed.events.find((e: { title: string }) => e.title === "Untitled event");
      expect(created).toBeDefined();
      expect(created.branch).toBe("b1");
      expect(created.tracks).toEqual(["t2"]);
      m.destroy();
    });
  });

  // ---------------------------------------------------- cast tracks

  describe("cast tracks", () => {
    function castTrackBody(): string {
      return JSON.stringify({
        kind: "timeline",
        version: 1,
        scale: { unit: "day", zero: "", calendar: null, eras: [] },
        tracks: [{ id: "t1", name: "Thren", kind: "cast", memberId: "c1", colour: 1 }],
        branches: [],
        events: [],
      });
    }

    test("a cast track's header reads the member's name LIVE from deps.cast()", () => {
      const { mount: m } = mount(castTrackBody(), { cast: () => [{ id: "c1", name: "Thren" } as CastMemberRow] });
      const header = container.querySelector(".timeline-lane .timeline-lane-header");
      expect(header?.textContent).toBe("Thren");
      m.destroy();
    });

    test("the card and the branch header call a cast track by the member's name now", () => {
      const body = JSON.parse(castTrackBody()) as Record<string, unknown>;
      body.branches = [{ id: "b1", name: "What if", forkAt: 0, forkTrack: "t1", writing: false }];
      body.events = [{ id: "v1", title: "Landing", at: 0, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" }];
      const { mount: m } = mount(JSON.stringify(body), { cast: () => [{ id: "c1", name: "Threnody" } as CastMemberRow] });
      expect(container.querySelector(".timeline-branch-header span")?.textContent).toContain("Threnody");
      container.querySelector<HTMLButtonElement>('[data-event-id="v1"]')!.click();
      const card = document.getElementById("timeline-card")!;
      expect(card.textContent).toContain("Threnody");
      [...card.querySelectorAll("button")].find((button) => button.textContent === "Edit")!.click();
      expect(card.querySelector("[data-track-id='t1']")!.parentElement!.textContent).toBe("Threnody");
      m.destroy();
    });

    // Mutation target 5: a cast track with a gone member is deleted on paint.
    test("a cast track whose member is gone keeps its lane, in muted ink, and is not deleted", () => {
      const { mount: m } = mount(castTrackBody(), { cast: () => [] });
      const lanes = container.querySelectorAll(".timeline-lane");
      expect(lanes).toHaveLength(1);
      expect(lanes[0]?.classList.contains("timeline-lane-gone")).toBe(true);
      expect(lanes[0]?.querySelector(".timeline-lane-header")?.textContent).toBe("(gone from the cast)");
      m.destroy();
    });
  });

  // ------------------------------------------------------- track rename

  describe("track rename", () => {
    test("rename typing keeps zoom and undo keys native without changing the timeline", async () => {
      const { mount: m, dirty } = mount(baseBody());
      try {
        const rename = () => {
          container.querySelector<HTMLElement>(".timeline-lane .timeline-lane-header")!
            .dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
          return container.querySelector<HTMLInputElement>(".timeline-lane-rename")!;
        };
        const first = rename();
        await Promise.resolve();
        first.value = "Renamed";
        first.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        expect(dirty).toHaveLength(1);
        const input = rename();
        await Promise.resolve();
        input.value = "Draft + 0 - =";
        const before = m.view();
        for (const chord of [
          { key: "-" }, { key: "=" }, { key: "+" }, { key: "0" },
          { key: "z", ctrlKey: true }, { key: "Z", ctrlKey: true, shiftKey: true },
          { key: "z", metaKey: true }, { key: "Z", metaKey: true, shiftKey: true },
        ]) {
          const event = new KeyboardEvent("keydown", { ...chord, bubbles: true, cancelable: true });
          input.dispatchEvent(event);
          expect(event.defaultPrevented).toBe(false);
          expect(m.view()).toEqual(before);
          expect(document.activeElement?.className).toBe("timeline-lane-rename");
          expect(input.value).toBe("Draft + 0 - =");
          expect(dirty).toHaveLength(1);
        }
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        const root = container.querySelector<HTMLElement>("#timeline-view")!;
        const zoom = new KeyboardEvent("keydown", { key: "-", bubbles: true, cancelable: true });
        root.dispatchEvent(zoom);
        expect(zoom.defaultPrevented).toBe(true);
        expect(m.view().pxPerUnit).toBeLessThan(before.pxPerUnit);
        root.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true }));
        expect(dirty).toHaveLength(2);
        expect(JSON.parse(dirty[1]!).tracks[0].name).toBe("Ines");
      } finally {
        m.destroy();
      }
    });

    test("a name being typed outlives a scroll, a zoom and a drag inside the field", async () => {
      const { mount: m, dirty } = mount(baseBody());
      const field = (): HTMLInputElement => container.querySelector<HTMLInputElement>(".timeline-lane-rename")!;
      const painted = (): Promise<unknown> => new Promise((resolve) => requestAnimationFrame(resolve));
      const root = container.querySelector<HTMLElement>("#timeline-view")!;
      try {
        container.querySelector<HTMLElement>(".timeline-lane .timeline-lane-header")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
        await Promise.resolve();
        field().value = "The harbour"; field().setSelectionRange(3, 5);
        // A browser blurs a field that leaves the page, and may forget its selection.
        const lanes = field().closest<HTMLElement>(".timeline-lane")!.parentElement!;
        const clear = lanes.replaceChildren.bind(lanes);
        lanes.replaceChildren = (...nodes) => {
          const input = field();
          input?.dispatchEvent(new FocusEvent("blur"));
          input?.setSelectionRange(0, 0);
          clear(...nodes);
        };
        for (const ctrlKey of [false, true]) {
          root.dispatchEvent(new WheelEvent("wheel", { deltaY: 40, ctrlKey, bubbles: true, cancelable: true }));
          await painted();
          expect([field().value, field().selectionStart, field().selectionEnd, document.activeElement === field()]).toEqual(["The harbour", 3, 5, true]);
        }
        const before = m.view();
        field().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 10 }));
        field().dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 90 }));
        field().dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 90 }));
        expect(m.view()).toEqual(before);
        expect(dirty).toEqual([]);
        field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        expect(JSON.parse(dirty.at(-1)!).tracks[0].name).toBe("The harbour");
        // The next rename starts from the stored name.
        container.querySelector<HTMLElement>(".timeline-lane .timeline-lane-header")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
        expect(field().value).toBe("The harbour");
        field().value = "No"; field().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        container.querySelector<HTMLElement>(".timeline-lane .timeline-lane-header")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
        expect(field().value).toBe("The harbour");
      } finally { m.destroy(); }
    });

    test("double-click on a thread track's header opens an inline field; Enter commits", () => {
      const { mount: m, dirty } = mount(baseBody());
      const header = container.querySelector<HTMLElement>(".timeline-lane .timeline-lane-header")!;
      header.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      const input = container.querySelector<HTMLInputElement>(".timeline-lane-rename")!;
      expect(input).not.toBeNull();
      input.value = "The harbour";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(dirty).toHaveLength(1);
      const parsed = JSON.parse(dirty[0]!);
      expect(parsed.tracks[0].name).toBe("The harbour");
      m.destroy();
    });

    test.each(["Enter", "Escape"])("%s from a focused rename returns to the recreated track button", async (key) => {
      const { mount: m, dirty } = mount(baseBody({ tracks: [
        { id: "t1", name: "Ines", kind: "thread", colour: 1 },
        { id: "t2", name: "Mira", kind: "thread", colour: 2 },
      ] }));
      const selector = '.timeline-lane[data-track-id="t2"] .timeline-lane-action';
      try {
        container.querySelector<HTMLButtonElement>(selector)!.click();
        document.getElementById("timeline-track-rename")!.click();
        await Promise.resolve();
        const input = container.querySelector<HTMLInputElement>(".timeline-lane-rename")!;
        expect(document.activeElement === input).toBe(true);
        input.value = "Harbour";
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        input.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
        expect(container.querySelector(".timeline-lane-rename") === null).toBe(true);
        const button = container.querySelector<HTMLButtonElement>(selector)!;
        expect(document.activeElement === button).toBe(true);
        expect(button.getAttribute("aria-label")).toBe(key === "Enter" ? "Harbour" : "Mira");
        expect(dirty).toHaveLength(key === "Enter" ? 1 : 0);
      } finally {
        m.destroy();
      }
    });

    test("committing a rename by blur preserves focus on the next control", async () => {
      const { mount: m, dirty } = mount(baseBody());
      try {
        container.querySelector<HTMLButtonElement>(".timeline-lane-action")!.click();
        document.getElementById("timeline-track-rename")!.click();
        await Promise.resolve();
        const input = container.querySelector<HTMLInputElement>(".timeline-lane-rename")!;
        input.value = "Harbour";
        const next = container.querySelector<HTMLButtonElement>("#timeline-toolbar button")!;
        next.focus();
        expect(document.activeElement === next).toBe(true);
        expect(container.querySelector(".timeline-lane-rename") === null).toBe(true);
        expect(dirty).toHaveLength(1);
        expect(JSON.parse(dirty[0]!).tracks[0].name).toBe("Harbour");
      } finally {
        m.destroy();
      }
    });

    test.each([
      '.timeline-lane[data-track-id="t2"] .timeline-lane-action',
      '.tl-event[data-event-id="v1"]',
    ])("committing a rename by blur keeps %s focused after repaint", async (selector) => {
      const { mount: m, dirty } = mount(baseBody({ tracks: [
        { id: "t1", name: "Ines", kind: "thread", colour: 1 },
        { id: "t2", name: "Mira", kind: "thread", colour: 2 },
      ] }));
      try {
        container.querySelector<HTMLButtonElement>('.timeline-lane[data-track-id="t1"] .timeline-lane-action')!.click();
        document.getElementById("timeline-track-rename")!.click();
        await Promise.resolve();
        const input = container.querySelector<HTMLInputElement>(".timeline-lane-rename")!;
        input.value = "Harbour";
        const next = container.querySelector<HTMLButtonElement>(selector)!;
        next.focus();
        await Promise.resolve();
        expect(next.isConnected).toBe(false);
        expect(document.activeElement === container.querySelector(selector)).toBe(true);
        expect(dirty).toHaveLength(1);
      } finally {
        m.destroy();
      }
    });

    // Mutation target 8: a track rename with an empty name is accepted.
    test("an empty name is refused and the field keeps the old one", () => {
      const { mount: m, dirty } = mount(baseBody());
      const header = container.querySelector<HTMLElement>(".timeline-lane .timeline-lane-header")!;
      header.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      const input = container.querySelector<HTMLInputElement>(".timeline-lane-rename")!;
      input.value = "   ";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(dirty).toEqual([]);
      expect(container.querySelector(".timeline-lane .timeline-lane-header")?.textContent).toBe("Ines");
      m.destroy();
    });

    test("Escape cancels the rename without calling onDirty", () => {
      const { mount: m, dirty } = mount(baseBody());
      const header = container.querySelector<HTMLElement>(".timeline-lane .timeline-lane-header")!;
      header.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      const input = container.querySelector<HTMLInputElement>(".timeline-lane-rename")!;
      input.value = "Something else";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(dirty).toEqual([]);
      expect(container.querySelector(".timeline-lane .timeline-lane-header")?.textContent).toBe("Ines");
      m.destroy();
    });

    test("a lane header is a keyboard-reachable button with the track's name", () => {
      const { mount: m } = mount(baseBody());
      const header = container.querySelector<HTMLElement>(".timeline-lane .timeline-lane-header")!;
      const button = header.querySelector<HTMLButtonElement>("button")!;
      expect(button instanceof HTMLButtonElement).toBe(true);
      expect(button.type).toBe("button");
      expect(button.tabIndex).toBe(0);
      expect(button.getAttribute("aria-label")).toBe("Ines");
      expect(button.getAttribute("aria-haspopup")).toBe("menu");
      expect(button.getAttribute("aria-expanded")).toBe("false");
      expect(header.getAttribute("role")).toBeNull();
      expect(header.hasAttribute("tabindex")).toBe(false);
      m.destroy();
    });

    test("clicking a lane button opens and anchors its track menu without changing the timeline", () => {
      const { mount: m, dirty } = mount(baseBody());
      const header = container.querySelector<HTMLElement>(".timeline-lane .timeline-lane-header")!;
      header.getBoundingClientRect = () => rect(140, 44, 20, 50);
      header.querySelector<HTMLButtonElement>("button")!.click();
      const menu = document.getElementById("timeline-track-context-menu")!;
      expect(menu.hidden).toBe(false);
      expect(menu.style.left).toBe("20px");
      expect(menu.style.top).toBe("94px");
      expect(document.activeElement?.id).toBe("timeline-track-rename");
      expect(header.querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
      expect(dirty).toEqual([]);
      m.destroy();
    });

    test.each(["Enter", " "])("%s at the lane button keeps native activation available", (key) => {
      const { mount: m } = mount(baseBody());
      const button = container.querySelector<HTMLButtonElement>(".timeline-lane-action")!;
      button.focus();
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      button.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(document.activeElement === button).toBe(true);
      expect(document.getElementById("timeline-card")!.hidden).toBe(true);
      // happy-dom does not synthesize native keyboard clicks.
      button.click();
      expect(document.getElementById("timeline-track-context-menu")!.hidden).toBe(false);
      m.destroy();
    });

    test("a full double-click sequence closes the click menu and opens a separate rename field", async () => {
      const { mount: m, dirty } = mount(baseBody());
      const button = container.querySelector<HTMLButtonElement>(".timeline-lane-action")!;
      button.click();
      expect(document.getElementById("timeline-track-context-menu")!.hidden).toBe(false);
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
      button.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
      await Promise.resolve();
      const input = container.querySelector<HTMLInputElement>(".timeline-lane-rename")!;
      expect(input !== null).toBe(true);
      expect(input.closest("button") === null).toBe(true);
      expect(document.activeElement === input).toBe(true);
      expect(document.getElementById("timeline-track-context-menu")!.hidden).toBe(true);
      input.value = "Harbour";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(dirty).toHaveLength(1);
      expect(JSON.parse(dirty[0]!).tracks[0].name).toBe("Harbour");
      m.destroy();
    });

    test("Escape from the track menu returns focus to its lane button", () => {
      const { mount: m } = mount(baseBody());
      const button = container.querySelector<HTMLButtonElement>(".timeline-lane-action")!;
      button.click();
      const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      document.activeElement!.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(document.getElementById("timeline-track-context-menu")!.hidden).toBe(true);
      expect(document.activeElement === button).toBe(true);
      expect(button.getAttribute("aria-expanded")).toBe("false");
      m.destroy();
    });

    test("a cast lane button opens relink rather than rename, including by right-click", () => {
      const body = baseBody({ tracks: [{ id: "t1", name: "Thren", kind: "cast", memberId: "c1", colour: 1 }] });
      const { mount: m } = mount(body, { cast: () => [{ id: "c1", name: "Thren" } as CastMemberRow] });
      const button = container.querySelector<HTMLButtonElement>(".timeline-lane-action")!;
      button.click();
      expect(document.getElementById("timeline-track-relink") !== null).toBe(true);
      expect(document.getElementById("timeline-track-rename") === null).toBe(true);
      const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 60 });
      button.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      const menu = document.getElementById("timeline-track-context-menu")!;
      expect(menu.style.left).toBe("40px");
      expect(menu.style.top).toBe("60px");
      expect(document.activeElement?.id).toBe("timeline-track-relink");
      m.destroy();
    });

    test("the ContextMenu key at a focused header opens the same menu as a right-click", () => {
      const { mount: m } = mount(baseBody());
      const header = container.querySelector<HTMLElement>(".timeline-lane .timeline-lane-header")!;
      const button = header.querySelector<HTMLButtonElement>("button")!;
      button.focus();
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "ContextMenu", bubbles: true }));
      expect(document.getElementById("timeline-track-rename")).not.toBeNull();
      m.destroy();
    });

    test("Shift+F10 at a focused header opens the same menu", () => {
      const { mount: m } = mount(baseBody());
      const header = container.querySelector<HTMLElement>(".timeline-lane .timeline-lane-header")!;
      const button = header.querySelector<HTMLButtonElement>("button")!;
      button.focus();
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true }));
      expect(document.getElementById("timeline-track-rename")).not.toBeNull();
      m.destroy();
    });

    test("the inline rename field carries an accessible name", () => {
      const { mount: m } = mount(baseBody());
      const header = container.querySelector<HTMLElement>(".timeline-lane .timeline-lane-header")!;
      header.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      const input = container.querySelector<HTMLInputElement>(".timeline-lane-rename")!;
      expect(input.getAttribute("aria-label")).toBe("Rename…");
      m.destroy();
    });

    // MINOR (review): a blur that fires AFTER Escape's own render() removed
    // the input must not still commit -- proven by dispatching blur by
    // hand, since happy-dom (unlike some real engines) does not fire it on
    // node removal by itself.
    test("a blur dispatched after Escape does not commit the discarded text", () => {
      const { mount: m, dirty } = mount(baseBody());
      const header = container.querySelector<HTMLElement>(".timeline-lane .timeline-lane-header")!;
      header.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      const input = container.querySelector<HTMLInputElement>(".timeline-lane-rename")!;
      input.value = "Discarded";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      // The SAME input node, dispatched at by hand: a real blur after
      // Escape's render() would target a DIFFERENT (detached) node in a
      // browser, but the flag this guards must not depend on that.
      input.dispatchEvent(new FocusEvent("blur"));
      expect(dirty).toEqual([]);
      expect(container.querySelector(".timeline-lane .timeline-lane-header")?.textContent).toBe("Ines");
      m.destroy();
    });

    test("a cast track's header is not renamable on double-click", () => {
      const body = JSON.stringify({
        kind: "timeline",
        version: 1,
        scale: { unit: "day", zero: "", calendar: null, eras: [] },
        tracks: [{ id: "t1", name: "Thren", kind: "cast", memberId: "c1", colour: 1 }],
        branches: [],
        events: [],
      });
      const { mount: m } = mount(body, { cast: () => [{ id: "c1", name: "Thren" } as CastMemberRow] });
      const header = container.querySelector<HTMLElement>(".timeline-lane .timeline-lane-header")!;
      header.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      expect(container.querySelector(".timeline-lane-rename")).toBeNull();
      m.destroy();
    });
  });

  // --------------------------------------------------------------- drag

  describe("drag", () => {
    function dragBody(): string {
      return JSON.stringify({
        kind: "timeline",
        version: 1,
        scale: { unit: "day", zero: "", calendar: null, eras: [] },
        tracks: [
          { id: "t1", name: "Ines", kind: "thread", colour: 1 },
          { id: "t2", name: "Danse", kind: "thread", colour: 2 },
        ],
        branches: [],
        events: [
          { id: "v1", title: "Meeting", at: 10, until: null, tracks: ["t1", "t2"], branch: null, scene: null, cast: [], note: "" },
        ],
      });
    }

    function stubCapture(el: HTMLElement): number[] {
      const captured: number[] = [];
      (el as unknown as { setPointerCapture: (id: number) => void }).setPointerCapture = (id: number) => {
        captured.push(id);
      };
      (el as unknown as { releasePointerCapture: (id: number) => void }).releasePointerCapture = () => {};
      return captured;
    }

    // Mutation target 4: drag commits without an undo entry.
    test("a drag past the threshold commits ONE undo entry that restores the full prior track list", () => {
      const { mount: m, dirty } = mount(dragBody());
      const btn = [...container.querySelectorAll<HTMLButtonElement>(".tl-event")][0]!;
      stubCapture(btn);
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 0, clientY: 0, pointerId: 1 }));
      btn.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 300, clientY: 0, pointerId: 1 }));
      btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
      expect(dirty).toHaveLength(1);
      const dragged = JSON.parse(dirty[0]!);
      const ev = dragged.events.find((e: { id: string }) => e.id === "v1");
      expect(ev.at).not.toBe(10);
      // Same lane: dragging along its own row must never touch `tracks`.
      expect(ev.tracks).toEqual(["t1", "t2"]);

      // Undo restores BOTH the day and the full track list.
      const root = container.querySelector<HTMLElement>("#timeline-view")!;
      root.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }));
      const undone = JSON.parse(dirty[dirty.length - 1]!);
      const undoneEv = undone.events.find((e: { id: string }) => e.id === "v1");
      expect(undoneEv.at).toBe(10);
      expect(undoneEv.tracks).toEqual(["t1", "t2"]);
      m.destroy();
    });

    test("a drag moves the event as its open form has it", () => {
      const body = JSON.parse(dragBody());
      body.events[0].until = 12;
      const { mount: m, dirty } = mount(JSON.stringify(body));
      const btn = container.querySelector<HTMLButtonElement>(".tl-event")!;
      btn.click();
      const card = document.getElementById("timeline-card")!;
      [...card.querySelectorAll("button")].find((b) => b.textContent === "Edit")!.click();
      const until = [...card.querySelectorAll<HTMLInputElement>("input")].find((input) => input.value === "12")!;
      until.value = "20";
      stubCapture(btn);
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 0, clientY: 0, pointerId: 1 }));
      btn.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 300, clientY: 0, pointerId: 1 }));
      btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
      const ev = JSON.parse(dirty.at(-1)!).events[0];
      expect(ev.at).not.toBe(10);
      expect(ev.until - ev.at).toBe(10);
      m.destroy();
    });

    // MAJOR (review): the move/up listeners must live on `lanes`, not the
    // button, so a pointer that leaves the small pill before the 4px
    // threshold (no capture yet) still reaches them.
    test("pointerdown on the button, pointermove and pointerup on lanes, still commits", () => {
      const { mount: m, dirty } = mount(dragBody());
      const btn = [...container.querySelectorAll<HTMLButtonElement>(".tl-event")][0]!;
      stubCapture(btn);
      const lanesEl = container.querySelector<HTMLElement>("#timeline-lanes")!;
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 0, clientY: 0, pointerId: 1 }));
      lanesEl.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 300, clientY: 0, pointerId: 1 }));
      lanesEl.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
      expect(dirty).toHaveLength(1);
      m.destroy();
    });

    test("a click without movement never calls onDirty", () => {
      const { mount: m, dirty } = mount(dragBody());
      const btn = [...container.querySelectorAll<HTMLButtonElement>(".tl-event")][0]!;
      stubCapture(btn);
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 0, clientY: 0, pointerId: 1 }));
      btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
      expect(dirty).toEqual([]);
      m.destroy();
    });

    // RIG-FOUND: a 100px drag pressed at the box's centre moved the event
    // 140px, because `at` snapped to the pointer's absolute position.
    test("a drag moves the event by the pointer's delta, not to its position", () => {
      const { mount: m, dirty } = mount(dragBody());
      const btn = [...container.querySelectorAll<HTMLButtonElement>(".tl-event")][0]!;
      stubCapture(btn);
      const pxPerUnit = m.view().pxPerUnit;
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 500, clientY: 0, pointerId: 1 }));
      btn.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 500 + 40 * pxPerUnit, clientY: 0, pointerId: 1 }));
      btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
      const ev = JSON.parse(dirty[0]!).events.find((e: { id: string }) => e.id === "v1");
      expect(ev.at).toBe(50);
      m.destroy();
    });

    test("dragging an event with an end moves both dates in one undo entry", () => {
      const body = JSON.parse(dragBody());
      body.events[0].until = 12;
      const { mount: m, dirty } = mount(JSON.stringify(body));
      const btn = container.querySelector<HTMLButtonElement>(".tl-event")!;
      stubCapture(btn);
      const x = 500 + 5 * m.view().pxPerUnit;
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 500, clientY: 0, pointerId: 1 }));
      btn.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: x, clientY: 0, pointerId: 1 }));
      btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
      const dates = () => { const ev = JSON.parse(dirty.at(-1)!).events[0]; return [ev.at, ev.until]; };
      expect(dates()).toEqual([15, 17]);
      container.querySelector<HTMLElement>("#timeline-view")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }));
      expect(dates()).toEqual([10, 12]);
      m.destroy();
    });

    test("events at the same moment are offered by their dot", () => {
      const body = JSON.parse(dragBody());
      body.events[0].tracks = ["t1"];
      body.events.push({ ...body.events[0], id: "v2", title: "Storm" });
      const { mount: m } = mount(JSON.stringify(body));
      const before = m.view().pxPerUnit;
      const dot = container.querySelector<HTMLButtonElement>(".tl-dot")!;
      const menu = document.getElementById("timeline-dot-menu")!;
      dot.focus();
      dot.click();
      expect(m.view().pxPerUnit).toBe(before);
      expect([...menu.querySelectorAll("button")].map((item) => item.textContent)).toEqual(["Meeting", "Storm"]);
      expect(menu.contains(document.activeElement)).toBe(true);
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      expect(menu.hidden).toBe(true);
      expect(document.activeElement).toBe(dot);
      dot.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      menu.querySelectorAll("button")[1]!.click();
      const card = container.querySelector<HTMLElement>(".timeline-card") ?? document.querySelector<HTMLElement>("#timeline-card");
      expect(card?.hidden).toBe(false);
      expect(card?.textContent).toContain("Storm");
      m.destroy();
      expect(document.getElementById("timeline-dot-menu")).toBeNull();
    });

    // RIG-FOUND: the flag that swallows the browser's click after a drag
    // stayed set when that click never came (the commit re-rendered the
    // lanes), and the next real press on ANOTHER event opened no card.
    test("a drag whose synthetic click never arrives does not swallow the next real click", async () => {
      const { mount: m } = mount(dragBody());
      const btn = [...container.querySelectorAll<HTMLButtonElement>(".tl-event")][0]!;
      stubCapture(btn);
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 0, clientY: 0, pointerId: 1 }));
      btn.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 300, clientY: 0, pointerId: 1 }));
      btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
      await new Promise((r) => setTimeout(r, 0));
      const fresh = [...container.querySelectorAll<HTMLButtonElement>(".tl-event")][0]!;
      fresh.click();
      expect(document.getElementById("timeline-card")?.hidden).toBe(false);
      m.destroy();
    });

    test("Escape during a drag cancels it without calling onDirty", () => {
      const { mount: m, dirty } = mount(dragBody());
      const btn = [...container.querySelectorAll<HTMLButtonElement>(".tl-event")][0]!;
      stubCapture(btn);
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 0, clientY: 0, pointerId: 1 }));
      btn.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 20, clientY: 0, pointerId: 1 }));
      const root = container.querySelector<HTMLElement>("#timeline-view")!;
      root.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(dirty).toEqual([]);
      m.destroy();
    });

    // BLOCKER (review): a drag INTO a branch group's own lane must set
    // `branch`, and a drag OUT of one back onto the main lanes must clear
    // it -- both independent of whether the track itself changed.
    describe("across a branch group", () => {
      function branchDragBody(mainEventBranch: string | null): string {
        return JSON.stringify({
          kind: "timeline",
          version: 1,
          scale: { unit: "day", zero: "", calendar: null, eras: [] },
          tracks: [{ id: "t1", name: "Ines", kind: "thread", colour: 1 }],
          branches: [{ id: "b1", name: "B", forkAt: 0, forkTrack: "t1", writing: false }],
          events: [
            {
              id: "v1",
              title: "Moves",
              at: 10,
              until: null,
              tracks: ["t1"],
              branch: mainEventBranch,
              scene: null,
              cast: [],
              note: "",
            },
          ],
        });
      }

      test("dragging a main-line event down into the branch's lane sets `branch`", () => {
        const { mount: m, dirty } = mount(branchDragBody(null));
        const laneRows = [...container.querySelectorAll<HTMLElement>(".timeline-lane")];
        // Main t1 first (main lanes render before branch groups), the
        // branch's own t1 lane second.
        laneRows[0]!.getBoundingClientRect = () => rect(800, 44, 0, 0);
        laneRows[1]!.getBoundingClientRect = () => rect(800, 44, 0, 100);
        const btn = container.querySelector<HTMLButtonElement>(".tl-event")!;
        stubCapture(btn);
        btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 0, clientY: 10, pointerId: 1 }));
        // Past the branch lane's own top, well past the 4px threshold.
        btn.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 0, clientY: 110, pointerId: 1 }));
        btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientY: 110, pointerId: 1 }));
        expect(dirty).toHaveLength(1);
        const ev = JSON.parse(dirty[0]!).events.find((e: { id: string }) => e.id === "v1");
        expect(ev.branch).toBe("b1");
        m.destroy();
      });

      // With a branch being written, the two show each other's events after the fork.
      test.each([[null, 110, 10, "b1"], ["b1", 10, 110, null]] as const)("dragging across the writing branch changes the event's line (%s)", (from, startY, endY, to) => {
        const parsed = JSON.parse(branchDragBody(from)) as { branches: { writing: boolean }[] };
        parsed.branches[0]!.writing = true;
        const { mount: m, dirty } = mount(JSON.stringify(parsed));
        const laneRows = [...container.querySelectorAll<HTMLElement>(".timeline-lane")];
        laneRows[0]!.getBoundingClientRect = () => rect(800, 44, 0, 0);
        laneRows[1]!.getBoundingClientRect = () => rect(800, 44, 0, 100);
        const btn = container.querySelector<HTMLButtonElement>(".tl-event")!;
        stubCapture(btn);
        btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 0, clientY: startY, pointerId: 1 }));
        btn.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 0, clientY: endY, pointerId: 1 }));
        btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientY: endY, pointerId: 1 }));
        expect(dirty).toHaveLength(1);
        expect(JSON.parse(dirty[0]!).events[0].branch).toBe(to);
        m.destroy();
      });

      test("an event of the writing branch keeps it while it moves between main lanes", () => {
        const parsed = JSON.parse(branchDragBody("b1")) as { branches: { writing: boolean }[]; tracks: unknown[] };
        parsed.branches[0]!.writing = true;
        parsed.tracks.push({ id: "t2", name: "Danse", kind: "thread", colour: 2 });
        const { mount: m, dirty } = mount(JSON.stringify(parsed));
        const laneRows = [...container.querySelectorAll<HTMLElement>(".timeline-lane")];
        laneRows.forEach((row, at) => { row.getBoundingClientRect = () => rect(800, 44, 0, at * 100); });
        const btn = laneRows[0]!.querySelector<HTMLButtonElement>(".tl-event")!;
        stubCapture(btn);
        btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 0, clientY: 10, pointerId: 1 }));
        btn.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 0, clientY: 110, pointerId: 1 }));
        btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientY: 110, pointerId: 1 }));
        expect(JSON.parse(dirty.at(-1)!).events[0]).toMatchObject({ tracks: ["t2"], branch: "b1" });
        m.destroy();
      });

      test("an event added to a shared lane after the fork belongs to the writing branch", () => {
        const parsed = JSON.parse(branchDragBody(null)) as { branches: { writing: boolean }[] };
        parsed.branches[0]!.writing = true;
        const { mount: m, dirty } = mount(JSON.stringify(parsed));
        [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "+ Event")!.click();
        expect(JSON.parse(dirty.at(-1)!).events[1].branch).toBe("b1");
        m.destroy();
      });

      test("dragging a branch event up onto the main lane clears `branch`", () => {
        const { mount: m, dirty } = mount(branchDragBody("b1"));
        const laneRows = [...container.querySelectorAll<HTMLElement>(".timeline-lane")];
        laneRows[0]!.getBoundingClientRect = () => rect(800, 44, 0, 0);
        laneRows[1]!.getBoundingClientRect = () => rect(800, 44, 0, 100);
        const btn = container.querySelector<HTMLButtonElement>(".tl-event")!;
        stubCapture(btn);
        btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 0, clientY: 110, pointerId: 1 }));
        btn.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 0, clientY: 10, pointerId: 1 }));
        btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientY: 10, pointerId: 1 }));
        expect(dirty).toHaveLength(1);
        const ev = JSON.parse(dirty[0]!).events.find((e: { id: string }) => e.id === "v1");
        expect(ev.branch).toBeNull();
        m.destroy();
      });
    });

    test("a drag confined to its own lane never touches `branch`", () => {
      const { mount: m, dirty } = mount(dragBody());
      const btn = [...container.querySelectorAll<HTMLButtonElement>(".tl-event")][0]!;
      stubCapture(btn);
      btn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 0, clientY: 0, pointerId: 1 }));
      btn.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 30, clientY: 0, pointerId: 1 }));
      btn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
      const ev = JSON.parse(dirty[0]!).events.find((e: { id: string }) => e.id === "v1");
      expect(ev.branch).toBeNull();
      m.destroy();
    });
  });

  // ------------------------------------------------------ collapsed dots

  describe("collapsed dots", () => {
    function crowdedBody(): string {
      return JSON.stringify({
        kind: "timeline",
        version: 1,
        scale: { unit: "day", zero: "", calendar: null, eras: [] },
        tracks: [{ id: "t1", name: "Ines", kind: "thread", colour: 1 }],
        branches: [],
        events: [
          { id: "v1", title: "A", at: 100, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" },
          { id: "v2", title: "B", at: 101, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" },
          // FAR AWAY, on the same lane: forces Fit's own pxPerUnit down so
          // far that v1 and v2 (one unit apart) land well under the minimum
          // collapse gap -- fitting to v1/v2 alone would instead SPREAD
          // them (a tiny span fills the whole pane), which is what made
          // this fixture's first draft never produce a dot at all.
          { id: "v3", title: "Anchor", at: 100000, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" },
        ],
      });
    }

    test("points closer than a complete button footprint remain collapsed", () => {
      const { mount: m, dirty } = mount(crowdedBody());
      const root = container.querySelector<HTMLElement>("#timeline-view")!;
      // Keep the crowded pair under the pointer while zooming into the old
      // 24px threshold, but below the 28px button plus its gap and rounding.
      for (let i = 0; i < 64 && m.view().pxPerUnit < 28; i++) {
        const pointerPx = (100 - m.view().originUnit) * m.view().pxPerUnit;
        const wheel = new WheelEvent("wheel", { deltaY: -1, bubbles: true, cancelable: true });
        // happy-dom's WheelEvent omits inherited mouse/modifier fields.
        Object.defineProperties(wheel, { ctrlKey: { value: true }, clientX: { value: pointerPx } });
        root.dispatchEvent(wheel);
      }
      expect(m.view().pxPerUnit).toBeGreaterThan(24);
      expect(m.view().pxPerUnit).toBeLessThan(34);
      const dot = container.querySelector<HTMLButtonElement>(".tl-dot")!;
      expect(dot !== null).toBe(true);
      expect(dot.dataset.eventIds?.split(",")).toEqual(["v1", "v2"]);
      expect(dirty).toEqual([]);
      m.destroy();
    });

    test("two events under the gap collapse into one dot with a tooltip anchor", () => {
      const { mount: m } = mount(crowdedBody());
      const dot = container.querySelector<HTMLButtonElement>(".tl-dot");
      expect(dot).not.toBeNull();
      expect(dot?.getAttribute("aria-label")).toBe("2 events here");
      expect(dot?.closest(".tl-dot-anchor")).not.toBeNull();
      m.destroy();
    });

    // Mutation target 6 at the view layer: Enter on a focused dot must zoom,
    // not no-op or zoom around the viewport centre (the model-level tests in
    // timeline-model.test.ts pin the geometry; this one pins that the KEY
    // actually reaches zoomToSeparate through the view).
    test("Enter on a focused dot separates the group (status visible count grows)", () => {
      const { mount: m } = mount(crowdedBody());
      const dot = container.querySelector<HTMLButtonElement>(".tl-dot")!;
      // A REAL GEOMETRY RELATIONSHIP, this file's own `rect()` pattern:
      // happy-dom reports every box as 0x0, and without a stub `pointerPx`
      // (the dot's own screen position, read from `.tl-dot-anchor`'s rect
      // minus the events layer's) resolves to 0 regardless of the dot's
      // TRUE unit -- zooming around px 0 anchors the view at whatever unit
      // px 0 happens to be under the STARTING fit (the far side of the
      // fixture's anchor event), and the dot itself scrolls off screen.
      const layer = container.querySelector<HTMLElement>(".timeline-lane-events")!;
      layer.getBoundingClientRect = () => rect(800, 32, 0, 0);
      const anchor = dot.closest<HTMLElement>(".tl-dot-anchor")!;
      anchor.getBoundingClientRect = () => rect(20, 20, Number.parseFloat(anchor.style.left), 12);
      const before = m.view().pxPerUnit;
      dot.focus();
      const root = container.querySelector<HTMLElement>("#timeline-view")!;
      root.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      // The zoom must have actually run and separated the group -- not a
      // no-op, and not zoomed around the viewport centre (mutation target 6).
      expect(m.view().pxPerUnit).toBeGreaterThan(before);
      expect(container.querySelectorAll(".tl-event").length + container.querySelectorAll(".tl-dot").length).toBeGreaterThan(0);
      const first = container.querySelector<HTMLElement>('[data-event-id="v1"]')!;
      const second = container.querySelector<HTMLElement>('[data-event-id="v2"]')!;
      expect(first !== null && second !== null).toBe(true);
      // Native boxes can round their left down and their right up.
      expect(Math.floor(Number.parseFloat(second.style.left))
        - Math.ceil(Number.parseFloat(first.style.left) + Number.parseFloat(first.style.maxWidth))).toBeGreaterThanOrEqual(4);
      m.destroy();
    });

    // MINOR (review): dots took tabIndex -1 unconditionally and only the
    // first LANE ITEM (which could be an event) was ever promoted to 0;
    // arrow-key navigation walked the model's events and no-op'd the
    // moment a neighbour was collapsed into a dot -- reachable by mouse
    // only, for every dot but the first.
    test("the roving tab stop can be a dot, when it is the first item on its lane", () => {
      const { mount: m } = mount(crowdedBody());
      const dot = container.querySelector<HTMLButtonElement>(".tl-dot")!;
      expect(dot.tabIndex).toBe(0);
      m.destroy();
    });

    // A CLOSER anchor than `crowdedBody`'s own 100,000 (still far enough to
    // keep v1/v2 collapsed at the fitted scale, but inside the cull margin
    // this time) -- both a dot AND a separate pill must actually be ON
    // SCREEN for arrow navigation between them to mean anything.
    function twoItemsOnOneLaneBody(): string {
      return JSON.stringify({
        kind: "timeline",
        version: 1,
        scale: { unit: "day", zero: "", calendar: null, eras: [] },
        tracks: [{ id: "t1", name: "Ines", kind: "thread", colour: 1 }],
        branches: [],
        events: [
          { id: "v1", title: "A", at: 100, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" },
          { id: "v2", title: "B", at: 101, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" },
          { id: "v3", title: "Anchor", at: 20000, until: null, tracks: ["t1"], branch: null, scene: null, cast: [], note: "" },
        ],
      });
    }

    test("ArrowRight from a focused dot moves to the next pill on the lane", () => {
      const { mount: m } = mount(twoItemsOnOneLaneBody());
      expect(container.querySelectorAll(".tl-event")).toHaveLength(1);
      const dot = container.querySelector<HTMLButtonElement>(".tl-dot")!;
      dot.focus();
      const root = container.querySelector<HTMLElement>("#timeline-view")!;
      root.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      expect(document.activeElement).toHaveProperty("textContent", "Anchor");
      m.destroy();
    });

    test("ArrowLeft from the far pill moves focus back to the dot", () => {
      const { mount: m } = mount(twoItemsOnOneLaneBody());
      const anchorBtn = container.querySelector<HTMLButtonElement>(".tl-event")!;
      anchorBtn.tabIndex = 0;
      anchorBtn.focus();
      const root = container.querySelector<HTMLElement>("#timeline-view")!;
      root.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      expect(document.activeElement).toBe(container.querySelector(".tl-dot"));
      m.destroy();
    });
  });
});
