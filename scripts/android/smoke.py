#!/usr/bin/env python3
"""Fresh headless Android book/edit/reopen smoke check. Run inside garret-android-emulator."""

from __future__ import annotations

import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
import time
import xml.etree.ElementTree as ET


PKG = "com.usegarret.app"
IMAGE = "system-images;android-36;google_apis;x86_64"
SERIAL = "emulator-5554"
BOUNDS = re.compile(r"\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]")


def run(*args: str, env: dict[str, str] | None = None, timeout: int = 30,
        answer: str | None = None) -> str:
    done = subprocess.run(args, env=env, text=True, capture_output=True,
                          input=answer, timeout=timeout)
    if done.returncode:
        raise RuntimeError(f"{args[0]} {args[1:]} failed ({done.returncode}): {done.stderr[-1500:]}")
    return done.stdout


def adb(*args: str, timeout: int = 30) -> str:
    return run("adb", "-s", SERIAL, *args, timeout=timeout)


def screenshot(out: Path, name: str) -> None:
    with (out / f"{name}.png").open("wb") as file:
        done = subprocess.run(("adb", "-s", SERIAL, "exec-out", "screencap", "-p"), stdout=file, stderr=subprocess.PIPE, timeout=30)
    if done.returncode:
        raise RuntimeError(f"screencap failed: {done.stderr.decode(errors='replace')[-500:]}")


def hierarchy(out: Path, name: str) -> list[ET.Element]:
    # A failed dump leaves the previous file, which would read as the current screen.
    adb("shell", "rm", "-f", "/sdcard/write227.xml")
    adb("shell", "uiautomator", "dump", "/sdcard/write227.xml", timeout=45)
    xml = adb("exec-out", "cat", "/sdcard/write227.xml")
    (out / f"{name}.xml").write_text(xml)
    return list(ET.fromstring(xml).iter("node"))


def node_text(node: ET.Element) -> str:
    return " ".join(node.attrib.get(key, "") for key in ("text", "content-desc"))


def wait_nodes(out: Path, name: str, predicate, timeout: int = 30) -> list[ET.Element]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            nodes = hierarchy(out, name)
            errors = ("This action could not be completed", "Diese Aktion konnte nicht abgeschlossen werden",
                      "This book exceeds", "Dieses Buch überschreitet",
                      "The archive could not be verified", "Das Archiv konnte nicht geprüft werden",
                      "The file provider did not finish", "Der Dateianbieter hat seinen Vorgang nicht fertig")
            failures = [node.get("text", "") for node in nodes if any(
                node.get("text", "").startswith(error) for error in errors)]
            if failures:
                screenshot(out, f"{name}-operation-error")
                raise RuntimeError(f"app displayed operation error at {name}: {failures}")
            if predicate(nodes):
                return nodes
        except RuntimeError as error:
            if str(error).startswith("app displayed operation error"):
                raise
        except (ET.ParseError, subprocess.TimeoutExpired):
            pass
        time.sleep(1)
    screenshot(out, f"{name}-timeout")
    raise RuntimeError(f"UI checkpoint {name} was not present within {timeout}s")


def has(nodes: list[ET.Element], *texts: str) -> bool:
    return any(any(text in node_text(node) for text in texts) for node in nodes)


