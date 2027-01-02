#!/usr/bin/env python3
"""Ask a running garret to quit the way the Dock does, and check that no typing
is lost. Needs a Mac with a desktop session and permission to send keystrokes.

Usage: quit-smoke.py GARRET_BINARY OUTPUT_FOLDER
"""
import os
import pathlib
import sqlite3
import subprocess
import sys
import tempfile
import time

REPO = pathlib.Path(__file__).resolve().parents[2]
# terminate() sends the same quit request as the Dock's own Quit. The text is
# typed by the same script: the keys get time to arrive, and the quit still
# follows well before autosave, which waits a second.
DRIVE = """
ObjC.import('AppKit');
function run([pid, text, quit]) {
  const events = Application('System Events');
  const target = events.processes.whose({ unixId: Number(pid) })[0];
  target.frontmost = true;
  delay(0.5);
  if (text) { events.keystroke(text); delay(0.3); }
  if (!quit) return;
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(pid));
  if (!app.terminate) throw new Error('the quit request was not sent');
}
"""
# AppleScript: the JavaScript form of a click refuses its coordinates.
CLICK = """
on run argv
  tell application "System Events"
    set target to first process whose unix id is ((item 1 of argv) as integer)
    set frontmost of target to true
    delay 0.5
    set {x, y} to position of window 1 of target
    set {w, h} to size of window 1 of target
    click at {(x + w * ((item 2 of argv) as real)) as integer, (y + h * ((item 3 of argv) as real)) as integer}
  end tell
end run
"""
RETURN = "Application('System Events').keyCode(36)"


def script(source, *arguments, language="JavaScript"):
    subprocess.run(["osascript", "-l", language, "-e", source, *arguments], check=True, timeout=30)


def click(process, across, down):
    """Click at a fraction of the window's width and height."""
    script(CLICK, str(process.pid), str(across), str(down), language="AppleScript")


def saved(book, text):
    with sqlite3.connect(f"{book.as_uri()}?mode=ro", uri=True) as connection:
        bodies = connection.execute("SELECT body FROM doc").fetchall()
    return any(text in (body.decode() if isinstance(body, bytes) else body) for (body,) in bodies)


def capture(output, name):
    subprocess.run(["screencapture", "-x", str(output / f"{name}.png")], check=False, timeout=20)


failures = []


def check(condition, message, needed=False):
    print(f"{'ok' if condition else 'FAIL'}: {message}", flush=True)
    if not condition:
        failures.append(message)
        if needed:
            raise SystemExit(1)


def launch(binary, book, home, log):
    environment = {**os.environ, "APP_PROJECT": str(book), "XDG_DATA_HOME": str(home)}
    process = subprocess.Popen([binary], env=environment, stdout=log, stderr=log)
    time.sleep(12)
    check(process.poll() is None, "the application started", needed=True)
    click(process, 0.6, 0.5)
    time.sleep(1)
    return process


def finish(process):
    try:
        return process.wait(15)
    except subprocess.TimeoutExpired:
        return None


def main(binary, output):
    output.mkdir(parents=True, exist_ok=True)
    # A short path: the single-window socket has a length limit.
    with tempfile.TemporaryDirectory(dir="/tmp") as folder, open(output / "garret.log", "w") as log:
        folder = pathlib.Path(folder).resolve()
        book = folder / "sample.db"
        subprocess.run([binary, "--seed", str(REPO / "app/fixtures/sample"), str(book)], check=True, timeout=60)
        process = launch(binary, book, folder / "data", log)
        try:
            # Without this, a keyboard that never reached the page looks like lost text.
            script(DRIVE, str(process.pid), "typingworks", "")
            time.sleep(4)
            capture(output, "typed")
            check(saved(book, "typingworks"), "typing reaches the book", needed=True)

            script(DRIVE, str(process.pid), "quitsaves", "quit")
            code = finish(process)
            check(code == 0, f"a quit with nothing in the way ends the application (exit {code})")
            check(saved(book, "quitsaves"), "the last typing was saved first")

            process = launch(binary, book, folder / "data", log)
            # Saving fails while another writer holds the book. It takes hold after
            # the typing and before autosave: keys sent to a window that is stuck
            # on the held book do not all arrive.
            script(DRIVE, str(process.pid), "quitwaits", "")
            blocker = sqlite3.connect(book, isolation_level=None)
            blocker.execute("BEGIN IMMEDIATE")
            check(not saved(book, "quitwaits"), "the book was held before autosave", needed=True)
            script(DRIVE, str(process.pid), "", "quit")
            time.sleep(10)
            capture(output, "question")
            check(process.poll() is None, "a quit waits while typing cannot be saved", needed=True)
            blocker.execute("ROLLBACK")
            blocker.close()
            script(RETURN)
            time.sleep(3)
            capture(output, "kept-open")
            check(process.poll() is None, "choosing to stay keeps the application open")
            script(DRIVE, str(process.pid), "", "quit")
            time.sleep(10)
            capture(output, "asked-again")
            # Automatic saving stays stopped after a failed save, so the typing is
            # still only in the window.
            check(process.poll() is None, "the next quit asks again while typing is unsaved", needed=True)
            # The second button of the question, which Tab skips by default on a Mac.
            click(process, 0.54, 0.612)
            code = finish(process)
            check(code == 0, f"choosing to close ends the application (exit {code})")
        finally:
            if process.poll() is None:
                capture(output, "still-running")
                process.kill()


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    main(sys.argv[1], pathlib.Path(sys.argv[2]))
    raise SystemExit(1 if failures else 0)
