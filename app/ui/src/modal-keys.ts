// app/ui/src/modal-keys.ts
// A native modal makes the page behind it inert to the pointer and to Tab, but
// a shortcut listener on the document still hears every key and opens its panel
// behind the question.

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
