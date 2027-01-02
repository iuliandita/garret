# Changelog

User-visible changes in each published alpha. Downloads, checksums and
signatures are on [GitHub Releases](https://github.com/iuliandita/garret/releases).
Read [compatibility and recovery](docs/COMPATIBILITY.md) before upgrading, and
keep a backup of your books before trying a new version.

## 0.0.13 - 2027-01-02

- Figures and their captions can each be placed left, center or right, in the
  editor and in PDF, EPUB, Word and Markdown package exports.
- Text typed in side panels, comments, the synopsis, the cast and the timeline
  is kept while a book loads, saves or closes, or garret asks before it is
  dropped. On macOS, Quit in the application menu asks first too.
- Comments, endnotes and proposals stay with their passage through edits, undo
  and restores. A comment whose passage is gone is kept and marked.
- Find and replace changes only the matches it shows, leaves endnotes, captions
  and alternative text alone, and says how many it left.
- Word and Markdown imports keep more text, notes, symbols, equations and
  titles, and the import report names what was left out.
- Exports keep scene breaks, emphasis, line breaks and note numbers through a
  round trip, and never replace a file that is a book.
- Every offered book font ships with garret and is embedded in the PDF proof, so
  page breaks can move where a substitute was used before.
- Readable-folder updates replace files whole and pick up after an interruption;
  files edited outside wait for your review.
- Recovery points, encrypted archives and moved books survive interruptions, and
  the recovery status names a book that could not be restored. Salvage recovers
  more damaged text and names what is missing.
- Word counts, sessions and statistics stay right across books, days and clock
  changes, and large books respond faster.
- Android shows the same note numbers as desktop, says why a book stays shut, and
  no longer requests network permission.
- Preferences says when no spelling dictionary is installed.
- Commands refuse repeated options and ones that do not apply to them; scripts
  that passed extra options need them removed.
- The book schema is unchanged from 0.0.12. A scene with a figure or caption
  placed left or right does not open in 0.0.12 or earlier.

## 0.0.12 - 2026-11-06

- Pictures, the readable folder and salvage refuse symbolic links and other
  link types instead of following them; salvage records them as losses.
- A save made while the readable folder's changes are being accepted is kept
  instead of being settled over.
- Review copies get the same pen-name check as other exports.
- Statistics CSV exports keep text that starts like a spreadsheet formula as
  plain text.
- Images in EPUB, PDF proof, Word and Markdown package exports drop embedded
  metadata such as camera details and location; your originals stay unchanged.
- DOCX imports bound note expansion, and long Markdown imports with unclosed
  emphasis stay fast.
- New application data is created private to your user account on Linux and
  macOS; existing files keep their permissions.
- A second launch checks that the running instance belongs to you before
  handing over.
- The desktop window stays on the app's own pages and refuses page-opened
  windows; pasted HTML is checked in an inert document.
- Windows refuses import file names that contain a colon.
- The stored book format is unchanged from 0.0.11.

## 0.0.11 - 2026-11-05

- A DOCX import's loss report stays on screen until dismissed and can be shown
  again from Books > Import report.
- A day spent cutting reads "846 cut today" instead of a negative typed count.
- Side panels and the publishing preview make room beside the prose, the
  outline steps aside when needed, and a panel takes the whole window when no
  split fits.
- Encrypted backups read folder, key, then Make encrypted archive; device
  transfer has its own disclosure. The footer popover offers Encrypted backups.
- Revision tasks and Who appears where open their scenes. Cards shows parts and
  chapters as headings. Ctrl+P shows each result's parent path.
- The library shows the shelf before a one-line summary, with Import and
  Restore beside New book, and each book's series and universe.
- The PDF proof centres its byline and sets paragraphs ragged-right; new fiction
  designs default to the bundled Crimson Pro. PDF margins follow the mm/in
  choice.
- Readable folder and Copies are used everywhere. German uses formal address
  and Strg. Menus fit their labels; Focus mode, Show outline and Export for an
  editor (Word) have menu entries; the shortcuts command opens Help at the key
  table.
- Empty scenes show a quiet "Start writing here.", selection and keyboard focus
  look different, and the four revision marks have distinct shapes.
- The stored format is unchanged from 0.0.10.

## 0.0.10 - 2026-10-19

- A figure at the end of a scene always has a writable paragraph after it, so
  you can keep typing below a picture.
- Alternative text sits on the image instead of showing as a second caption.
  A figure without a description is marked.
- Publishing without alternative text names Figure properties instead of a
  generic "That could not be finished" error.
- The EPUB preview shows pictures, including after a refresh. A failed preview
  refreshes again once the book renders.
- The stored format is unchanged from 0.0.9.

## 0.0.9 - 2026-10-19

- The format 18 upgrade question works when a book is opened from the library.
  In 0.0.8 its buttons did nothing, so older books could not be opened there.
- The library menu matches the book view: New book, Open book, Import,
  Encrypted backups, Preferences, the privacy lock, Help and Quit.
- Preferences and Help open in front of the library.
- The saved-words summary shows by default and can be turned off in
  Preferences > Application.
- Series, universe and project type are pill selectors, and each book on the
  desk and shelf shows its project type.
- The stored format is unchanged from 0.0.8.

## 0.0.8 - 2026-10-19

- Native Windows arm64 installers and portable archives. Windows on ARM no
  longer runs garret through x64 emulation.
- The checksum manifest is signed with the published key. Signing,
  attestation and upload run as separate release jobs.
- Every published package is installed and launched on its own platform in CI
  after release.
- On Android, book transfer stays available after the system recreates the
  screen.
- The stored format is unchanged from 0.0.7.

## 0.0.7 - 2026-10-18

- Endnotes, scene breaks and pictures in the text on desktop. Endnotes open a
  small editor and are numbered by book, chapter or story. Pictures get a
  width, caption and alternative text, with a warning when they would print
  below 300 dpi.
- EPUB, PDF, DOCX and Markdown exports include them.
- Using them upgrades a book to schema 18 after consent and a verified copy of
  the book from before the upgrade. Upgraded books open in 0.0.6 or later;
  0.0.5 and earlier refuse them.
- Android shows these elements and edits the text around them, but cannot add
  them and never upgrades a book itself.
- Phone import walks through the archive and recovery key step by step.

## 0.0.6 - 2026-10-18

- Desktop and Android open books that use endnotes, pictures in the text and
  scene breaks (schema 18) and keep them intact through editing, history,
  backups and transfer. New books are still created at schema 17.
- Pasting a copied image is refused with a short notice instead of inserting
  its source as text.
- In a story collection, a new scene added to an empty part creates a story
  inside that part.

## 0.0.5 - 2026-10-18

- The desktop move from the old `cc.local.app` profile folder to `garret`
  handles more cases by itself. Real conflicts are explained in plain English or
  German, with the number of books found in each folder.
- PDF proofs keep typed double and triple hyphens together.
- EPUB and DOCX exports remove control characters from titles and metadata.
- In collections, a new scene goes into the selected part's last story.
- Find results no longer repeat the prose label, References pages use a hanging
  indent, numbers are not flagged as misspelled, and statistics headings no
  longer run together.

## 0.0.4 - 2026-10-17

- Story collections in one book, with per-story author and status, and
  whole-collection or single-story export.
- Android supports books without chapters, short fiction and nonfiction.
- A lighter preview rail that mounts only nearby documents.
- Replace-all with an empty replacement no longer leaves scenes unreadable, and
  affected scenes are repaired automatically.
- The Android package is now `com.usegarret.app`, with the same signing
  certificate. It installs next to the old `cc.local.app` app; move books once
  by export and import. See [the Android notes](scripts/android/README.md).

## 0.0.3 - 2026-10-17

- Project types for short fiction and nonfiction.
- Chapter opener positions, sinks and ornaments, and a References back-matter
  page.
- A resizable preview rail with device frames.
- Windows `-setup.exe`, Linux `.deb`, `.rpm` and `.AppImage`, and macOS `.dmg`
  installers beside the portable archives. Desktop builds use the identifier
  `com.usegarret.app`.
- Releases carry signed checksums and build attestations.
- Android adds book export and import archives, scene rename and move, search,
  goals, synopsis, Bible and cast lookup, comments, and a text size setting.

## 0.0.2 - 2026-10-09

- Simpler grouped menus and contextual manuscript and Bible creation controls.
- A home icon returns to the library.
- Tabbed preferences, help on hover and keyboard focus, and custom writing
  goals.
- Optional quieter scene, chapter and part word counts. Scene counts are on by
  default; chapter and part counts are off.
- Book moves and application-data migration include recovery safeguards.

## 0.0.1 - 2026-09-30

- First public alpha for Linux and Windows x86_64, macOS Apple Silicon and
  Intel, and Android arm64/x86_64.
