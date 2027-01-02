// app/ui/src/modal-keys.ts
// A native modal makes the page behind it inert to the pointer and to Tab, but
// a shortcut listener on the document still hears every key and opens its panel
// behind the question.
import { isQuitChord } from "./quit";
import { zoomActionFor } from "./zoom";

/** Whether a key belongs to a surface that covers the whole page. The chords for
 *  the privacy lock, the zoom and quitting work everywhere. */
export function staysOnSurface(event: KeyboardEvent): boolean {
  const privacyChord = event.ctrlKey && event.altKey && !event.shiftKey && !event.metaKey &&
    ["l", "p"].includes(event.key.toLowerCase());
  return !privacyChord && zoomActionFor(event) === null && !isQuitChord(event);
}

/** Keep Tab going round inside `root`. Answers whether the key was Tab. */
export function tabStaysIn(root: HTMLElement, event: KeyboardEvent): boolean {
  // WebKitGTK can report reverse Tab by its physical code alone.
  if (event.key !== "Tab" && !(event.key === "Unidentified" && event.code === "Tab")) return false;
  const controls = [...root.querySelectorAll<HTMLElement>("button, input, select, textarea, [tabindex]")]
    .filter((element) => !element.closest("[hidden], [inert]") && !element.matches(":disabled") && element.tabIndex >= 0);
  const first = controls[0];
  const last = controls[controls.length - 1];
  if (!first || !last) {
    event.preventDefault();
    root.focus();
  } else if ((!event.shiftKey && document.activeElement === last) ||
      (event.shiftKey && document.activeElement === first)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
  return true;
}

/** Keep every key from the page's own listeners while `dialog` is open. The
 *  dialog's buttons, Tab and Escape are the browser's and still work. Returns
 *  the release. */
export function keysStayIn(dialog: HTMLDialogElement): () => void {
  const onKeyDown = (event: KeyboardEvent): void => {
    if (!dialog.open) return;
    event.stopPropagation();
    // The browser's own chords too, printing above all. Copying stays.
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() !== "c") event.preventDefault();
  };
  // On the window, ahead of everything the page registers on the document.
  window.addEventListener("keydown", onKeyDown, true);
  return () => window.removeEventListener("keydown", onKeyDown, true);
}
