// Runs the real main.ts against a stub host and prints what the writer would
// have. Its own process, because main.ts runs on import and never lets go.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
const shell = await Bun.file(new URL("../../index.html", import.meta.url)).text();
document.body.innerHTML = /<body[^>]*>([\s\S]*)<\/body>/.exec(shell)![1].replace(/<script[\s\S]*?<\/script>/g, "");

const hostGone = process.argv[2] === "host-gone";
const invoked: string[] = [];
const listeners = new Map<string, (event: { payload: number }) => unknown>();
Object.assign(window, {
  __appProject: "/books/damaged.db",
  __appStart: "last",
  __appSpelling: "off",
  __TAURI__: {
    core: { invoke: async (command: string) => {
      invoked.push(command);
      switch (command) {
        case "project_items": throw new Error("first scene unreadable");
        case "project_current":
          if (hostGone) throw new Error("host is gone");
          return { path: "/books/damaged.db", name: "Damaged", modified_at: 1 };
        case "privacy_status": return { enabled: false, locked: false, recovery: false, shortcut: "off" };
        case "library_overview": return { identities: [], selected_identity: null, vault_error: null, settings_error: null, books: [], more: 0, took_ms: 1 };
        default: return [];
      }
    } },
    event: { listen: async (event: string, callback: (event: { payload: number }) => unknown) => { listeners.set(event, callback); return () => {}; } },
  },
});

await import("../../src/main");
for (let i = 0; i < 400 && !listeners.has("app://close-requested"); i++) await Bun.sleep(5);
await Bun.sleep(10);
const failureScreen = document.getElementById("startup-failure") !== null;
document.getElementById("empty-open-library")?.click();
const library = document.getElementById("library");
const spellcheck = [document.body.getAttribute("spellcheck")];
for (const mode of ["on", "off"]) {
  document.getElementById(`prefs-spelling-${mode}`)?.click();
  spellcheck.push(document.body.getAttribute("spellcheck"));
}
await listeners.get("app://close-requested")?.({ payload: 0 });
console.log(JSON.stringify({
  failureScreen,
  spellcheck,
  named: document.body.textContent.includes("Could not open Damaged"),
  libraryOpen: library !== null && !library.hidden,
  closes: invoked.includes("confirm_close"),
}));
process.exit(0);
