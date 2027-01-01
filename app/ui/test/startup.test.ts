import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

const probe = fileURLToPath(new URL("./fixtures/launch.ts", import.meta.url));

function launch(host: string): unknown {
  const run = Bun.spawnSync([process.execPath, probe, host]);
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return JSON.parse(run.stdout.toString().trim().split("\n").at(-1)!);
}

test("a book that cannot be shown at launch leaves the Library and closing within reach", () => {
  expect(launch("host-up")).toEqual({ asked: "", failureScreen: false, named: true, libraryOpen: true, closes: true,
    // Spelling as it was left off, then switched on and off.
    spellcheck: ["false", null, "false"] });
});

test("a launch that fails outright can still be closed", () => {
  expect(launch("host-gone")).toMatchObject({ failureScreen: true, named: false, libraryOpen: false, closes: true });
});

test("closing from the Library asks about a series typed there", () => {
  expect(launch("series-draft")).toMatchObject({ asked: "Discard the unsaved membership changes?", closes: false });
});
