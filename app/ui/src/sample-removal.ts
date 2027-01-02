import { t } from "./i18n";
import type { Invoke } from "./project";
import type { SwitchableProject } from "./project-switch";

/** Removes the sample book, open or not. False when the writer keeps it. */
export async function removeSample(path: string, deps: {
  invoke: Invoke;
  /** The mounted project when it is the sample, null otherwise. */
  mounted: SwitchableProject | null;
  ask(message: string, keep: string, remove: string): Promise<boolean>;
  /** The mounted project is gone and nothing replaces it. */
  onClosed(): void;
}): Promise<boolean> {
  const { invoke, mounted } = deps;
  if (mounted !== null) {
    if (await mounted.prepareToLeave?.() === false) return false;
    // So that words typed a moment ago count as a change.
    await mounted.session?.flushPending();
  }
  let closed = false;
  try {
    const edited = mounted?.flusher?.failed() === true || await invoke("sample_edited", { path }) as boolean;
    if (edited && !await deps.ask(t("library.sample.edited"), t("library.sample.keep"), t("library.sample.remove"))) return false;
    if (mounted !== null) {
      mounted.destroy();
      closed = true;
      deps.onClosed();
    }
    await invoke("sample_remove", { path, discardEdits: edited });
    return true;
  } finally {
    if (!closed) mounted?.cancelLeave?.();
  }
}
