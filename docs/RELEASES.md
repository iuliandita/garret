# Published and development builds

The current published release is [0.0.13 alpha](https://github.com/iuliandita/garret/releases/tag/v0.0.13).
Its source and platform inventory are recorded in [releases.json](releases.json).
Earlier releases are listed in the [changelog](../CHANGELOG.md).
That record is an explicit observation of published state, not an automatic
claim that the current develop commit has shipped. Update it only after the
release and complete downloads are public and verified.

The release is mostly a round of fixes for writing that could be lost,
misplaced or miscounted: text typed in panels while something else was loading
or closing, comments and endnotes that moved, imports and exports that dropped
text, readable-folder updates that stopped halfway, and salvage of damaged
books. New are left, center and right placement for figures and their
captions, every offered book font in the PDF proof, a question before quitting
on macOS, and a notice when no spelling dictionary is installed.

The book schema is unchanged from 0.0.12. A scene with a figure or caption
placed left or right does not open in 0.0.12 or earlier. Command-line options
that do not apply are refused, and PDF page breaks can move where a substitute
font was used before. See [compatibility and recovery](COMPATIBILITY.md). The
Android package `com.usegarret.app` keeps its signing certificate.

Linux x86_64, Windows x86_64 and arm64, Android, and macOS Apple Silicon and
Intel packages are published. Install-and-launch checks on CI runners are not
native certification on real devices. Android has fewer features than desktop
and does not synchronize books automatically.

## Develop-only work

Nothing user-visible is pending on develop. Future user-visible capabilities
awaiting release belong here and in the
separate `develop_only` list in releases.json.

## Preparing the next release

Follow the [alpha release procedure](../CONTRIBUTING.md#alpha-testing-releases).
Review the complete range since the previous reachable release tag, including
earlier migrations superseded by later refactors. Check compatibility, backup,
upgrade, and rollback guidance across that whole range. Publish the same
integrated source commit that passed the required CI and release gate. The
latest CI push run for that exact commit on `develop` must succeed before
a tag can build release packages. A newer pending, running, or failed run
blocks publication even when an older run succeeded.

The deterministic checks are offline. They validate recorded tags, versions,
commands, links, hashes, and review obligations. They do not contact the
website or prove its published content matches the app. A companion website
update can be pending independently; check its actual deployment before
claiming it is aligned. See [maintenance](MAINTENANCE.md) for the guard's limits.

Desktop packaging uses the exact `@tauri-apps/cli` development dependency from
`bun.lock`, installed with `bun install --frozen-lockfile`. The AppImage bundler
also downloads linuxdeploy and its plugins at build time; the locked CLI does
not make those upstream downloads offline or reproducible. Linux packages ship
the visible `com.usegarret.app.desktop` entry and matching icons. The bundler's
product-name entry is hidden to avoid a duplicate menu item.
