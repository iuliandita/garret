import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterEach, beforeEach, expect, jest, test } from "bun:test";

if (typeof globalThis.document === "undefined") GlobalRegistrator.register();

import { keepWritingPlace, type WritingPlace } from "../src/writing-place";

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

const keeper = (restored: WritingPlace | null, layout: () => boolean = () => true) => {
  const page = document.createElement("div");
  const state = { place: { scene: "a", from: 1, to: 1, height: 0.5 } as WritingPlace | null, saved: [] as WritingPlace[], shown: [] as number[] };
  const keep = keepWritingPlace({
    restored, page, content: page,
    showCaretAt: (height) => { if (layout()) state.shown.push(height); return layout(); },
    read: () => state.place,
    save: async (place) => { state.saved.push(place); },
  });
  return { page, state, keep };
};

test("a place is saved once the page is quiet, and only when it changed", () => {
  const { page, state, keep } = keeper(null);
  keep.changed(); jest.advanceTimersByTime(1500);
  page.dispatchEvent(new Event("scroll")); jest.advanceTimersByTime(1500);
  expect(state.saved).toHaveLength(0);
  jest.advanceTimersByTime(500);
  expect(state.saved).toEqual([state.place!]);
  keep.changed(); jest.advanceTimersByTime(3000);
  expect(state.saved).toHaveLength(1);
  state.place = null;
  keep.changed(); jest.advanceTimersByTime(3000);
  expect(state.saved).toHaveLength(1);
  keep.destroy();
});

test("a page that is still settling does not overwrite the place it is restoring", async () => {
  const left = { scene: "a", from: 9, to: 9, height: 0.8 };
  const { state, keep } = keeper(left);
  expect(state.shown).toEqual([0.8]);
  keep.changed(); await keep.settle();
  expect(state.saved).toHaveLength(0);
  document.dispatchEvent(new Event("keydown"));
  keep.changed(); jest.advanceTimersByTime(2000);
  expect(state.saved).toEqual([state.place!]);
  keep.destroy();
});

test("input before the book is shown does not give up its place", async () => {
  const { state, keep } = keeper({ scene: "a", from: 9, to: 9 }, () => false);
  document.dispatchEvent(new Event("pointerdown"));
  await keep.settle();
  expect(state.saved).toHaveLength(0);
  keep.destroy();
});
