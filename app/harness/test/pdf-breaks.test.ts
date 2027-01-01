import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

if (typeof globalThis.document === "undefined") GlobalRegistrator.register();

const rust = readFileSync(new URL("../../shell-tauri/src-tauri/src/pdf.rs", import.meta.url), "utf8");
const from = rust.indexOf("  function trySplit(page, block) {");
const source = rust.slice(from, rust.indexOf("\n  }\n", from) + 5);
const LINE = 16;
const LINES = 30;

/** Short lines only, so each line break is one line. */
function divide(block: HTMLElement): string[] {
  const lines = (el: Element): number => el.innerHTML.replace(/<br>$/, "").split("<br>").length;
  const sheet = document.createElement("div");
  const next = (): HTMLElement => sheet.appendChild(document.createElement("div"));
  const split = new Function("full", "lineHeight", "textOf", "next", "sheet", "index", `${source}; return trySplit;`)(
    (page: Element) => lines(page.lastElementChild!) > LINES, () => LINE, (page: Element) => page, next, sheet, 1,
  ) as (page: Element, block: Element) => HTMLElement | null;
  Object.defineProperty(block.constructor.prototype, "offsetHeight", { configurable: true, get(this: Element) { return lines(this) * LINE; } });
  const pages: string[] = [];
  let rest: HTMLElement | null = block;
  while (rest !== null && pages.length < 20) {
    const page = next(); page.appendChild(rest);
    const now: HTMLElement = rest;
    rest = lines(now) > LINES ? split(page, now) : null;
    expect(lines(now)).toBeLessThanOrEqual(LINES);
    pages.push(now.innerHTML);
  }
  return pages;
}

test("a paragraph of line breaks longer than a page is divided between them, and nothing is lost", () => {
  for (const html of [`A${"<br>".repeat(90)}B`, `A<em>x${"<br>".repeat(70)}</em>B`, "<br>".repeat(65)]) {
    const block = document.createElement("p"); block.innerHTML = html;
    const all = block.textContent; const breaks = block.querySelectorAll("br").length;
    const pages = divide(block);
    expect(pages.length).toBeGreaterThan(2);
    const joined = document.createElement("p"); joined.innerHTML = pages.join("");
    expect([joined.textContent, joined.querySelectorAll("br").length]).toEqual([all, breaks]);
  }
});
