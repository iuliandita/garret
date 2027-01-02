import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { expect, test } from "bun:test";

if (typeof globalThis.document === "undefined") GlobalRegistrator.register();

import { removeSample } from "../src/sample-removal";

function rig(edited: boolean, answer: boolean, failed = false) {
  const log: string[] = [];
  const mounted = {
    session: { flushPending: async () => { log.push("flush"); } },
    flusher: { failed: () => failed },
    prepareToLeave: async () => true,
    cancelLeave: () => { log.push("stay"); },
    destroy: () => { log.push("close"); },
  };
  const deps = {
    invoke: async (command: string, args?: Record<string, unknown>) => {
      log.push(command === "sample_remove" ? `remove ${String(args?.discardEdits)}` : command);
      return edited;
    },
    ask: async () => { log.push("ask"); return answer; },
    onClosed: () => { log.push("nothing open"); },
  };
  return { log, mounted, deps };
}

test("an untouched sample goes without a question, and a changed one only after it", async () => {
  const plain = rig(false, false);
  expect(await removeSample("s.db", { ...plain.deps, mounted: null } as never)).toBe(true);
  expect(plain.log).toEqual(["sample_edited", "remove false"]);

  const changed = rig(true, true);
  expect(await removeSample("s.db", { ...changed.deps, mounted: null } as never)).toBe(true);
  expect(changed.log).toEqual(["sample_edited", "ask", "remove true"]);
});

test("the open sample is saved before it is judged, and stays open when kept", async () => {
  const kept = rig(true, false);
  expect(await removeSample("s.db", { ...kept.deps, mounted: kept.mounted } as never)).toBe(false);
  expect(kept.log).toEqual(["flush", "sample_edited", "ask", "stay"]);

  const gone = rig(false, false);
  await removeSample("s.db", { ...gone.deps, mounted: gone.mounted } as never);
  expect(gone.log).toEqual(["flush", "sample_edited", "close", "nothing open", "remove false"]);
});

test("words that could not be saved count as a change", async () => {
  const r = rig(false, false, true);
  expect(await removeSample("s.db", { ...r.deps, mounted: r.mounted } as never)).toBe(false);
  expect(r.log).toEqual(["flush", "ask", "stay"]);
});
