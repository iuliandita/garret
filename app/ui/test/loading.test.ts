import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterEach, describe, expect, test } from "bun:test";

// The suite's preload registers happy-dom for files under app/ui, but a file
// run on its own from the repo root gets none - and every assertion here is
// about the DOM.
if (typeof globalThis.document === "undefined") GlobalRegistrator.register();

import { LOADING_ID, showProjectLoading } from "../src/loading";

const present = (): boolean => document.getElementById(LOADING_ID) !== null;

afterEach(() => {
  // Appended to <body>, outside anything a project owns, so it leaks into every
  // other file in the suite if a test leaves it up.
  document.getElementById(LOADING_ID)?.remove();
});

describe("the loading surface", () => {
  test("shows and hides", () => {
    expect(present()).toBe(false);
    showProjectLoading(true);
    expect(present()).toBe(true);
    showProjectLoading(false);
    expect(present()).toBe(false);
  });

  test("says what is happening, politely", () => {
    // role=status, not alert: news about what the application is doing, not an
    // emergency, and replaced by the project itself in a moment.
    showProjectLoading(true);
    const el = document.getElementById(LOADING_ID);
    expect(el?.getAttribute("role")).toBe("status");
    expect(el?.textContent ?? "").toMatch(/Opening the book/);
  });

  test("showing twice leaves ONE element", () => {
    // A second switch beginning before the first paints fires onBusy(true)
    // twice, and two elements sharing an id is invalid DOM - the shape the
    // banner's replace-never-stack rule exists for.
    showProjectLoading(true);
    showProjectLoading(true);
    expect(document.querySelectorAll(`#${LOADING_ID}`).length).toBe(1);
  });

  test("the visible Library owns opening feedback and removes an existing global status", () => {
    const doc = document.implementation.createHTMLDocument();
    showProjectLoading(true, doc);
    const library = doc.createElement("div");
    library.id = "library";
    const status = doc.createElement("p");
    status.id = "library-busy-status";
    status.textContent = "Opening book...";
    library.append(status);
    doc.body.append(library);
    showProjectLoading(true, doc);
    expect(doc.getElementById(LOADING_ID)).toBeNull();
    expect(status.textContent).toBe("Opening book...");
    showProjectLoading(true, doc);
    expect(doc.getElementById(LOADING_ID)).toBeNull();
    library.hidden = true;
    showProjectLoading(true, doc);
    expect(doc.getElementById(LOADING_ID)?.textContent).toMatch(/Opening the book/);
    showProjectLoading(false, doc);
    showProjectLoading(false, doc);
    expect(doc.getElementById(LOADING_ID)).toBeNull();
  });

  for (const state of ["hidden Library", "idle Library", "hidden status", "status elsewhere"] as const) {
    test(`the global status remains available with ${state}`, () => {
      const doc = document.implementation.createHTMLDocument();
      const library = doc.createElement("div");
      library.id = "library";
      library.hidden = state === "hidden Library";
      const status = doc.createElement("p");
      status.id = "library-busy-status";
      status.hidden = state === "hidden status";
      status.textContent = state === "idle Library" ? "  " : "Opening book...";
      if (state === "status elsewhere") doc.body.append(status);
      else library.append(status);
      doc.body.append(library);
      showProjectLoading(true, doc);
      expect(doc.getElementById(LOADING_ID)?.getAttribute("role")).toBe("status");
    });
  }

  test("hiding when nothing is shown does not throw", () => {
    // A boot that never showed one still runs the `finally`.
    expect(() => showProjectLoading(false)).not.toThrow();
    expect(present()).toBe(false);
  });
});

describe("both callers use it", () => {
  // A SOURCE PARSE. `main.ts` ends in `void main()` at module scope, so
  // importing it boots the page and nothing in it can be tested - which is
  // exactly why this function was extracted: a mutation deleting the
  // first-mount call SURVIVED the whole suite while it lived there.
  test("main.ts shows it before the first mount and hides it in a finally", async () => {
    const src = await Bun.file("app/ui/src/main.ts").text();
    const shown = src.indexOf("showProjectLoading(true);");
    const mount = src.indexOf("await mountAt(window.__appGeneration");
    expect(shown).toBeGreaterThan(-1);
    expect(mount).toBeGreaterThan(shown);

    // In a `finally`, because a mount that throws is caught by main()'s handler
    // and must not leave a loading state under the failure it renders.
    const after = src.slice(mount, mount + 800);
    expect(after).toContain("finally");
    expect(after).toContain("showProjectLoading(false);");
  });

  test("the project switch hands it its busy signal", async () => {
    const src = await Bun.file("app/ui/src/main.ts").text();
    expect(src).toContain("onBusy: showProjectLoading");
  });

  test("main invalidates dictionary ownership before checking a switch and reads through the panel", async () => {
    const src = await Bun.file("app/ui/src/main.ts").text();
    const prepare = src.indexOf("prepareOpen: async (path) => {");
    const invalidate = src.indexOf("preferences?.invalidateDictionary();", prepare);
    const drain = src.indexOf("await preferences?.drainDictionary();", prepare);
    const check = src.indexOf('await invoke("project_open_check", { path })', prepare);
    expect(prepare).toBeGreaterThan(-1);
    // The caller compares this count once the switch has started, so it has to
    // move before the first wait.
    expect(src.indexOf("dictionarySwitch += 1;", prepare)).toBeLessThan(src.indexOf("await", prepare));
    expect(src.match(/dictionarySwitch \+= 1;/g)).toHaveLength(1);
    expect(invalidate).toBeGreaterThan(prepare);
    expect(drain).toBeGreaterThan(invalidate);
    expect(check).toBeGreaterThan(drain);
    expect(src).toContain('if (currentPath === "") preferences?.setDictionary(null);');
    expect(src).toContain("preferences?.refreshDictionary(async () =>");
    expect(src.match(/invoke\("dict_list"\)/g)).toHaveLength(1);
    expect(src).toContain("attempt === dictionarySwitch &&");
    expect(src).toContain('outcome === "cancelled" || (outcome === "failed" && currentPath !== "")');
    const mount = src.indexOf("preferences = createPreferences({");
    const initialRead = src.indexOf("refreshDictionary();", mount);
    expect(initialRead).toBeGreaterThan(mount);
  });

  test("the switch fires it AFTER the teardown and in a finally", async () => {
    // Before the teardown there is still a project on screen, and covering it
    // would hide work the writer can still see while the drain decides whether
    // the switch may happen at all. In a finally, so a rejection between the
    // teardown and the mount cannot leave the loading state up forever under a
    // failure message.
    const src = await Bun.file("app/ui/src/project-switch.ts").text();
    const destroy = src.indexOf("deps.current().destroy();");
    const busy = src.indexOf("deps.onBusy?.(true);");
    expect(destroy).toBeGreaterThan(-1);
    expect(busy).toBeGreaterThan(destroy);
    const tail = src.slice(src.indexOf("} finally {"));
    expect(tail).toContain("deps.onBusy?.(false);");
  });
});
