# Compatibility and recovery

Webview hardening on `develop` changes no stored books, originals, settings or
archive formats. Clipboard validation keeps the existing supported paste output.
Desktop reloads stay within the app origin; proof windows keep their own policy.

SQLite schema: 18. The reader ceiling and creation/migration target share one
version constant. The 17-to-18 ladder step uses the same figure-registry SQL as
the schema-18 reader fixtures. On desktop, opening an existing book for writing requires consent before upgrading to 18;
read-only operations never migrate. Schema 19 and higher refuse before writable
setup. An existing schema-18 book keeps its registry and version unchanged.

Restores preserve format 17 (older schemas advance only to 17 for recovery
bookkeeping), or preserve an existing format 18. Open a restored format-17 book
with the previous package for rollback; the new application asks before upgrading
it again. Android creates and opens schema-17 books without upgrading or writing
an upgrade copy; existing schema-18 books remain 18. Android transfer imports
preserve the source schema (17 stays 17; 18 stays 18), without modifying the archive.
Android has no upgrade consent prompt.

A synopsis that cannot be read from a damaged book is reported as an error and
is never replaced by what is typed in its place. The phone refuses to import a
book with no scene outside the trash, and applies the 512 MiB limit to the packed
copy rather than to the size of the working database.

Before an older book opens for writing on desktop, an app-owned dialog explains
the format change and requires an upgrade decision. Startup defers that opening
until the interface can ask. Consent first retains a complete verified `.point`
bundle beside the book, including history, cast/cover originals and retained
research. A missing original blocks migration. Failed attempts clean up their own
stages and incomplete output; unrelated stages do not block retries. Free space is
checked when available; an unavailable capacity query leaves write-time failure
handling in charge. A process crash can leave a private `.garret-backup.stage-*`
directory. It does not block retries and is not reaped automatically. After closing
every garret process, inspect abandoned stages and remove only stages whose
contents are no longer needed; they can contain plaintext writing and originals.
Completed `.point` bundles are separate and must be kept. Cancel keeps the book at
its previous format. Originals remain untouched. Keep the complete database,
adjacent originals and profile before upgrading an installation, and try a
disposable copy first.

Desktop authoring supports plain-text endnotes and explicit scene breaks.
Choose Edit > Insert or edit endnote, or press Ctrl+Alt+N (without Shift); this
chord is reserved for endnotes in both interface languages. A numbered reference
also opens the anchored textarea. Enter inserts a newline; Save commits one
isolated undo step; Cancel or Escape discards the draft. A failed save keeps the
draft available. Leaving a scene or book requires Save, Discard or Cancel.
Edit > Endnote numbering chooses book, chapter or story; editor and publication
numbers derive from that scope and the manuscript reading order. Collections
default to story numbering. Android shows the same numbers. Identifiers remain stable through edit and undo.

Edit > Insert scene break creates an explicit block rendered as `* * *`.
Literal typed asterisks remain ordinary prose. Select a note or break and choose
Edit > Delete selected note, figure or scene break to delete it; undo and redo retain
its content. Edit > Insert or edit figure opens the native PNG/JPEG picker;
each insertion retains an independent, durable original and registers it before
placing the figure. Cancel leaves no placement and retains an already copied
original. Figure properties are available on the figure and through the Edit
menu. Full text width, half text width and a separate interior page are supported,
with caption and alternative text. The figure and its caption can each be placed
left, center or right; the editor, the phone, PDF, EPUB and Word show it. Centered
is the default and is not stored, so a book without other placements opens in
0.0.12 as before. Version 0.0.12 and earlier cannot open a scene with a figure
placed left or right, and refuse a Markdown package holding one; choose Center for
both before sharing with an older version. Saving or editing is one isolated undo step.
Empty alternative text may be saved as a draft, but blocks publication.
Properties estimate print DPI from the oriented pixels and book dimensions;
the PDF proof measures the actual placed size, including caption space. Below
300 DPI warns; below 200 DPI is flagged. Originals are never automatically removed.
Retention checks count and total bytes before decoding a newly picked image.
A crashed import can leave originals without a database; a later creation skips
that occupied name and preserves the orphaned originals for inspection. A figure
preview blocked by a failed save reports that save failure rather than claiming
the original is missing.

Android can read notes, figures and scene breaks; open a numbered note to read
its body; edit surrounding prose; save, close and reopen; and import/export a
complete archive. Android cannot insert, edit, delete, duplicate or reorder these
atoms through its editor. Its UI retains the reader's atom-preservation guard.
Android checks schema first, then book type: absent, novel, short, nonfiction
and collection are supported; empty and unknown presets refuse. Desktop can
retain an unknown preset, but it cannot send it as a supported mobile book.

For a device copy, use Books > Copies > Transfer to another device > Export book for another device and
check the app version on the receiving device first. Android export requires
the same explicit capability check. Unknown capability refuses; update or check
the receiving app before retrying. The host checks the source schema before
preset support and before opening destination pickers. The 0.0.6 capability
supports format 18 and all four current book types; the legacy capability stops
at 17 and novels. These are manual version checks, not device discovery or sync.
The receiving app opens up to 512 MiB of book data, so a larger book is refused
before anything is saved.
Ordinary recovery and encrypted backup creation remain available independently.
The recipient rechecks the staged database before publishing a separate book.

Complete backups, encrypted archives, restores and transfers retain schema 18,
exact atom payloads, history and registered originals. Markdown packages, EPUB,
DOCX and PDF use the shared publication plan. Empty figure alternative text
blocks publication; missing or changed originals refuse. DOCX and marked
Markdown imports preserve plain-text endnotes and explicit breaks. Figure-package
import verifies and retains relative originals before publishing the separate book.
A figure without a caption has no caption line in the package; 0.0.12 and earlier
refuse such a package, while older packages still open. The same goes for a
caption with spaces around it, which now leaves them out of the visible line.
New-format readable-folder copies require schema 18 and carry `document_format: 18`,
notes, captions and relative hashed originals beside each scene. They are one-way:
marker removal does not allow inbound replacement of atom-bearing scenes. Ordinary
scenes remain bidirectional. Pauses, conflict copies and undo protections remain;
changed asset bytes are retained and refuse replacement. Blank-alt drafts remain
readable-folder copies while publication still refuses them. Salvage retains readable notes, figure links, breaks,
verbatim JSON for affected current/named documents and registered originals;
automatic-version drops remain reported. Salvage is not a downgrade route.

Apps 0.0.5 and earlier refuse schema 18. Release 0.0.6 reads and preserves it,
including new writing in surrounding prose, but has no atom authoring. Release
0.0.7 adds endnote, scene-break and figure authoring on desktop; Android 0.0.7
still reads them without authoring. To roll
back, keep the upgraded book separately and restore the complete pre-upgrade
schema-17 copy as a separate book with the previous package. Writing after
upgrade is absent from that copy. Never lower `user_version`, overwrite the
newer book or delete its originals. A schema-18 archive cannot restore into a
schema-17 app; update the receiver or use the retained pre-upgrade copy.

