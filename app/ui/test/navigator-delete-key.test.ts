import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { describe, expect, test } from "bun:test";

if (typeof globalThis.document === "undefined") GlobalRegistrator.register();

import { createNavigator, type TreeSource } from "../src/navigator/index";

/** Deliberately the same fixture the move-key tests use: "Return" at index 4 is
 *  what lets the type-ahead control below actually match something. */
function source(): TreeSource {
  const items = [
    { id: "part-0", parent_id: null, depth: 0, title: "Part One" },
    { id: "scene-0", parent_id: "part-0", depth: 1, title: "Arrival" },
    { id: "scene-1", parent_id: "part-0", depth: 1, title: "Departure" },
    { id: "part-1", parent_id: null, depth: 0, title: "Part Two" },
    { id: "scene-2", parent_id: "part-1", depth: 1, title: "Return" },
  ];
  return {
    count: items.length,
    seed: "test",
    titleAt: (i) => items[i]!.title,
    idAt: (i) => items[i]!.id,
    depthAt: (i) => items[i]!.depth,
    items: items.map((i) => ({ id: i.id, parent_id: i.parent_id })),
  };
}

function mountRecording() {
  const removed: string[] = [];
  const container = document.createElement("div");
  Object.defineProperty(container, "clientHeight", { value: 400, configurable: true });
  document.body.appendChild(container);
  const nav = createNavigator({
    container,
    source: source(),
    rowHeight: 20,
    overscan: 4,
    mode: "virtual",
    onRemove: (id) => removed.push(id),
  });
  return { container, nav, removed };
}

/** Cancelable, so `defaultPrevented` carries information. A non-cancelable
 *  event reports false however many times preventDefault was called, which
 *  makes every assertion about it vacuous. */
function press(
  container: HTMLElement,
  key: string,
  modifiers: { altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean } = {},
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers });
  container.dispatchEvent(event);
  return event;
}

describe("navigator Delete", () => {
  test("reports the selected row", () => {
    const { container, nav, removed } = mountRecording();
    nav.selectById("scene-1");
    const event = press(container, "Delete");
    expect(removed).toEqual(["scene-1"]);
    expect(event.defaultPrevented).toBe(true);
    nav.destroy();
    container.remove();
  });

  test("handleKey never reaches onRemove", () => {
    // THE load-bearing test. The synthetic measurement workload calls handleKey
    // directly for tens of thousands of actions, and a soak that could delete
    // rows out of the tree it is measuring invalidates every gate it reports.
    // This is the same rule Alt+Arrow follows and it is pinned the same way.
    const { container, nav, removed } = mountRecording();
    nav.selectById("scene-1");
    nav.handleKey("Delete");
    expect(removed).toEqual([]);
    nav.destroy();
    container.remove();
  });

  for (const modifier of ["ctrlKey", "altKey", "metaKey"] as const) {
    test(`${modifier}+Delete is not a delete`, () => {
      // A modified Delete is some other command, or the browser's. Deleting on
      // it would make an accidental chord destroy structure with no undo.
      const { container, nav, removed } = mountRecording();
      nav.selectById("scene-1");
      press(container, "Delete", { [modifier]: true });
      expect(removed).toEqual([]);
      nav.destroy();
      container.remove();
    });
  }

  test("an unmodified printable key still reaches type-ahead", () => {
    // The control for the modifier tests above. Without it, a guard that
    // swallowed EVERY key would satisfy all four of them: they only assert that
    // something did not happen. "Return" is a live prefix in this fixture, so
    // this one can actually fail.
    const { container, nav, removed } = mountRecording();
    nav.selectById("part-0");
    press(container, "r");
    expect(nav.activeTitle()).toBe("Return");
    expect(removed).toEqual([]);
    nav.destroy();
    container.remove();
  });
});

test("a selected row scrolled out of sight stays in the page, and Delete brings it back first", () => {
  const removed: { id: string; top: number }[] = [];
  const container = document.createElement("div");
  Object.defineProperty(container, "clientHeight", { value: 100, configurable: true });
  document.body.appendChild(container);
  const ids = Array.from({ length: 200 }, (_, i) => `row-${i}`);
  const nav = createNavigator({ container, rowHeight: 20, overscan: 2, mode: "virtual",
    source: { count: ids.length, seed: "test", titleAt: (i) => ids[i]!, idAt: (i) => ids[i]!, depthAt: () => 0,
      items: ids.map((id) => ({ id, parent_id: null })) },
    onRemove: (id) => removed.push({ id, top: container.scrollTop }) });
  const named = (): Element | null => document.getElementById(container.getAttribute("aria-activedescendant")!);
  nav.selectById("row-3");
  container.scrollTop = 2000; container.dispatchEvent(new Event("scroll"));
  expect(container.querySelector('[data-item-id="row-4"]')).toBeNull();
  expect(named()?.getAttribute("data-item-id")).toBe("row-3");
  nav.setSynopses(new Set(["row-3"]));
  expect(named()?.getAttribute("data-synopsis")).toBe("true");
  press(container, "Delete");
  expect(removed).toEqual([{ id: "row-3", top: 60 }]);
  // Nothing is left behind by the row that was selected before.
  nav.selectById("row-150");
  expect(container.querySelector('[data-item-id="row-3"]')).toBeNull();
  expect(named()?.getAttribute("data-item-id")).toBe("row-150");
  nav.destroy(); container.remove();
});
