import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { expect, jest, setSystemTime, test } from "bun:test";
if (typeof globalThis.document === "undefined") GlobalRegistrator.register();
import { watchDay } from "../src/day-watch";

test("the day turns at local midnight, on coming back to the window and not after the watch ends", () => {
  jest.useFakeTimers();
  setSystemTime(new Date(2026, 8, 24, 23, 59, 30));
  let turns = 0; const stop = watchDay(() => { turns += 1; });
  try {
    window.dispatchEvent(new Event("focus")); expect(turns).toBe(0);
    setSystemTime(new Date(2026, 8, 25, 0, 0, 2)); jest.advanceTimersByTime(32_000); expect(turns).toBe(1);
    // Asleep: no timer ran.
    setSystemTime(new Date(2026, 8, 26, 8, 0, 0)); document.dispatchEvent(new Event("visibilitychange")); expect(turns).toBe(2);
    // The clock is set back.
    setSystemTime(new Date(2026, 8, 25, 8, 0, 0)); jest.advanceTimersByTime(3_600_000); expect(turns).toBe(3);
    stop(); setSystemTime(new Date(2026, 8, 28, 8, 0, 0)); window.dispatchEvent(new Event("focus")); jest.advanceTimersByTime(7_200_000);
    expect(turns).toBe(3);
  } finally { stop(); setSystemTime(); jest.useRealTimers(); }
});