def tap_node(node: ET.Element) -> None:
    match = BOUNDS.fullmatch(node.attrib.get("bounds", ""))
    if match is None:
        raise RuntimeError(f"UI node has no bounds: {node.attrib}")
    x1, y1, x2, y2 = map(int, match.groups())
    if x2 <= x1 or y2 <= y1:
        raise RuntimeError(f"UI node has empty bounds: {node.attrib}")
    adb("shell", "input", "tap", str((x1 + x2) // 2), str((y1 + y2) // 2))


def matches_text(node: ET.Element, texts: tuple[str, ...], *, scene: bool = False) -> bool:
    if scene and node.get("class") != "android.widget.Button":
        return False
    return any(label == text or (scene and label.endswith(f", {text}"))
               for label in (node.get("text", ""), node.get("content-desc", ""))
               for text in texts)


def bounds(node: ET.Element) -> tuple[int, int, int, int]:
    match = BOUNDS.fullmatch(node.get("bounds", ""))
    if match is None:
        raise RuntimeError(f"UI node has no bounds: {node.attrib}")
    return tuple(map(int, match.groups()))


def scroll_swipe(nodes: list[ET.Element], node: ET.Element) -> tuple[int, int, int, int] | None:
    ancestors = [parent for parent in nodes if parent is not node and node in parent.iter("node")]
    x1, y1, x2, y2 = bounds(node)
    regions = [bounds(parent) for parent in ancestors]
    if x2 > x1 and y2 > y1 and all(
            left <= x1 < x2 <= right and top <= y1 < y2 <= bottom
            for left, top, right, bottom in regions):
        return None
    containers = [parent for parent in ancestors if parent.get("scrollable") == "true"
                  or parent.get("class") == "android.app.Dialog"]
    if not containers:
        raise RuntimeError("UI control is off-screen without a scrollable ancestor or dialog")
    container = containers[-1]
    left, top, right, bottom = bounds(container)
    for parent in ancestors:
        if parent is container or container not in parent.iter("node"):
            continue
        region = bounds(parent)
        left, top = max(left, region[0]), max(top, region[1])
        right, bottom = min(right, region[2]), min(bottom, region[3])
    if right <= left or bottom - top < 4:
        raise RuntimeError("UI control has no visible scroll region")
    x = (left + right) // 2
    high, low = top + (bottom - top) // 4, bottom - (bottom - top) // 4
    return (x, high, x, low) if y1 <= top else (x, low, x, high)


def tap_text(nodes: list[ET.Element], *texts: str, out: Path,
             scene: bool = False, max_scrolls: int = 4) -> None:
    for attempt in range(max_scrolls + 1):
        matches = [node for node in nodes if matches_text(node, texts, scene=scene)]
        if not matches:
            raise RuntimeError(f"UI control missing: {texts}")
        if len(matches) != 1:
            raise RuntimeError(f"UI control ambiguous: {texts}; found {len(matches)} matches")
        node = matches[0]
        if node.get("enabled") == "false":
            raise RuntimeError(f"UI control disabled: {texts}")
        swipe = scroll_swipe(nodes, node)
        if swipe is None:
            tap_node(node)
            return
        if attempt == max_scrolls:
            raise RuntimeError(f"UI control not visible after {max_scrolls} scrolls: {texts}")
        adb("shell", "input", "swipe", *(str(value) for value in swipe), "300")
        nodes = hierarchy(out, f"scroll-{time.monotonic_ns()}-{attempt + 1}")


def wait_input(out: Path) -> None:
    """Wait for focus and the keyboard; keys sent before that are lost."""
    wait_nodes(out, "input-focus", lambda found: any(
        node.get("class") == "android.widget.EditText" and node.get("focused") == "true" for node in found), 45)
    deadline = time.monotonic() + 45
    while "mInputShown=true" not in adb("shell", "dumpsys", "input_method"):
        if time.monotonic() > deadline:
            raise RuntimeError("the keyboard did not open for the focused field")
        time.sleep(1)


def tap_editable(nodes: list[ET.Element], *, out: Path, last: bool = False) -> None:
    editable = [node for node in nodes if node.attrib.get("class") == "android.widget.EditText"
                and node.attrib.get("enabled") != "false"]
    if len(editable) != 1 and not (last and editable):
        raise RuntimeError(f"expected one editable field, found {len(editable)}; inspect saved hierarchy")
    tap_node(editable[-1] if last else editable[0])
    wait_input(out)


def type_token(token: str) -> None:
    if not re.fullmatch(r"[A-Za-z0-9]+", token):
        raise ValueError("input text must be an ASCII alphanumeric token")
    adb("shell", "input", "text", token)


def checkpoint(out: Path, name: str, *text: str) -> list[ET.Element]:
    nodes = wait_nodes(out, name, lambda found: has(found, *text), 45)
    screenshot(out, name)
    return nodes


def type_checked(out: Path, name: str, token: str, steps: list[str]) -> list[ET.Element]:
    """Type into an empty field, retyping when a loaded emulator garbles keys."""
    for attempt in range(3):
        type_token(token)
        try:
            nodes = wait_nodes(out, name, lambda found: any(
                node.get("class") == "android.widget.EditText" and node.get("text", "").strip() == token
                for node in found), 20)
            screenshot(out, name)
            return nodes
        except RuntimeError as error:
            if attempt == 2 or str(error).startswith("app displayed operation error"):
                raise
        steps.append(f"{name}: emulator garbled the keys, typed again")
        adb("shell", "input", "keycombination", "KEYCODE_CTRL_LEFT", "KEYCODE_A")
        adb("shell", "input", "keyevent", "KEYCODE_DEL")
    raise AssertionError("unreachable")


def atoms(value: dict) -> list[dict]:
    if value.get("type") in ("endnote", "figure", "scene_break"):
        return [value]
    return [atom for child in value.get("content", []) for atom in atoms(child)]


def verify_reader_copy(books: Path, fixture: dict, *, edited: bool) -> None:
    db = books / f"{fixture['book_id']}.db"
    # The generated fixture is checkpointed and mounted read-only; pulled saves
    # may still have a WAL and must be read with its normal recovery semantics.
    target = f"{db.as_uri()}?mode=ro&immutable=1" if not edited else str(db)
    with closing(sqlite3.connect(target, uri=not edited)) as connection:
        if connection.execute("PRAGMA user_version").fetchone()[0] != fixture["schema"]:
            raise RuntimeError("reader changed user_version")
        body = json.loads(connection.execute("SELECT body FROM doc WHERE item_id=?", (fixture["scene_id"],)).fetchone()[0])
        if atoms(body) != atoms(fixture["body"]):
            raise RuntimeError("reader changed atom payloads, order or multiplicity")
        if edited and "ReaderEdit18" not in json.dumps(body):
            raise RuntimeError("surrounding prose edit was not saved")
        columns = ("id", "stored_name", "mime", "bytes", "sha256", "width_px", "height_px", "orientation")
        actual = [dict(zip(columns, row)) for row in connection.execute(f"SELECT {', '.join(columns)} FROM figure_asset ORDER BY id")]
        if sorted(actual, key=lambda asset: asset["id"]) != sorted(fixture["assets"], key=lambda asset: asset["id"]):
            raise RuntimeError("reader changed figure registry")
    for asset in fixture["assets"]:
        original = db.with_suffix(".pictures") / asset["stored_name"]
        if original.stat().st_size != asset["bytes"] or hashlib.sha256(original.read_bytes()).hexdigest() != asset["sha256"]:
            raise RuntimeError("reader changed figure original")


def pick_download(out: Path, file: Path, name: str) -> None:
    nodes = checkpoint(out, f"{name}-picker", "Downloads", "Recent", "Zuletzt")
    # Open the provider root explicitly; recent files depend on media indexing.
    menus = [node for node in nodes if node.get("content-desc") in ("Show roots", "Wurzeln anzeigen", "Root-Verzeichnis anzeigen")]
    if menus:
        tap_node(menus[0])
        nodes = wait_nodes(out, f"{name}-roots", lambda found: any(
            node.get("resource-id") == "android:id/title" and node.get("text") == "Downloads"
            for node in found), 45)
        roots = [node for node in nodes if node.get("resource-id") == "android:id/title"]
        tap_text(roots, "Downloads", out=out)
    nodes = checkpoint(out, f"{name}-files", file.name)
    tap_text(nodes, file.name, out=out)


def import_archive(out: Path, archive: Path, key: Path, name: str) -> None:
    for file in (archive, key):
        adb("push", str(file), f"/sdcard/Download/{file.name}")
    nodes = checkpoint(out, f"{name}-start", "Import archive", "Archiv importieren")
    tap_text(nodes, "Import archive", "Archiv importieren", out=out, scene=True)
    nodes = checkpoint(out, f"{name}-dialog", "Phone limit:", "Handy-Limit:")
    tap_text(nodes, "Import archive", "Archiv importieren", out=out, scene=True)
    nodes = checkpoint(out, f"{name}-step1", "Step 1 of 2", "Schritt 1 von 2")
    tap_text(nodes, "Choose book archive", "Bucharchiv auswählen", out=out, scene=True)
    pick_download(out, key, f"{name}-wrong-archive")
    nodes = checkpoint(out, f"{name}-wrong-archive-message", "This is not a book archive", "Dies ist kein Bucharchiv")
    tap_text(nodes, "Choose book archive", "Bucharchiv auswählen", out=out, scene=True)
    pick_download(out, archive, f"{name}-archive")
    nodes = checkpoint(out, f"{name}-step2", "Step 2 of 2", "Schritt 2 von 2")
    if not has(nodes, archive.name):
        raise RuntimeError("step 2 did not retain the selected archive name")
    tap_text(nodes, "Choose recovery key", "Wiederherstellungsschlüssel auswählen", out=out, scene=True)
    pick_download(out, archive, f"{name}-wrong-key")
    nodes = checkpoint(out, f"{name}-wrong-key-message", "This is not a readable recovery key", "Dies ist kein lesbarer Wiederherstellungsschlüssel")
    if not has(nodes, archive.name):
        raise RuntimeError("wrong-key retry lost the selected archive name")
    tap_text(nodes, "Choose recovery key", "Wiederherstellungsschlüssel auswählen", out=out, scene=True)
    pick_download(out, key, f"{name}-key")
    nodes = checkpoint(out, f"{name}-preview", "Import as a separate book", "Als separates Buch importieren")
    tap_text(nodes, "Import as a separate book", "Als separates Buch importieren", out=out)
    nodes = checkpoint(out, f"{name}-done", "The imported copy is in", "Die importierte Kopie steht")
    tap_text(nodes, "Close", "Schließen", out=out)


def reader_smoke(out: Path, source: Path, steps: list[str]) -> None:
    fixture = json.loads((source / "fixture.json").read_text())
    verify_reader_copy(source / "books", fixture, edited=False)
    import_archive(out, source / "reader-18.age", source / "reader-18-recovery-key.txt", "reader18")
    steps.append("numbered archive/key steps wait for taps, retain archive name and retry both wrong-file choices")
    adb("root")
    adb("wait-for-device")
    roots = adb("shell", "find", f"/data/user/0/{PKG}", "-type", "d", "-name", "books").splitlines()
    if len(roots) != 1:
        raise RuntimeError(f"expected one app book directory, found {roots}")
    remote = roots[0].strip()
    imported = out / "reader18-imported"
    adb("pull", remote, str(imported))
    candidates = list(imported.glob("*.db"))
    if len(candidates) != 1:
        raise RuntimeError(f"expected one imported book, found {len(candidates)}")
    fixture["book_id"] = candidates[0].stem
    verify_reader_copy(imported, fixture, edited=False)
    steps.append("schema-18 archive imported through system picker, preview and confirmation")
    nodes = checkpoint(out, "reader18-library", fixture["title"])
    labels = (f"{fixture['title']} Imported copy", f"{fixture['title']} Importierte Kopie")
    tap_text(nodes, *labels, out=out)
    nodes = checkpoint(out, "reader18-prose", "Surrounding prose")
    tap_text(nodes, "Read endnote 1", "Endnote 1 lesen", out=out)
    checkpoint(out, "reader18-note", "Retained note")
    nodes = hierarchy(out, "reader18-note-open")
    tap_text(nodes, "Read endnote 1", "Endnote 1 lesen", out=out)
    nodes = wait_nodes(out, "reader18-figure", lambda found: any(
        node.get("class") == "android.widget.Image" and "Retained alternative" in node_text(node)
        for node in found), 45)
    if not has(nodes, "Retained caption"):
        raise RuntimeError("figure caption is not displayed")
    # Android omits CSS-generated separator text from its accessibility tree.
    # Inspect this screenshot for the three asterisks between figure and prose.
    screenshot(out, "reader18-displayed")
    steps.append("native endnote body, loaded figure and caption displayed; scene-break screenshot captured")
    tap_text(nodes, "After break", out=out)
    wait_input(out)
    # Android MOVE_HOME selects a safe prose position without touching an atom.
    adb("shell", "input", "keyevent", "KEYCODE_MOVE_HOME")
    type_token("ReaderEdit18")
    checkpoint(out, "reader18-edited", "ReaderEdit18")
    checkpoint(out, "reader18-saved", "Saved on this device", "Auf diesem Gerät gespeichert")
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    adb("shell", "am", "force-stop", PKG)
    pulled = out / "reader18-after"
    adb("pull", remote, str(pulled))
    verify_reader_copy(pulled, fixture, edited=True)
    steps.append("saved database remains schema 18 with exact atoms, registry and original")
    adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
    nodes = checkpoint(out, "reader18-reopened-library", fixture["title"])
    tap_text(nodes, *labels, out=out)
    nodes = checkpoint(out, "reader18-reopened-prose", "ReaderEdit18")
    tap_text(nodes, "Read endnote 1", "Endnote 1 lesen", out=out)
    nodes = checkpoint(out, "reader18-reopened-note", "Retained note")
    tap_text(nodes, "Read endnote 1", "Endnote 1 lesen", out=out)
    wait_nodes(out, "reader18-reopened-figure", lambda found: any(
        node.get("class") == "android.widget.Image" and "Retained alternative" in node_text(node)
        for node in found), 45)
    screenshot(out, "reader18-reopened-displayed")
    steps.append("surrounding edit, endnote and loaded figure survived process death and reopen")


def schema17_smoke(out: Path, source: Path, steps: list[str]) -> None:
    import_archive(out, source / "book.age", source / "recovery-key.txt", "schema17")
    nodes = checkpoint(out, "schema17-library", "Harbour")
    tap_text(nodes, "Harbour Imported copy", "Harbour Importierte Kopie", out=out)
    nodes = checkpoint(out, "schema17-prose", "The tide waited.")
    tap_editable(nodes, out=out)
    adb("shell", "input", "keyevent", "KEYCODE_MOVE_HOME")
    type_token("PhoneEdit17")
    checkpoint(out, "schema17-edited", "PhoneEdit17")
    checkpoint(out, "schema17-saved", "Saved on this device", "Auf diesem Gerät gespeichert")
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    adb("shell", "am", "force-stop", PKG)
    adb("root")
    adb("wait-for-device")
    roots = adb("shell", "find", f"/data/user/0/{PKG}", "-type", "d", "-name", "books").splitlines()
    if len(roots) != 1:
        raise RuntimeError(f"expected one app book directory, found {roots}")
    pulled = out / "schema17-imported"
    adb("pull", roots[0].strip(), str(pulled))
    databases = list(pulled.glob("*.db"))
    if len(databases) != 1:
        raise RuntimeError("schema-17 import did not publish exactly one book")
    with closing(sqlite3.connect(databases[0])) as connection:
        if connection.execute("PRAGMA user_version").fetchone()[0] != 17:
            raise RuntimeError("schema-17 import changed user_version")
        if not any("PhoneEdit17" in row[0] for row in connection.execute("SELECT body FROM doc")):
            raise RuntimeError("schema-17 surrounding prose edit was not saved")
    if any(path.name.endswith(".point") or path.name.startswith((".garret-backup.stage-", ".format-upgrade")) for path in pulled.rglob("*")):
        raise RuntimeError("Android retained an unexpected upgrade copy")
    adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
    nodes = checkpoint(out, "schema17-reopened-library", "Harbour")
    tap_text(nodes, "Harbour Imported copy", "Harbour Importierte Kopie", out=out)
    checkpoint(out, "schema17-reopened-prose", "PhoneEdit17")
    steps.append("schema-17 archive imported through picker and confirmation, prose edited and saved, process restarted and edit reopened, user_version remains 17 with no upgrade copy")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apk", type=Path)
    parser.add_argument("evidence", type=Path)
    parser.add_argument("--locale", choices=("en", "de"), default="en", help="device language for localized transfer checks")
    fixtures = parser.add_mutually_exclusive_group()
    fixtures.add_argument("--reader-fixture", type=Path, help="reader-fixture output directory (fresh emulator only)")
    fixtures.add_argument("--schema17-fixture", type=Path, help="schema-17 transfer fixture directory (fresh emulator only)")
    args = parser.parse_args()
    if not Path("/.dockerenv").is_file():
        parser.error("run in the isolated garret-android-emulator Docker container")
    apk = args.apk.resolve(strict=True)
    out = args.evidence.resolve()
    out.mkdir(parents=True, exist_ok=True)
    if not apk.is_file():
        parser.error("APK is not a regular file")
    with apk.open("rb") as file:
        digest = hashlib.file_digest(file, "sha256").hexdigest()
    nonce = digest[:8]
    book = f"Smoke227{nonce}"
    first = f"First227{nonce}"
    second_title = f"Second227{nonce}"
    second = f"SecondText227{nonce}"
    result: dict[str, object] = {"apk_sha256": digest,
                                 "package": PKG, "system_image": IMAGE, "steps": [], "status": "FAIL"}
    steps: list[str] = result["steps"]  # type: ignore[assignment]
    with tempfile.TemporaryDirectory(prefix="write227-") as temporary:
        temp = Path(temporary)
        env = os.environ.copy()
        env["ANDROID_AVD_HOME"] = str(temp / "avd")
        env["ANDROID_USER_HOME"] = str(temp / "android-user")
        Path(env["ANDROID_AVD_HOME"]).mkdir()
        Path(env["ANDROID_USER_HOME"]).mkdir()
        emulator = None
        try:
            run("avdmanager", "create", "avd", "-n", "write227", "-k", IMAGE,
                "--device", "pixel_6", "--force", env=env, timeout=90, answer="no\n")
            with (out / "emulator.log").open("w") as log:
                emulator = subprocess.Popen(("emulator", "@write227", "-no-window", "-no-audio",
                    "-no-boot-anim", "-no-snapshot", "-no-snapshot-save", "-gpu", "software",
                    "-memory", "3072", "-cores", "8", "-port", "5554"), env=env, stdout=log, stderr=subprocess.STDOUT)
            adb("wait-for-device", timeout=180)
            deadline = time.monotonic() + 180
            while time.monotonic() < deadline:
                if adb("shell", "getprop", "sys.boot_completed").strip() == "1":
                    break
                if emulator.poll() is not None:
                    raise RuntimeError(f"emulator exited early ({emulator.returncode})")
                time.sleep(2)
            else:
                raise RuntimeError("emulator did not finish booting")
            result["emulator_version"] = run("emulator", "-version", env=env).splitlines()[0]
            result["android_release"] = adb("shell", "getprop", "ro.build.version.release").strip()
            result["android_api"] = adb("shell", "getprop", "ro.build.version.sdk").strip()
            steps.append("fresh API 36 emulator booted")
            if args.locale == "de":
                adb("root")
                adb("wait-for-device")
                adb("shell", "setprop", "persist.sys.locale", "de-DE")
                adb("shell", "settings", "put", "system", "system_locales", "de-DE")
                adb("shell", "setprop", "sys.boot_completed", "0")
                adb("shell", "stop")
                adb("shell", "start")
                adb("wait-for-device", timeout=180)
                deadline = time.monotonic() + 120
                while time.monotonic() < deadline:
                    if adb("shell", "getprop", "sys.boot_completed").strip() == "1":
                        break
                    if emulator.poll() is not None:
                        raise RuntimeError(f"emulator exited during locale restart ({emulator.returncode})")
                    time.sleep(1)
                else:
                    raise RuntimeError("Android did not finish restarting after the locale change")
            result["locale"] = args.locale
            adb("install", "-r", str(apk), timeout=120)
            adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
            nodes = checkpoint(out, "01-library", "Your books", "Deine Bücher")
            steps.append("APK installed; book library rendered")

            if args.reader_fixture or args.schema17_fixture:
                checkpoint(out, "01-ready-library", "Import archive", "Archiv importieren")
                steps.append("transfer checks started on first launch without an app restart")
                if args.reader_fixture:
                    reader_smoke(out, args.reader_fixture.resolve(strict=True), steps)
                else:
                    schema17_smoke(out, args.schema17_fixture.resolve(strict=True), steps)
                result["status"] = "PASS"
                return 0

            tap_editable(nodes, out=out)
            nodes = type_checked(out, "02-book-title", book, steps)
            tap_text(nodes, "Create book", "Buch erstellen", out=out)
            nodes = checkpoint(out, "03-created-book", "Outline", "Gliederung")
            steps.append("book created and opened")
            tap_editable(nodes, out=out)
            type_checked(out, "04-first-text", first, steps)
            checkpoint(out, "05-first-saved", "Saved on this device", "Auf diesem Gerät gespeichert")
            steps.append("first scene text entered and saved")

            nodes = hierarchy(out, "06-before-outline")
            tap_text(nodes, "Outline", "Gliederung", out=out)
            nodes = checkpoint(out, "07-outline", "Add scene", "Szene hinzufügen")
            tap_editable(nodes, out=out, last=True)
            nodes = type_checked(out, "08-scene-title", second_title, steps)
            tap_text(nodes, "Add scene", "Szene hinzufügen", out=out)
            nodes = checkpoint(out, "09-created-scene", second_title)
            steps.append("second scene created and selected")
            tap_editable(nodes, out=out)
            type_checked(out, "10-second-text", second, steps)
            checkpoint(out, "11-second-saved", "Saved on this device", "Auf diesem Gerät gespeichert")
            nodes = hierarchy(out, "12-second-outline-ready")
            tap_text(nodes, "Outline", "Gliederung", out=out)
            nodes = checkpoint(out, "13-scene-switch", "Scene 1", "Szene 1")
            tap_text(nodes, "Scene 1", "Szene 1", out=out, scene=True)
            checkpoint(out, "14-first-scene-restored", first)
            steps.append("scene switch restored first scene text")

            adb("shell", "input", "keyevent", "KEYCODE_HOME")
            time.sleep(3)
            adb("shell", "am", "force-stop", PKG)
            steps.append("app backgrounded and force-stopped")
            adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
            nodes = wait_nodes(out, "15-reopened-library", lambda found:
                               has(found, "Your books", "Deine Bücher") and has(found, book), 45)
            screenshot(out, "15-reopened-library")
            tap_text(nodes, book, out=out)
            checkpoint(out, "16-reopened-first", first)
            nodes = hierarchy(out, "17-reopened-outline-ready")
            tap_text(nodes, "Outline", "Gliederung", out=out)
            nodes = checkpoint(out, "18-reopened-scenes", second_title)
            tap_text(nodes, second_title, out=out, scene=True)
            checkpoint(out, "19-reopened-second", second)
            steps.append("both scenes and text survived process death and reopen")
            result["status"] = "PASS"
            return 0
        except Exception as error:
            result["failure"] = str(error)
            try:
                screenshot(out, "failure")
                hierarchy(out, "failure")
                (out / "logcat-tail.txt").write_text(adb("logcat", "-d", "-t", "500"))
                pid = adb("shell", "pidof", PKG).strip()
                if pid:
                    (out / "app-logcat.txt").write_text(adb("logcat", "-d", "--pid", pid))
                root_reply = adb("root", timeout=20)
                (out / "adb-root.txt").write_text(root_reply)
                adb("wait-for-device", timeout=30)
                (out / "app-files.txt").write_text(adb("shell", "ls", "-lR", f"/data/user/0/{PKG}"))
            except Exception:
                pass
            return 1
        finally:
            (out / "result.json").write_text(json.dumps(result, indent=2) + "\n")
            if emulator is not None:
                try:
                    (out / "activity-events.txt").write_text(adb("logcat", "-b", "events", "-d"))
                    (out / "logcat.txt").write_text(adb("logcat", "-d"))
                except Exception:
                    pass
                try:
                    adb("emu", "kill", timeout=10)
                except Exception:
                    pass
                emulator.terminate()
                try:
                    emulator.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    emulator.kill()


if __name__ == "__main__":
    raise SystemExit(main())
