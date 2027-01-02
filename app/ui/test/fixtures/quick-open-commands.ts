// Run as its own process, because the language is chosen when i18n is loaded.
// Every command the menus can run is typed by name into Go to and run with one
// Return; the deps it reaches must be the ones the menu item itself reaches.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
const locale = process.argv[2];
(globalThis as { __appLocale?: string }).__appLocale = locale;
const { createMenuBar } = await import("../../src/menu-bar");
const { createQuickOpen } = await import("../../src/quick-open");

let calls: string[] = [];
const answers: Record<string, () => unknown> = {
  projectPreset: () => "novel",
  privacyShortcut: () => "ctrl_alt_l",
  canLockPrivacy: () => true,
  canNavBack: () => true,
  canNavForward: () => true,
  outlineUndoLabel: () => null,
  outlineRedoLabel: () => null,
  outlineViewMode: () => "manuscript",
  selectedTrashed: () => false,
  focusOn: () => false,
  outlineShown: () => true,
};
const container = document.createElement("span");
const slot = document.createElement("span");
document.body.append(container, slot);
const recorded = new Map<string, unknown>([["container", container], ["openCreation", undefined]]);
const deps = new Proxy({}, {
  get(_, name) {
    const key = String(name);
    if (!recorded.has(key)) recorded.set(key, answers[key] ?? ((...args: unknown[]) => { calls.push(`${key}:${JSON.stringify(args)}`); }));
    return recorded.get(key);
  },
});
const bar = createMenuBar(deps as Parameters<typeof createMenuBar>[0]);
const panel = createQuickOpen({ container: slot, items: () => [], openItem: () => {}, selectItem: () => {}, commands: bar.commands, onDismiss: () => {} });
const query = slot.querySelector<HTMLInputElement>("#quick-open-query")!;

const wrong: string[] = [];
const commands = bar.commands();
for (const command of commands) {
  calls = [];
  command.run();
  const wanted = calls.join();
  calls = [];
  panel.open();
  query.value = command.label;
  query.dispatchEvent(new Event("input", { bubbles: true }));
  query.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  if (wanted === "" || calls.join() !== wanted) wrong.push(`${command.id}: wanted ${wanted}, ran ${calls.join()}`);
}
process.stdout.write(JSON.stringify({ locale: document.querySelector("#quick-open-commands-label")?.textContent, ids: commands.map((command) => command.id), wrong }));
