// app/ui/src/editing-keys.ts
// The names of the keys the editor itself binds. ProseMirror's `Mod` is Command
// on a Mac and Control elsewhere; every other chord in the application is
// listened for with Control on both.
import { t } from "./i18n";

const MAC = {
  undo: "keys.mac.undo",
  redo: "keys.mac.redo",
  italic: "keys.mac.italic",
  bold: "keys.mac.bold",
  underline: "keys.mac.underline",
} as const;

const OTHER = {
  undo: "help.keys.undo",
  redo: "help.keys.redo",
  italic: "help.keys.italic",
  bold: "help.keys.bold",
  underline: "help.keys.underline",
} as const;

/** `prosemirror-keymap` decides with the same test. */
export const onMac = (platform: string = navigator.platform): boolean => /Mac|iP(hone|[oa]d)/.test(platform);

export function editingKeys(action: keyof typeof MAC, platform?: string): string {
  return t((onMac(platform) ? MAC : OTHER)[action]);
}
