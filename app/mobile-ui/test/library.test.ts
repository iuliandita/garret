import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { expect, test } from "bun:test";
import { mobileMessages } from "../src/messages";
if (typeof globalThis.document === "undefined") GlobalRegistrator.register();

const settled = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 0)); };

test("copies of one book show when they came in, the new one takes focus, and a book without scenes says why it stays shut", async () => {
  const m = mobileMessages("en");
  const app = document.createElement("div"); app.id = "app"; document.body.append(app);
  // Version 7 ids made ninety seconds apart.
  const older = "019ecb27-2200-7000-8000-000000000001";
  const newer = "019ecb28-8190-7000-8000-000000000002";
  let imported = false;
  const original = Object.getOwnPropertyDescriptor(window, "__TAURI__");
  Object.defineProperty(window, "__TAURI__", { configurable: true, value: { core: { invoke: async (command: string) => {
    if (command === "mobile_catalog") return { books: [older, ...(imported ? [newer] : [])].map(id => ({ id, name: "Harbour", imported: true })) };
    if (command === "mobile_transfer_start") { imported = true; return { token: "job", phase: "done", book_id: newer }; }
    if (command === "mobile_open") return { id: newer, name: "Harbour", generation: 1, scenes: [] };
    if (["mobile_transfer_finish", "mobile_close"].includes(command)) return;
    throw new Error(`unexpected mobile command ${command}`);
  } } } });
  const press = (root: Element, label: string) => Array.from(root.querySelectorAll("button")).find(node => node.textContent === label)!.click();
  try {
    // The page runs on import, once per name, and another test file loads it too.
    const page: string = "../src/main.ts?library";
    await import(page); await settled();
    app.querySelector<HTMLInputElement>("input[name=title]")!.value = "The Light";
    press(app, m.importBook); await settled();
    press(app.querySelector("dialog")!, m.cancel); await settled();
    expect(app.querySelector<HTMLInputElement>("input[name=title]")!.value).toBe("The Light");
    press(app, m.importBook); await settled();
    press(app.querySelector("dialog")!, m.importBook); await settled();
    press(app.querySelector("dialog")!, m.close); await settled();
    const books = [...app.querySelectorAll<HTMLButtonElement>("nav button")];
    const labels = books.map(book => book.querySelector("small")!.textContent!);
    expect(labels).toHaveLength(2);
    expect(labels.every(label => label.startsWith(`${m.importedCopy}, `) && label.includes("2026"))).toBe(true);
    expect(labels[0]).not.toBe(labels[1]);
    expect(document.activeElement).toBe(books[1]);
    books[1].click(); await settled();
    expect(app.querySelector("[role=alert]")!.textContent).toBe(m.noScenes);
  } finally {
    if (original) Object.defineProperty(window, "__TAURI__", original); else Reflect.deleteProperty(window, "__TAURI__");
    app.remove();
  }
});