Host tests cover migration, cancellation, incomplete-copy refusal, independent
originals, history, transfer checks and schema-specific writes. Interface tests
cover isolated note undo, failed drafts and explicit scene-break deletion.
`scripts/android/reader-fixture OUTPUT_DIRECTORY` generates a synthetic encrypted
archive and separate key for reader qualification. The owner has qualified the
0.0.6 reader on a physical phone. Android authoring and Windows/macOS native
qualification remain separate work. First-launch Android activity recreation
is tracked in [issue 403](https://github.com/iuliandita/garret/issues/403).
`design-apply` requires schema 18; older books require consented migration first.
Batch saves and retained-document validation share one schema/registry read.

Cast and cover pictures are regular files in a real adjacent
`<stem>.pictures` directory. The app refuses symlinked or non-regular originals
and thumbnail entries, and a symlinked pictures directory; a missing thumbnail
is regenerated, and so is one made before its original last changed. It names the size and date of that
original, so a change in either is noticed. Hard-linked originals that the app shared between equal
attachments stay readable. Existing books need no changes and no database
migration runs. Salvage records unreadable cast pictures and covers as losses and keeps the
other readable content. Keep the closed database, adjacent originals and
profile before upgrading; rollback uses a separate complete copy with the
previous package. Linux tests cover these file rules; native Windows and macOS
qualification remain separate.

Proof paginator test diagnostics use isolated temporary profiles and timestamped
phase logs. They do not change PDF output, stored books, profile migration, or
the application's rendering settings.

Shared restore normalization, preset validation, and canonical UUID checks retain
their existing acceptance rules and errors. These helper cleanups add no migration
and leave stored books, transfer formats, and rollback requirements unchanged.

The schema-18 reader shares figure UUID validation and one reader-version export.
Legacy-node refusal and picture-paste detection retain their existing acceptance
rules, including the file-list fallback. These cleanups do not enable authoring,
change stored data, or add migration, backup, upgrade, or rollback steps.

EPUB, DOCX, and Markdown packages and the PDF proof use publication copies of
PNG/JPEG figures; the EPUB front cover uses one too.
These copies omit embedded EXIF, XMP, IPTC, comments, PNG text, and timestamps;
JPEG keeps a minimal orientation-only EXIF record when rotation or reflection is
needed. PNG color profiles, gamma, chromaticity, and rendering chunks remain.
Publication asset filenames use the SHA-256 of the filtered bytes. Stored figure
and cover originals, their registry hashes, backups, and recovery copies remain
unchanged; there is no schema migration. The preflight's publication image
metadata check reports checked only after preparing image copies, and reports
nothing to check for a publication without images.

EPUB and DOCX exports replace vertical tabs and form feeds with spaces and remove
the other XML 1.0-forbidden characters from prose, item and book titles, contents
labels, collection bylines, and EPUB author, sort name, publisher, and rights in
the exported copy. Front and back matter, including References, use the same
cleanup. Prepared publication exports also clean note bodies, captions,
alternative text, and note headings; production publication uses the same cleanup.
The export result adds `xml_characters_removed`, counting both replacements and
deletions; the interface and CLI explain a nonzero count in plain language.
Stored prose, titles, metadata, marks, history, and ordinary XML
whitespace remain unchanged. Fixtures without these characters retain identical
output bytes. Identity preflight inspects cleaned prose, titles, names, and metadata. Export
word counts inspect the cleaned prose.
Markdown and PDF prose are unchanged by this cleanup.
Each source field is counted once even when repeated in headings, navigation,
or OPF metadata. DOCX emits no core/app properties, headers, or footers.
Markdown and PDF titles and metadata are unchanged by this cleanup.

Backup reports figure references in live, bin, and retained history bodies even
when a schema-17 database lacks the registry table. An unreadable row with a
safe figure UUID retains both PNG and JPEG filename candidates in the incomplete
inventory so any available originals are copied. Missing candidates remain gaps;
this never certifies damaged metadata. Salvage reports an existing unsafe or
unreadable pictures directory even with no registered figures. Without a registry
table, bodies without the substring `figure` bypass reference parsing.

Only a format marker on the first line selects the garret Markdown dialect
(with an optional BOM). Unmarked files containing garret comments import as
ordinary Markdown. A Markdown package requires filesystem hard links; the host
probes support before staging originals or creating the published assets folder.
An unsupported filesystem produces a plain refusal and leaves no probe debris.
Probe-file cleanup failures also attempt to remove the empty staging directory.
Existing uncertain publication stages remain retained for inspection.

Replace-all still refuses a body with unknown marks and rolls back the whole
transaction, including its snapshot and history rows. Readability fixtures pin
explicit exceptions independently of the structural validator.

PDF figures have a 0.6em top margin, included in their page-fit calculation.
EPUB already gives figures 1.5em vertical margins. Legacy proof output is unchanged.

Prepared PDF publication reuses the shared scoped publication plan for endnotes,
figures, captions, and scene breaks. Notes follow their scope, never the bottom
of a page. Full and half figures fit within the text column; page figures use a
separate interior leaf with normal margins and a folio. Images preserve their
decoded aspect ratio without crop or bleed. Captions have 0.4em of space above
and use 0.9em type in PDF and EPUB. Images shrink to retain that caption size,
and an unfit caption refuses the proof. Pagination waits only for figure image
decoding; failed figure decoding refuses the proof under the existing timeout.
Covers are never passed to `decode()`, preserving legacy partial-image painting
for truncated originals. Damaged legacy covers remain non-fatal. A heading group
directly before an interior plate travels with it.
Legacy prose rendering and existing proof fixtures retain their behavior.

From release 0.0.11 the PDF proof sets paragraphs ragged-right, because the
renderer's hyphenation dictionaries are not guaranteed, and says so in its note;
EPUB paragraphs request hyphenation from the reading system. New fiction designs
default to Crimson Pro, which garret ships and embeds in the proof. Stored
designs keep their chosen face; EPUB names the face but does not embed it.
After release 0.0.12 every offered book font ships with garret and is embedded in
the proof, so page breaks can move where a substitute was used before.

An advisory native Windows CI probe exercises the existing GUI PDF renderer and
destination writer on a disposable seeded sample. It records page and leaf
counts, requested trim dimensions, font resolution, and bounded diagnostics;
downloaded output still needs geometry, text, and visual inspection. This adds
no book migration or Windows CLI PDF support. Keep closed-book backups and
adjacent originals before upgrading; rollback uses the previous package with a
separate complete copy. Runner verification does not qualify other WebView2
versions, font installations, or individual machines.

The paginator reports effective DPI for each figure from oriented pixels and its
actual placed size. Below 300 DPI is a warning; below 200 DPI is also flagged.
These advisories do not block publication. A 1200 by 1800 image is 300 DPI at
4 by 6 inches, 200 DPI at 6 by 9, and 150 DPI at 8 by 12. Decoded image dimensions
determine whether pixel axes swap before calculation. WebKit applies JPEG EXIF
rotation but retains raw PNG dimensions for PNG eXIf; the proof follows that
displayed geometry. EPUB retains the original PNG and DOCX uses its raw drawing
dimensions. Preview reports include per-placement `figures`
with item and instance IDs, DPI, warning, and flag values. Existing schema-18
books can publish these nodes. Release 0.0.6 keeps authoring disabled and creates
schema 17; release 0.0.7 activates authoring on desktop, creates schema 18 and requires
consent before upgrading existing writable books. Native Linux output is exercised under a virtual
display; Windows and macOS layout qualification remains external.

Release 0.0.6 imports DOCX as prose and reports omitted notes and pictures.
Release 0.0.7 converts footnotes and endnotes to owned plain-text endnotes;
note formatting and unsupported pictures remain counted losses. Keep the original
DOCX to retain its formatting and pictures. Release 0.0.11 keeps a non-empty loss
count on the imported book as an optional `import.losses` row in its existing
metadata table, so Books can show the report again; there is no schema change,
older builds ignore the row, and a damaged row is dropped rather than refusing
the book. Import creates a separate current-format
book. Back up closed books and adjacent originals; rollback uses the previous
package with a separate complete pre-upgrade copy.

After release 0.0.12, DOCX import reads UTF-8 and UTF-16 parts and refuses other
encodings and packages without a document body, instead of making an empty book.
Where Word stores one piece of content in several versions, one is imported. A
numbered list that matches the later headings but carries a note is kept as
prose. Headings after a second title stay in file order. Markdown import takes
the book name from the first heading only when that is also the single top one;
otherwise the file name is used and every heading stays. The CLI JSON result
adds `derived_contents`, the heading of a generated contents page left out, and
always prints the full path of the new book. Books imported earlier do not
change; import the file again to get text an older version left out.

Word import also keeps the base text under a phonetic guide and counts the
dropped readings (`phonetic_guides` in the CLI loss object), reads a positional
tab as a space, and ignores a page or column break at the edge of a paragraph.
A character inserted from a symbol font is kept where its Unicode form is known:
all of Symbol, and the arrows and faces Word puts in from Wingdings. Any other
leaves U+FFFD in the text and is counted as `symbols` in the CLI loss object.
An equation is written on one line with signs for its layout, as in `(a+b)/2` or
`x^2`, and counted as `equations`. An empty cell of a matrix keeps its place, and
a bar stays over or under its letters. Parentheses keep a power or a fraction
apart from a number beside it, as in `(x^2)3`. A file embedded in or linked from the document
is left out and counted as `embedded`. Two note numbers that differ only in
leading zeros name the same note.
A paragraph whose end is a tracked deletion joins the next one, as it does in
Word once the change is accepted, in notes too. A blank title or first heading
leaves the book named after the file. The import report also counts tracked changes
inside notes, comments placed at a point, and numbering that comes from a
paragraph's style; a heading style's own numbering is not counted.
Word exports that hold notes, pictures or explicit scene breaks mark each scene
break with a `scene break` paragraph style, which import turns back into a scene
break; asterisks typed by hand stay text. The contents page of an exported collection
carries a mark: a `contents entry` paragraph style in Word, a hidden comment in
Markdown. Import leaves a marked page out while its lines still match the
headings below it, and each name in brackets the line printed under that heading; a page you wrote or added to, or one exported by an older
version, stays. Markdown
exports separate touching bold and italic text with `*` and `_`, and escape a
colon after a note that opens a line.

The contents of an EPUB, PDF or Word file leaves out scenes without a title.

An EPUB or Word file that would need more than 65,535 parts or 4 GB is refused
before anything is written. PDF proofs are made on Linux and Windows only; on
macOS the app says so before asking for a file name. On Windows they need the
app window, so the command line refuses them.

New pen names get an id with a random ending, so no later pen name can take the
id of a removed one. Older ids could be reused, so a book pinned to one is tied
to its pen name only while the name, its sort form or an alias still matches.
After renaming such a pen name, pin the book again or add the old name as an
alias; until then the check reports the new name. The pen name check also covers
the rights and imprint lines an export writes. Existing ids are not changed.

Prepared DOCX publication uses the shared plan for native endnotes, scoped
numbering, inline pictures, captions, alternative text, and scene breaks. Legacy
DOCX bytes remain unchanged. Scoped publications include section restart settings and native
custom note marks so readers that ignore those settings still display the plan's
numbers. Those custom labels are fixed at export; after editing notes, export
again to derive their numbering. LibreOffice opens native notes with these
labels but collects them at the document end rather than each section end.
Microsoft Word placement and editing behavior still need native qualification.

The prepared importer keeps Word footnotes and endnotes as independent owned
plain-text notes with new IDs. Prepared export/import preserves note-body
whitespace and line breaks without adding marker text. It reports affected-note
counts separately for
flattened formatting, missing bodies (empty notes retained), and dropped note
drawings. It does not preserve rich-note formatting. The interoperability fixture
was written by LibreOffice, not Microsoft Word; native Word import qualification
remains external. The CLI JSON loss object adds `note_formatting`,
`missing_note_bodies`, and `note_drawings`; human-readable notices name each loss.

Restoring a backup or transferring a book preserves legacy document bodies and
history, including empty text runs. Endnotes, scene breaks and figures in a
schema-18 book are kept. A schema-17 copy that contains them is refused, and the
refusal names the item ID. History
restores normalize empty runs before validating the body being written. Unchanged
snapshot rows and documents untouched by replace-all are left alone.

A refused save keeps the batch atomic: the interface cannot acknowledge partial
success safely. Saving stops with the scene's name in English or German, and the
unsaved text remains in the editor and pending buffers. Keep the book open and copy
the text before restarting; the phone's recovery-copy action remains available.

This describes the current source. [Published releases](RELEASES.md) are
recorded separately; a change on develop is not a published download.

New and changed prose bodies are validated before saving or restoring a
batch. Unsupported nodes, marks, and attributes are refused without changing
the book. Schema-17 books refuse endnotes, scene breaks and figures; existing schema-18 books use the preservation policy above.
This adds no migration or upgrade. Existing supported
documents remain compatible. Keep closed-book backups using the steps below;
rollback uses the previous application and a complete backup copy.

Schema 18 registers every figure original. Shared backup checks include every registered original, even when abandoned or
referenced only by the bin or automatic history, and compare its SHA-256 against
the copied database. Missing mappings, unreadable references, missing files, and
hash mismatches make a copy incomplete. Cast and cover deletion cannot remove
figure-owned originals. The archive envelope remains version 2; legacy archives
remain readable. Supporting salvage preserves unknown bodies verbatim, writes
readable notes and figure placeholders with relative original links, and retains
registered originals even when automatic text versions are omitted. Salvage
reports those omissions and layout losses; it is not an editable downgrade.
Legacy bodies retain the existing readable Markdown fallback, including unknown
marks. Read-only database integrity checks accept retained unknown text marks
and empty runs without rewriting the bodies. Atom shapes and note formats remain
strict; figure mapping and original completeness are checked separately against
the copied database. Writes to a schema-17 book and restores of a schema-17 copy
still refuse the new node types. A damaged original is copied with a
`corrupt_figure_original` loss and its recorded hash kept for diagnosis. An unreadable registry row or directory records
a loss without stopping the remaining recovery. A `-wal` or `-journal` file that
cannot be read records an `unreadable_log` loss, because the newest writing can be
in it alone. So does a `-wal` file with a damaged entry that SQLite would skip
without an error. Text with bytes that are not text is written with each of them
replaced by a mark, its stored bytes are kept beside it, and `damaged_text` names it.
A file whose version number is lower than its tables show is read by its tables and
records `damaged_schema_version`. An outline entry that lost its text records
`missing_doc`; the read-only check reports it too, so a copy of such a book counts as
incomplete and restoring it is refused with the entry's title. A body with parts that cannot be written as text, in the book or in a
named snapshot, keeps its raw bytes
beside the Markdown and records `unknown_content`. The salvage manifest adds
`figure_assets_recovered` and `figure_originals_recovered` counts, plus `figures`
for the relative registry filename, or null when no registry was recovered.

Search keeps prose, note bodies, captions, and alternative text in
separate fields. Adjacent prose paragraphs retain their searchable space;
atoms and attribute fields stop a match. Replacement refuses matches spanning
paragraph breaks and never edits attributes. Word counts
exclude attribute text and count neither references nor block atoms as words.
History compares note, caption, and alternative text separately from prose.
Review proposals retain complete atoms and refuse affected review Word handoffs.
Clipboard copies remint instance IDs and reject duplicate IDs; figure pastes and
copied atom drops are refused until original transfer is available. Phone recovery
copies retain note text, captions, alternative text, and figure placeholders, and
state that formatting, structure, and originals are omitted.

On desktop, a copied passage pastes with its endnotes, scene breaks and blank
paragraphs; each pasted endnote is a separate copy. Pasting over an existing
endnote, figure or scene break is still refused. Inserting a scene break places it
after the selected text and deletes nothing.

EPUB export includes endnotes, figures, and scene breaks. Notes use book, typed chapter, or collection-story numbering; selected
stories include only their own notes and verified originals. Figure media uses
relative hashed names and declared MIME types. Endnotes include reference links,
backlinks, and contents entries; a page-width preference is a reflowable break
hint. Bodies containing new nodes use strict publication validation, refusing
unsupported content, unresolved figures, missing or changed originals, blank
alternative text. Direct publication-plan inputs still refuse XML-forbidden
characters; EPUB/DOCX export copies clean them before building that plan. Bodies without new nodes keep the existing tolerant EPUB renderer, including
empty bodies, missing content, inline breaks, and paragraph attributes. Unknown
note-numbering metadata does not block legacy exports or preflight. Existing
sample and classic Markdown, Word, and EPUB exports retain their byte hashes. Keep the closed-book backups described below;
rollback uses the previous build and complete copy. Reader popup behavior and
native reading-system qualification remain unverified.

Markdown publication reuses the scoped publication plan for footnote
references and definitions, relative hashed PNG/JPEG assets, captions, scene
breaks, and bounded figure placement metadata. Literal footnote syntax remains
escaped prose. The matching package reader remints instance and asset IDs and
resolves originals only below the selected Markdown file's parent directory;
the selected parent is canonicalized once, so a symlinked user folder works,
while absolute paths, traversal, URLs, and symbolic links below it are refused. The desktop and
CLI import marked files with their endnotes, scene breaks and figures, including
files with a leading UTF-8 BOM or CRLF line endings. A marked file with content
they do not know is refused before a book is created.
Ordinary Markdown keeps its line-ending behavior, and a leading BOM is dropped on
import. Word output retains its existing byte hashes. Markdown output changes only
where emphasis begins or ends with a space, which now sits outside the markers, and
where a title ends in a separate run of `#`, which is escaped. Older Markdown files
still import, and older builds read the new output.

Keep a Markdown file and its adjacent `assets` folder together when sharing.
A package export stages originals beside the destination, publishes them before
the Markdown file, and refuses existing destinations or asset folders. Asset-bearing
packages refuse Export as during the pre-save check, before the native dialog can
ask about replacing a file; use Export manuscript in a folder without `assets`.
A failure after staging keeps the stage and reports its location and any partially
published assets folder; preserve both until the
outcome is known. It never overwrites an existing package to resolve a collision.

Readable folders work with endnotes, figures and scene breaks in schema-18 books.
Scenes that contain them carry `document_format: 18` front matter and relative
hashed assets, and are written one way: edit them in garret, not in the folder.
A pass that fails leaves the book untouched and the folder's status says so until
a later pass succeeds; it does not raise save-failure banners. The inbound reader retains unknown keys and refuses
every document-format marker; stored atoms also prevent acceptance after marker
removal. Ordinary books keep their existing bidirectional, pause, conflict-copy
and undo behavior. Removing a marker and importing as ordinary Markdown is a
lossy conversion, not a mirror round-trip.

Readable-folder writes, scans and cleanup refuse symlinked files or directories
below the selected folder. Keep actual files there instead of links. Manifest
paths must contain ordinary relative components; absolute paths and parent
traversal refuse the pass. Files read from the folder have the same 64 MiB cap
as manuscript imports. Oversized changed files remain unreadable and paused;
reduce or move the external file before reviewing it again. These checks do
not change the book schema or valid mirror format. Complete backups and
separate-copy rollback instructions still apply.

An update checks each file before it writes, moves or removes it. A file edited
outside stays as it is and waits for review, even when its scene moved, was
renamed or went to the trash. While such a file holds a name, another scene that
belongs there gets a numbered name (`0000-Night-2.md`). A file the application did
not write is renamed to `<name>.outside.md` before its place is used. Copies named
`.from-project.md` are replaced and removed only while they are unedited. A file
deleted from the folder is written again on the next update. Accepting a change
refuses when the file, or the scene in the book, changed after it was shown. The folder's manifest gains an
optional `copy_hash`; older versions ignore it. Pictures are checked on every
update, also for a scene paused by an outside edit: a missing one is written
again, and a changed one stops the update. A
chapter folder that cannot be read also stops it, with the error. A `.from-project.md` left by an
older version may need to be deleted by hand once its conflict is settled.

Text typed into a part's or chapter's own file is shown and cannot be taken,
because the book keeps no words there. After the words of a file with other line
endings were taken, the next update writes that file again with garret's own. Until
then the manifest's optional `accepted_hash` keeps a second save from being
reported as a conflict; an older version ignores it.

A new or restored book does not use a name that already has a pictures or research
folder. It gets the next free number instead.

On macOS, every ordinary way to quit closes the window first, so unsaved work is
written or asked about: Quit in the application menu or the Dock, logging out
and shutting down. Choosing to keep editing also cancels the logout or shutdown.
Force Quit still ends the application without that question, and so did the
Dock, logging out and shutting down in versions through 0.0.13.

Leaving a book asks before it discards text typed but not saved in the revision
plan, the cast, who appears in a scene or the comment box, and accepts no more typing there while it
closes. A research import that is refused leaves no
copy behind. Recovery reports damaged text or damaged document fields and keeps
the original body beside what it could write. A recovery point is offered without
its missing pictures only when its documents can be restored, and the recovery
status says when that is the best one there is. A point damaged after it was checked
can be restored the same way. Salvage also
writes out text whose scene it cannot tell, under a made-up name, and says so.

Before the readable folder is turned on, its pen name check reads the same text
the folder will hold, including scenes with endnotes, figures or scene breaks.
Figure originals in the folder keep what is stored inside them, such as where a
photo was taken. When both the book and a file changed, the file's words can be
taken only while the copy beside it holds the book's current text.

A file in the folder is replaced whole, so a stop in the middle of an update
leaves the old text or the new one. `.readable-mirror-written` notes what the
running update has written and goes when it ends; the next update uses it to know
its own files again. Older versions ignore it. A file saved by another program while
its replacement is being written is kept and its scene waits for your review.

A chapter's folder never ends in `.md`: one titled `Night.md` is `Night-md` there.
The folder is updated once each time a book opens.

On Windows, file and folder names in the readable folder leave out the
characters Windows does not allow (`\ : ? * " < > |`) and dots at the end of a
title. The next update renames files written under an older name. A title with a
colon may have left an empty file without an extension; it can be deleted.
Titles inside the book do not change, and other systems keep their names.

Photos that a camera stored sideways are shown and exported upright. EPUB and
PDF receive a turned copy when the picture is a PNG, Word receives one for JPEG
photos too, as a PNG of at most 2400 pixels on its longest side. The original
stays unchanged in the book. A small preview made by an older version may stay
sideways; choose the picture again to refresh it.

Reviewed Word files with changes next to repeated words now put each change
where the reviewer made it. If the changes cannot be combined into the text the
reviewer saw, the import is refused and the scene stays as it was. The name
check before an export finds a pen name whether an accent was typed as one
character or two, so a book that passed before can report a finding now.

The default `garret search book.db QUERY --json` result adds a `locators` array
to each hit, retaining the existing keys. Each locator contains `field`,
`item_id`, `instance_id`, `from`, and `to`. Consumers that require an exact key
set must accept this additive change. Ranges use UTF-16 code units, with an
inclusive `from` and exclusive `to`. Prose ranges are absolute document positions,
including structural positions, rather than offsets into flattened text or the
snippet; prose locators have a null `instance_id`. Attribute ranges for `note`,
`caption`, and `alt` are relative to the start of that field, and `instance_id`
identifies the endnote or figure. The first match of every further field or note
also has a `snippet` with its own words. This changes CLI output without a schema
migration or book conversion.

The command-line `design-apply` operation requires the exact current SQLite
schema. Open older books in the application to upgrade them before applying a
design; a preview token cannot bypass that requirement. It refuses the database
inside a recovery point before changing it.

Commands refuse repeated options, options without their value, and options and
extra arguments that do not apply to them, with exit code 1 and before opening a
file. Older versions ignored them, so a script that
passed `--json` to `export` or `restore` has to drop it. `garret import` adds
`registration_warning` to its JSON and exits with 3 when the book was saved but
the library could not record it. Do not import again in that case: the book is
at the printed path.

`garret export` exits with 3 when the stored text of a page could not be read,
and names each such page on standard error. The file is still written, with the
page's heading and nothing under it; older versions exited with 0.

A pen name file (`identities.json`) saved by a newer version of garret is
refused and left alone.

## Before upgrading

Close every instance of garret. Make a separate copy of each manuscript's
`.db` together with its adjacent `.pictures` and `.research` folders. Keep
the old application package and a copy of its settings and recovery folder.
Keep encrypted archive recovery keys separately. A database-only copy omits
original pictures and research; a recovery point on the same device does not
protect against losing that device.

## Upgrade and compatibility

For installed builds, close garret and run the new installer or use your package
manager to upgrade. Removal keeps manuscripts, settings and recovery data; it
does not replace a backup. For portable builds, extract into a separate folder,
keeping the interface
files beside the executable or inside the macOS bundle. First open a disposable
copy of a book and check its prose, outline, pictures, research, and exports.
Opening a supported older book can upgrade its SQLite schema. A newer schema
is refused by an older build; do not edit `PRAGMA user_version` to bypass this.
Static version checks do not establish that every legacy book upgrades correctly.

0.0.1 through 0.0.6 create SQLite schema 17; 0.0.6 also opens and preserves schema-18 books. Desktop 0.0.7 creates schema 18 and upgrades existing books only after consent; Android 0.0.7 keeps schema-17 books at 17. The 0.0.2 DOCX importer adds
archive expansion limits: 128 entries, 128 MiB combined, and 64 MiB per entry.
An oversized foreign document can now be refused. Preserve the original and
split or simplify a copy before retrying; do not bypass the limits. This does
not change the stored manuscript schema or require converting existing books.

Book-wide replacement with an empty value removes the matched text runs and
keeps empty paragraphs readable. Scenes containing empty text runs left by
0.0.3 reopen automatically: the editor normalizes them on load, without changing
the stored body until the next save. This requires no schema migration.
Matches that already equal the replacement are not counted, and a scene where
nothing changes keeps its comment positions. In one scene, Replace and Replace All
leave such a match alone too, with its formatting. Book-wide replacement changes
only the matches Find reports; one that crosses a formatting edge is left alone and
counted, and so is any text overlapping it. The open scene keeps its undo history
when it was not rewritten. Matches in endnotes, captions and alt texts are left
alone too, and the message names how many there are.

A comment moves with text that is dragged. When its whole passage is deleted or
replaced, the comment is kept and marked as having lost its passage, and undoing
the change puts it back.

Book-wide replacement rewrites scenes outside the editor, so every comment in a scene
it changes loses its passage, also where other words were replaced. The comment and
the words it was about are kept. Restoring the automatic snapshot brings the text
back, not the comments' places in it.

Restoring a version with the same text as the scene keeps comment positions and
pending proposals. Each save says which places the editor changed, so a pending
proposal follows its own text and conflicts when that text was edited or removed.
A save without that account marks every pending proposal in the scene as
conflicting when it replaced text, since the text beside it may have moved. In a returned
review, a deletion followed directly by the same author's insertion is one
replacement, whatever their times; separate changes that meet at an insertion
are refused in the preview.

Before recovery cleanup deletes a verified point, it checks the newest verified one
again. If that one was damaged since, it is listed as incomplete and the next intact
point is kept instead. Verifying an encrypted archive also checks that this version
can restore it, and says so when the archive is intact but holds a document that
restore refuses. An archive or a recovery point with such a document is not counted as verified
and never pushes out an older point that can be restored; the recovery status names
the document. The point stays on disk for salvage, and its manifest entry gains an
optional `unrestorable` field, which older versions ignore.

When only timelines or older versions of a document cannot be read, garret offers to
restore the rest. Each such timeline keeps its title and place but comes back empty,
and the unreadable versions are left out; the result names them. Nothing is left out
without asking, and the archive or point is not changed, so keep it. The command
line does the same with `--leave-out-damaged` on `restore` and `archive-restore`.
Damaged current text of a scene or note still refuses the whole book; use `salvage`.
A phone refuses such an archive, so restore it on a computer first.

Restoring a named snapshot changes nothing when the stored text of any document in
it is missing.

If garret is stopped while it makes a recovery point, the next one lists the copy
that was left, provided it belongs to this book and still verifies. Any other
unlisted point folder stops further copies until it is inspected, and is never
deleted. Scene history also keeps the text a scene arrived with, such as an
imported chapter, when the first change to it is saved.

If the computer's clock ran ahead and was corrected, recovery points and scene
versions dated in the future stay listed, but they are the first to go when the
retention limits are reached. New ones are kept and dated normally.

New desktop books can start as a novel, short fiction, nonfiction, or collection. The
optional `project.preset` metadata key adds no schema migration: a missing or
unknown value uses novel defaults, and unknown values remain stored unchanged.
Older desktop builds ignore this key and show novel tools. Short fiction starts
with one scene at the root; nonfiction uses the non-fiction book design and
keeps fiction tools under Planning > More. Reference notes use the same stored
section as the Bible. Existing books and their data are unchanged.

Novella, novelette, short story, and essay are finer types. Each is stored in a
second optional key, `project.type`, beside the `project.preset` it behaves as:
novella beside novel, novelette and short story beside `short`, essay beside
`nonfiction`. Earlier desktop and Android builds read only the preset, open the
book as that broader type, and keep the second key. A finer type that does not
belong to the stored preset is ignored, because an earlier build may have
changed the preset. A type written by a later version is shown as unknown and
stays as it is until the writer chooses another. Changing the type of a book
writes these two keys and no outline item or document; it opens the book again
and leaves its book design alone. Older Short fiction books stay Short fiction.

A manuscript consisting of one scene, optionally inside its chapter and part,
exports without generated contents in Markdown, EPUB, PDF proof, and Word.
Only empty or automatically numbered outline headings are omitted; titles
written by the author still export. Front and back matter keep their headings
and EPUB navigation entries. EPUB omits body entries from its navigation
document and keeps that document outside the reading spine. The first scene
paragraph keeps its drop cap when enabled by the book design; an ornament is
omitted with its heading, and PDF running heads fall back to the book title.
Adding another scene or a separate section restores normal outline headings
and contents. These are export defaults, not changes to saved prose.
Complete backups, encrypted archive restores, salvage, and portable book
copies retain the metadata key verbatim.
Use the closed-book backup and disposable-copy upgrade steps above; rollback
to an older desktop build needs no preset conversion. Android preset support
is handled separately; do not assume an older Android build understands it.

Collections use ordinary chapter containers as stories. The outermost chapters
in the manuscript are stories; nested chapters remain sections. New story follows
the selected story in the same parent, without an automatic part. Scenes stay in
the selected story or section, or follow a selected scene in its container.
With a part selected, a new scene appends to the last story inside that part.
An empty part gets a new numbered story containing the scene, as one undoable
step. A part containing only loose scenes and other selections outside a story
use the nearest preceding story in outline order; no selection uses the last
story. If the fallback finds no story, a new story holds the scene, inside the
selected part if any.
Each story keeps its existing title and revision status; navigator counts sum
its scenes. Right-click a story (or press Shift+F10) and choose Story details to
edit its title, optional public author, and status, or save and export it alone.
The optional author is stored as `collection.author.<item-id>` metadata. It
travels with backups, archives, transfer and salvage; enter only a name intended
for publication. Older desktop builds retain it but show ordinary chapters and
omit story authors from exports. Older Android builds can refuse collections;
update before transferring one to the phone.

Whole-collection exports list stories and their explicit authors in contents,
with each explicit author below the story heading. A collection whose only scene
sits under an automatic title such as "Story 1" prints neither that title nor its
author; give the story a title to print both. Collection front/back matter
and covers appear once. Exporting one story uses its title and its author, or
the book's pinned pen name when the story author is empty. It inherits book
typography, but omits collection covers, front/back matter, and other stories.
A one-scene story has no generated contents page or default scaffold headings.
Markdown and Word exports mark author lines, so importing such a file leaves them
out of the text and says so; files from older versions import them as text.
EPUB stores its effective author as creator; all four formats print its byline.
An explicit story author omits the book pin's other identity and publishing
fields. Falling back to the book author retains that pin's export fields.
The CLI supports `garret export book.db story.epub --format epub --story ID`;
use the `stories` list in `garret inspect book.db --json` to find each live story's
`id`, `title` and `author` (or null when inherited). A whole-book export omits
`--story`. The `garret preflight` command checks the whole book and does not
accept `--story`.
DOCX contents are generated only for a whole collection. Scoped EPUB identifiers
combine the book identity and story ID. Only chapter items receive chapter
openers in scoped exports. No export changes stored book metadata.

Collections introduce no schema migration. Keep the complete closed-book and
profile backup described above. Rollback needs no conversion; preserve the
upgraded copy and use the previous package with a separate pre-upgrade backup.
Changes made after that backup are absent from it. Android editing uses the
same scene containers and retains story author metadata; story creation,
publication fields and scoped exports are desktop features.

Chapter openers add three optional words to a book's stored chapter options:
`ornament-above`, `sink-third` and `sink-half`, plus three more ornament names.
The SQLite schema is unchanged and the defaults of existing books are
unchanged: ornament below the title, chapters starting at the top. The sink
means a chapter opening starts a third or half of the way down the text area
(the page inside its margins, a proof's text block), measured from the top of
that area; in an EPUB it is relative spacing and a reading system decides the
page. PDF pagination changed on purpose: a heading, the heading above it and
any adjacent ornament now move to the next leaf together instead of leaving a
heading at the foot of a page, so some proofs gain a page. An older build
ignores the words (the ornament sits below the title and chapters start at the
top of the page), draws no ornament for the new names, drops the words if it
saves the chapter options, and refuses a book-design transfer file that
carries them.

The desktop profile now uses `garret` instead of `cc.local.app`, preserving a
compatibility link after migration. Close older versions before first launch.
The move refuses an application data directory that is a symbolic link or a
Windows junction; put a real directory there first.
On Linux, macOS and Windows, an unused newer folder is kept as a dated sibling
named `garret.set-aside-...` before normal migration continues. Only settings
without non-temporary book references, lock/focus files and explicitly
recognized browser cache/storage directories qualify. The exact top-level HSTS
cache `hsts-storage.sqlite` and its `-wal`/`-shm` companions also qualify, as does
an empty `spell/` directory. Any file in `spell/` refuses: rendered project
dictionaries and personally learned words share that location. Unknown entries, other database
files (including SQLite and local-storage suffixes), book/recovery/import/export folders, dictionaries, identities and encrypted
backup preferences still stop migration. The CLI only explains; open the app to
perform the move. A synced, append-only sibling receipt records each attempted
set-aside before an exclusive atomic rename. Interrupted attempts retain all
folders and receipts, and normal migration resumes on the next app launch.
The success notice is logged without interrupting startup. Real conflicts show
the existing folders and counts of books found on disk in English or German, with an
explanation when books cannot be counted. Missing paths on disconnected storage
still stop migration; only missing paths whose nearest resolvable ancestor is
temporary qualify. Temporary storage must not contain the home or profile folder.
Where Windows has to copy the profile, the SHA-256 of every copied file is compared
with its original; a difference stops the move and keeps both folders.
A completed Windows migration is never set aside again. Keep both folders and
request recovery help at the address shown. When the newer folder does not exist,
the message names only the older folder and asks you to keep that folder.
Back up both closed profiles before upgrade or recovery. For rollback, retain the
set-aside folder and complete migrated profile, then use a separate pre-upgrade
backup with the previous package; do not overwrite newer writing.
Android uses the separate package move described below; desktop profile migration
is not sync. Windows and macOS native upgrade behavior still needs platform testing.

The desktop application identifier is `com.usegarret.app`. This changes the
Linux menu-entry identity and macOS bundle identity without relocating books,
`settings.json`, recovery copies, or single-instance ownership. Linux keeps its
WebView data in the `garret` profile; Windows keeps its existing WebView2 data
under the local application-data directory's `cc.local.app` folder. Android also uses `com.usegarret.app`, which creates a separate sandbox from
the old Android package.

On macOS, the new identifier starts fresh WebKit and HTTP caches, temporary
caches, and native window positions and restore state. The previous native window
positions and restore state do not carry over. Old `cc.local.app` entries in your
home Library and temporary folder are left in place; garret does not move or
delete them. Books and application settings are unaffected: garret keeps its
preferences in the existing `settings.json`, and the desktop interface does not
store writing or settings in WebView localStorage or IndexedDB.
Linux old-to-new book and settings reuse is exercised on disposable data; macOS
and Windows native upgrade behavior still requires testing on those platforms.


On Windows, the uninstaller's optional "Delete the application data" checkbox
removes only `%APPDATA%\com.usegarret.app` and
`%LOCALAPPDATA%\com.usegarret.app` for the current user. It also clears installer
registry preferences. Neither directory contains books or settings: those remain
under `%APPDATA%\garret` (including its library and recovery files), or in a
folder you selected. The single-instance lock remains under
`%APPDATA%\cc.local.app`, and the pinned WebView2 profile remains under
`%LOCALAPPDATA%\cc.local.app`. The checkbox does not remove those folders and
is not applied during an installer upgrade.

## Android transfer and updates

Android now uses `com.usegarret.app` instead of `cc.local.app`, keeping the
same signing key. It installs alongside the old app and cannot access its
private books. First update the old package to the transfer-capable 0.0.3
release, export every complete book archive and its separate recovery key,
then install the new package and import. Compare manuscripts, notes and pictures
before removing the old app. Preferences must be set again; there is no sync.
See the [step-by-step move](../scripts/android/README.md#one-time-package-move).

Release preparation must increase the version and Android version code without
resetting the sequence for the new package. Updates within one package require
the same signing key. Do not uninstall or clear app data to update: both delete
private books. Keep exported archives and separate keys for rollback. Before
new edits, the old app still holds the original books; later edits require a
fresh export/import into a compatible transfer-capable build. Android normally
refuses a lower version code; installing an older APK is not a recovery method.

Transfer reuses the desktop binary age archive and complete point bundle.
There is no new schema or archive format. Every import creates a fresh owned
book identity while retaining source lineage, prose, history and originals;
a matching lineage never authorizes replacement. A changed archive or bundle
invalidates its preview. Imported books use separate catalog entries.

Before any writable opening or migration, Android refuses a newer database
schema first, then checks the raw `project.preset` metadata. Library probes read the SQLite header without copying the database. Closed
books use immutable read-only connections; books with pending WAL data use a
WAL-aware read-only connection with `readonly_shm=1` and require an existing
shared index. They create no library sidecars and have no transfer-size or
free-space admission limit. SQLite can update read marks in an already mapped
shared index when another connection in this process owns it. Database bytes,
originals and catalog entries stay unchanged on refusal. A WAL without its
shared index, or a pending rollback journal, is reported as unavailable rather
than repaired during a probe; preserve the complete files for desktop recovery.
An unreadable library neighbor is flagged and skipped during related-copy
inspection, so it cannot block a separate import. Import checks authenticated archive metadata and the staged database
before creating any library file, originals directory or catalog entry. Absent values and exactly `novel`, `short`, `nonfiction`, or `collection` are supported.
Empty and unknown values are refused
with an English/German explanation. Desktop leniency for unknown presets does
not change this Android release's capability. Use desktop for those projects.

New scenes follow the active scene in its current container. Chapterless short
fiction keeps scenes at the manuscript root without creating chapters or parts.
Nonfiction uses the same writing and reference data; its preset is preserved.
This change adds no schema migration or preset conversion for rollback.

Import is bounded while reading and extracting: at most 1 GiB ciphertext and
512 MiB plaintext payload, plus a free-space allowance for verification and
copying. Storage failure, incomplete originals, invalid authentication, newer
schemas and stale sessions fail closed. Publication moves and syncs originals
before the database becomes visible; unsupported exclusive-rename kernels
refuse publication. No existing book is overwritten.

A recovery key is a separate text file limited to 512 bytes. Selecting a book
archive in the key picker reports a recovery-key error; it does not mean the
book exceeds the archive or payload limits. A key that does not open the archive
also reports a key error. Extraction maps only its explicit size-limit errors to
the book-size message; verification details containing the words "too large" remain
verification errors. These diagnostic changes do not alter size budgets,
archive contents, schemas or rollback requirements. Existing valid schema-18
archives do not need regeneration.

Cancellation keeps admission until the original picker callback, stream and
cancellation closer have drained. If the system picker remains open, close it
to finish cancellation. A provider that cannot close within 15 seconds puts
transfer into a restart-required state; it cannot admit another operation.

Finishing removes every import stage and any export stage that never reached
a destination write. Failed exports delete recovery keys and plaintext
snapshots as soon as the destination state is known. Only encrypted output
and a small state marker survive an unverified provider write. A verified export
stays successful if temporary cleanup fails; finishing retries that cleanup.
Startup sweeps disposable stages and strips plaintext from uncertain export stages without
touching books. The library's **Discard leftover transfer files** action deletes
remaining transfer files, including uncertain ciphertext, without deleting books.
Probe directories never count toward the 16-stage admission bound. Transfers
are disabled with an explanation if temporary storage cannot be prepared;
existing books remain available. The app requests truncating provider writes
and attempts to delete documents it created if verification fails. A provider
may refuse deletion; any such destination remains unverified. A later retry
creates another separate copy.

Focused host tests exercise preparation, complete archive restoration,
copy-only publication with originals, schema-before-preset refusal precedence,
unchanged libraries after refusal, changed/truncated
input, free-space admission, cancellation and stale session completion. Mobile
interface tests cover preview/confirmation, localization and delayed
cancellation, restart-required states and leftover-file disposal. Android transfer
is not certified on physical devices. Host/interface checks do not certify native
providers, APK updates or an emulator round trip; those require separate runtime
evidence. Local emulator runs without a tracked artifact are identified as such
in the change review.

## Backup, restore, and rollback

Use a disposable book to verify an encrypted archive with its separately saved
key and restore it as a separate book before relying on the backup. Encryption
protects the portable archive, not the working database, ordinary recovery
copies, readable folder, or temporary plaintext staging files. Read the
[backup and interrupted-archive instructions](../README.md#keep-a-safe-copy-of-your-book).

There is no automatic schema downgrade. For rollback, close garret, preserve
the upgraded book and profile separately, then use the previous package with
the complete pre-upgrade book copy in a separate location. Changes written
after the backup are not present in that copy. Do not replace a live database
or remove its adjacent originals. If profile compatibility is uncertain, keep
both profiles and ask for recovery help before launching the older package.

For a format or migration change, the change's assessment must identify who
is affected, compatibility with the old build, the backup needed, the upgrade
steps, what rollback restores, and what was actually tested. Existing schema
test exclusions and platform limits still apply; a documentation gate cannot
certify a live upgrade or restore.

### Android drafting data

Android drafting tools reuse the existing item revisions and positions, synopsis,
cast, Bible documents, comments and saved-typing ledger. New Android books use
schema 17; existing 17 books remain 17, and existing 18 books remain 18. Android
never upgrades a book and needs no upgrade consent or private rollback copy. Old day-baseline metadata is retained
and is not reclassified as typed progress. Daily targets use the desktop
`daily_target` string encoding in application settings; they are device preferences
and do not travel with a book. Text size is stored with Android appearance settings.
Synopsis edits the desktop synopsis panel field; Save, closing the dialog and leaving the app all store the text it shows.
A comment whose passage is gone opens at the end of a scene that has become shorter, still marked as orphaned.
Only scene mutations are exposed; parts and chapters remain read-only on mobile.
Unsupported project presets remain refused before opening. Android relies on the
system lock screen for device privacy; an application privacy lock is not provided.

Ordinary desktop Delete, replacement and Select All edits cannot remove document
atoms. Use the explicit deletion action; its undo/redo remains available. Android
enforces atom preservation at the host save boundary, independently of desktop
authoring. Encrypted archives remain backups; their interface warns to use the
recipient-checked device export for transfers.

Figure package imports admit at most 128 distinct originals and 256 MiB of
original bytes. Each image is inspected once before retention. Originals and
their database are staged together; failed publication cleans up originals
owned by that attempt and refuses an existing destination pictures folder.
Cancelled figure insertions retain their original for recovery, with admission
limited to 1,024 retained figure files and 2 GiB per book. Nothing is deleted
automatically to make room. Missing or changed originals produce a properties
warning; caption and alternative text remain editable, while publication still
requires valid originals. DPI estimates precede caption and heading layout;
the proof checks the final placed size. Figure copy/paste is refused, including
within the same book; use insertion and explicit deletion with undo instead.

Book connections disable SQLite trusted schemas and enable defensive mode before
reading application tables, including read-only validation, backup and salvage
connections. Negative schema versions are refused without migrating the book.
No supported book feature requires trusted schemas. These connection settings
do not change the stored format or require conversion of existing books.

Encrypted archives authenticate their contents to the recovery-key holder only;
they do not authenticate the sender. Anyone with the public recipient key can
create an archive that restores as a separate new book. Restore never overwrites
an existing book. Keep the recovery key private and check who supplied an archive
before treating it as that person's work.

Retained encrypted-backup staging continues to block backups in that directory
until deliberate cleanup. The error includes the exact `garret archive-stage-clean`
command, with the parent directory and stage name quoted for the platform shell
(PowerShell on Windows). Close garret, inspect and preserve the files first.
Unknown or active stages are never automatically removed.

Migration journals and receipts are written to a temporary file in the same
directory, synced, then renamed exclusively into place. Unix also syncs the
parent directory. An interrupted write cannot publish a partial journal or
replace an existing record. A crash can leave an unpublished temporary file;
it is not a migration journal and does not block startup. Existing migration
records and rollback copies remain readable. No schema conversion is added;
keep normal closed-book and profile backups before upgrading, and use the
previous package with a separate complete copy for rollback.

On Unix, newly created book databases and settings files use owner-only file
permissions (0600), and newly created application storage directories use 0700.
SQLite WAL and shared-memory files inherit the book database's permissions.
Existing file and directory permissions are preserved; this does not change
permissions on older installations. Exports saved to user-chosen destinations
keep their ordinary permissions. Windows behavior is unchanged.

A book whose file or disk cannot be written is refused when it is opened, with
a message that says so, instead of opening and then failing to save. It is not
upgraded and no copy is made beside it. Exporting and checking such a book from
the command line still works. When the book opened last cannot be found, for
example because its drive is not connected, garret says so and offers the
Library; it no longer opens another book and remembers that one instead. Entries
in `settings.json` that a newer version added are kept when this version changes
a setting. The copy made before an upgrade shortens a very long book name.

An edited timeline scale is saved when the writer clicks elsewhere or leaves the
timeline, as an edited event already was; Escape and Cancel still drop it. Each
number in it has to be a whole number.

An export, a statistics file or a copied note never replaces a file that is a
book database, or one of its log files, even when the writer confirms the
replacement in the save dialog. Exports, previews and encrypted backups are
refused when another program has put a different book, or another copy of the
same one, at the open book's path. A review copy follows the same rule, and so
do a move, recovery points, archives, the readable folder, search and analytics.
On Linux and macOS the file of an open book cannot be picked as an import,
research file, picture, key or archive either, under any name.

A book opens again at the scene, caret and scroll position where it was left. These
places are in `writing-places.json` beside `settings.json`, on this device only. The
file holds ids and positions, no titles or text, and is not part of the book, its
archives or its recovery points. Deleting it opens every book at its first scene again;
versions through 0.0.13 always do that and ignore the file.

The library can open a sample book: three public-domain chapters with a cast, a
timeline, a planned scene and a revision pass. It is made on request, without a
network, as an ordinary book in garret's own library folder, and a `sample.contents`
entry in its database marks it. Library totals and statistics across books leave it
out. **Remove the sample** deletes the book, its history and its recovery points, and
asks first if anything in it was changed; exports, archives and a readable folder you
made from it stay. Versions through 0.0.13 show it as an ordinary book and count it.
Moved to a folder of your own, it is an ordinary book here too.

While a book is being moved, an `unfinished-move-` file beside `settings.json`
says from where to where. If garret or the computer stops during the move, the
next start reunites the database with its pictures and research folders and
remembers the new place. Nothing is overwritten; what cannot be finished,
because a drive is away or the book is now in both places, is left alone and
tried again at the next start. An older version ignores the file, so start this
version once after an interrupted move before going back. Only the folders the
move named count, not others that are at their paths by then. A link to a book is no
longer moved in place of the book.

On Linux and macOS, `window.lock` beside `settings.json` marks the library as
open, so a launch from a shell without the desktop's environment also finds the
open window. It can stay there; an older version ignores it.

In EPUB, an untitled scene that starts a page gives it the book's name as page
title and writes no empty heading, and a figure caption keeps its line breaks.
