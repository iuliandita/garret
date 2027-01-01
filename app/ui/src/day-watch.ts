// Tells the page that the writer's local date has changed.
//
// A timer set for midnight is not enough on its own: it stops while the
// computer sleeps and is wrong after a clock correction. So it also looks at
// least every hour, and whenever the writer comes back to the window.
import { localDate } from "./goals";

const LONGEST_WAIT_MS = 3_600_000;

export function watchDay(onTurn: () => void): () => void {
  let day = localDate(new Date());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const look = (): void => {
    const now = new Date();
    const today = localDate(now);
    clearTimeout(timer);
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
    timer = setTimeout(look, Math.min(LONGEST_WAIT_MS, midnight - now.getTime() + 1000));
    if (today === day) return;
    day = today;
    onTurn();
  };
  look();
  window.addEventListener("focus", look);
  document.addEventListener("visibilitychange", look);
  return () => {
    clearTimeout(timer);
    window.removeEventListener("focus", look);
    document.removeEventListener("visibilitychange", look);
  };
}
