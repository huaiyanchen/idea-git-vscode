# Changelog

## 1.1.12

### Fixes & Localization

- Localized every remaining user-facing string across commands, dialogs (Push, Interactive Rebase, Partial Commit / Hunk), status bar, Commit/Branches views, Blame, Shelf, Git actions and AI commit generation into `src/i18n.js` (310 matching English and Simplified Chinese keys), backed by an automated guard against hardcoded CJK strings outside `src/i18n.js`.
- Added a cross-platform Node test runner (`scripts/run-tests.js`) that discovers and passes explicit sorted test files to `node --test` (supporting `--no-symlinks`), fixing `npm test` on Windows shells and preserving Node 22 compatibility, and made `test/v1110.test.js` path assertions platform-aware.
- Fixed explicit platform dispatch in `normalizePathForComparison` and `isSameOrChildPath` (`src/util.js`) so `linux` and `darwin` use `path.posix` while `win32` uses `path.win32`.
- Desensitized public repository documentation and test fixtures with fictional repository names and generic workspace placeholders, backed by a smoke-test guard.
- Updated the release workflow to build the VSIX via `npm run package` and upgraded GitHub Actions to Node 24-compatible major versions (`actions/checkout@v7`, `actions/setup-node@v7`, `softprops/action-gh-release@v3`).

## 1.1.11

### Fixes

- The Commit tool window's **Commit Message History** popover (the clock
  button) and the **Amend target** popover (`last commit ▾`) now open right
  next to the button that opened them instead of at a hard-coded spot in the
  panel, so they no longer drift away from their trigger or get clipped at the
  bottom and right edges.
- The button rectangle is measured on click and travels with the
  `requestHistory` / `requestHeadMessage` / `requestAmendTargets` round trip,
  so the menu is placed after the git answer arrives and the webview has
  finished layout.
- The popover flips above the button when there is not enough room below, is
  clamped to the viewport on both sides, and never grows beyond
  `calc(100vw - 12px)`; long commit subjects are ellipsized and show the full
  text on hover. `Escape`, a click outside and a window resize or scroll keep
  the popover placed correctly or close it.
- The Amend target list marks the target currently in effect, and an empty
  commit list shows a localized "no commits" entry instead of an empty menu.
- The commit-message history items carry the full text as a tooltip, and the
  Options menu is anchored to its toolbar button as well.

## 1.1.10

### Fixes

- Same-named repositories are now told apart by the shortest suffix that keeps
  them unique, wherever they appear: `env-alpha/billing-service`,
  `env-beta/billing-service` and `env-gamma/billing-service` instead of six
  identical `billing-service` rows. The substitution starts at two segments
  and only adds another leading segment for the repositories that still
  clash, so an uncommon name such as `gateway` keeps its plain name.
- The disambiguation now reaches every entry point, not just the Log and Commit
  panels: the Branches tree, the Shelf tree, the status bar, the Push and
  Interactive Rebase dialogs, the repository picker and the Push / Pull / Fetch
  / Rollback / Hard Reset / Remotes / Worktrees messages all read the display
  name.
- The Branches tree shows the current branch plus a `· ↓N ↑M` sync badge (only
  the arrows that differ are drawn) and a tooltip with the full repository
  path, current branch, upstream and behind/ahead counts. The Shelf tree and
  the Push dialog card use the full path as their tooltip and title, and the
  push failure message and status-bar tooltip name the full path as well.
- A repository registered later by the adaptive scan immediately renames the
  already known repositories it now clashes with.
- Worktree folders still derive their default directory name from the plain
  repository name, so the suggested path stays a single directory.

## 1.1.9

### Documentation

- Condensed the README to a short summary plus a link to this changelog: the
  marketplace details page used to carry nine sections of per-release history,
  which duplicated the changelog and let the two drift out of order. The full
  history now lives here only, and a test keeps the README down to its newest
  section.

## 1.1.8

### Fixes

- Keep the version history in order in the documentation: the README release notes and this changelog are listed newest first (`v1.1.7` down to `v1.0.2`), and a test now fails if a new section is inserted out of order.
- Make every `ideaGit.branchSort` option work: committerdate and refname behave as before, while protectcurrentbranch keeps the date order and pins the current branch to the top of the local list.
- Sort tags newest first at the source: annotated tags now carry their tagger date (`-creatordate`), so the Branches tree and the Git Log tags already arrive newest first.

## 1.1.7

### Fixes

- List tags newest first everywhere they are shown: the Branches tree, the Git Log branch list, and the tag quick picks for delete and checkout. Numeric segments now compare as numbers (`v1.10` sits above `v1.9`, and `v20261214` sits above `v20261207` instead of shuffling the whole list alphabetically), and tags that are not version-shaped sort after the version-shaped ones so the release tags stay on top.

## 1.1.6

### Behaviour change

- "Commit File…" is exclusive, like IDEA: choosing one file from the context menu now commits that file only and clears the other checked files. Before this release the other checked files stayed in the list and were committed together. Callers that want the previous behaviour can ask for it explicitly.

### Fixes

- Resolve a path on the file system only for the folders that turn out to be repositories: the on-demand scan no longer resolves every directory it walks, which makes the scan about two and a half times faster on a slow drive and keeps it away from its time budget while the machine is busy.

## 1.1.5

### Fixes

- Never list the same repository twice: the discovered and the dynamically registered repositories are compared with the same normalized keys, so a repository is no longer added a second time on a case-insensitive file system.
- Keep opening a file responsive: the on-demand scan runs in the background in small chunks, no longer resolves every directory on the file system (which roughly halves the scan time on a slow drive), and reports a truncated scan once instead of once per directory.
- Look for sibling repositories next to a repository that was just discovered, so the repositories that sit next to each other in the same folder are listed as well.
- Keep the innermost repository as the owner of nested files: a file that belongs to a repository nested below the scan depth is no longer attributed to the repository above it. The lookup only touches the file system, and its result is remembered per folder so opening another file in the same folder costs nothing.

## 1.1.4

### Repository discovery and presentation

- Discover repositories at deeper workspace levels by default, raise both depth caps to 6, and optionally descend into repository directories with `ideaGit.scanNestedRepos`.
- Make the scan depth configurable from the settings UI again: the setting schema and the runtime clamp both used to stop at 3, so a deeper workspace could only be scanned by hand-editing `settings.json`.
- Bound initial and on-demand scans to 20000 directories or 3 seconds and report truncation in the output channel. Adaptive scans register repositories for Branches and Commit views without rescanning the whole workspace.
- Keep the scan cheap: the workspace walk no longer resolves every directory on the file system, it only resolves a path once a repository is found, which roughly halves the time spent on a slow drive.
- Run the on-demand scan in the background: opening a file no longer waits for the deeper scan, the repositories it finds appear in the lists right after, and a truncated scan is reported once instead of once per directory.
- Never list the same repository twice: discovered and dynamically registered repositories are compared with the same normalized keys on every platform, so a repository is no longer added a second time on a case-insensitive file system.
- Keep the innermost repository as the owner of nested files. Disambiguate duplicate repository names with progressively longer paths and give roots stable, distinct colors in Log and Commit views.
- Preserve distinct names across workspace folders and allocate extra colors without blocking when more than sixteen repositories share a basename.

## 1.1.3

### Robustness

- Cap the refresh concurrency at runtime as well: a manually edited setting can no longer start every repository at once.
- Follow the working copy more closely in the inline Blame cache, so an edit that keeps the file size and the modification time no longer shows the previous attribution.
- Accept reference names that contain Unicode whitespace, so such a branch can still be filtered in the Log view.
- Cover the coalesced view refresh with a regression test, so the one second cap cannot silently disappear again.

## 1.1.2

### Multi-repository performance

- Bound the number of parallel Git processes: repository refreshes run through a concurrency pool (new `ideaGit.refreshConcurrency`, default 4), saving a file refreshes only the repository that owns it, the background poll runs every 50 seconds and only polls the working tree, and window focus triggers a lightweight refresh.
- Stop refreshing the UI when nothing changed: a repository now compares a state signature before emitting `change`, and the view updates are coalesced into one frame, so opening a workspace with many repositories no longer redraws every view once per repository.
- Keep the Log views quiet while they are hidden: an invisible view only marks itself dirty and pulls the data when it becomes visible again.
- Make the Log pagination incremental: loading more keeps the commits that are already loaded and appends the next page instead of re-reading the whole history and rebuilding the graph.
- Speed up the author list: the authors are read with `git shortlog -sne --all` and cached per `HEAD`, authors without an email address no longer overwrite each other, and the merged list is sorted by commit count.
- Keep the inline Blame responsive: a single-line query no longer asks Git for copy detection, results are cached per file, line and `HEAD`, files with more than 5000 lines skip the automatic inline blame, and every Git call has a timeout so one stuck repository cannot block the others.
- Make the repository limit configurable (new `ideaGit.maxRepos`, default 64) and skip more heavy build directories while scanning.

### Fixes and interface

- Keep the Log panel inside the window: the three columns now shrink with the panel instead of overflowing, the toolbar keeps its action buttons visible, and the changed-files header no longer collapses into a single line.
- Give every popup its own search placeholder (authors, branches, paths and dates) and let the popup keep the focus while typing in it.
- Complete the branch context menu entry with the branch name and localize the `Today` / `Yesterday` labels in the Log view.
- Clear the blame heat map when the annotation is closed again.
- Keep the commit graph readable: a commit is no longer drawn onto the trunk lane when every lane is already taken.
- Fix the file decorations on Windows, where the drive letter casing hid every status badge.
- Open the Push Commits window even when one repository fails, and report that repository inside the window instead of losing the whole dialog.

### Robustness

- Keep the poll alive when one repository fails: a broken repository no longer stops the poll for the other ones, and the refresh after saving a file reports its failure instead of raising an unhandled rejection.
- Show the current attribution for edited files: the inline Blame cache follows the working copy, so a file that was changed after the last commit no longer shows the author of the previous commit.
- Detect every reference of a large repository: the fingerprint of the references no longer stops after the first 500 entries, so a branch that is added to a repository with more than 500 branches is noticed.
- Bound the author statistics: the author list stops after the configured number of commits instead of walking the whole history.
- Never hand a revision that looks like an option to Git.
- Cap the concurrency setting at 32, so a large value cannot start every repository at once, and cap the wait for the coalesced view refresh at one second, so a continuous stream of changes cannot starve it.

## 1.1.1

- Discover parent repositories when a workspace folder is inside a Git repository, scan nested repositories two levels deep by default, and dynamically register a repository for files outside the known roots.
- Normalize paths with real paths and case-insensitive Windows comparisons so files with drive-letter, casing, spaces or Chinese path differences resolve to the owning repository.
- Restore the hidden Branches popup, Reset HEAD, Manage Remotes and Clone entries in the native Git submenu.
- Add a shared `Git (IDEA)` command category and clean English/Chinese command titles without repeated prefixes or mixed-locale labels.
- Synchronize Log refresh, search and filters between the sidebar Git Log and the bottom Git panel, with separate filtered context keys.
- Keep lexical repository roots for the workspace and for nested repositories so duplicate registration is avoided and Changelist/favorite keys stay compatible; keys written with the real path of v1.1.1 are still resolved.
- Compute repository relative paths from the lexical paths first and fall back to the real paths, rejecting paths that still escape the repository instead of handing an out-of-repository path to git.
- Route file-menu actions to the selected resource; a missing repository produces exactly one message and stops the command, both for repository commands and for file commands such as the selection history.
- Make Clone reachable without a repository by relaxing parent submenu gates and retaining repository requirements on the other child commands.
- Add path-cache invalidation and failed-probe throttling, localize Log prompts, and keep the author dropdown aligned with its button and within the viewport.
- Keep the Log popups inside the viewport when the panel is short, and stop the date/view-option clicks from closing their own popup.
- Keep the passive inline Blame silent outside a repository so switching files in a mixed workspace no longer pops a warning, while an explicit Annotate still reports the missing repository once.
- Reuse the failed repository probe inside `ensureRepoForFile` so a folder outside Git is no longer probed with `git rev-parse` on every editor switch, and report concurrent file commands without one swallowing the other message.

## 1.1.0

- Add a native `Git` submenu for editors, Explorer files/folders and editor tabs, including Commit File, revision comparisons, Reset HEAD and Clone.
- Add the wide bottom Git Log (`Alt+9` / `Cmd+9`) with multi-repository refs, SHA/parent SVG swimlanes, directory-grouped changed files, pagination and persistent splitters.
- Add structured selection history, repository-aware Log cache keys and searchable branch filters.
- Add Commit/Shelf tabs backed by named patches under `.git/idea-shelf/`, node menus, keyboard navigation and preview Diff.
- Integrate VS Code diagnostics and optional formatting/import organization into Before-Commit checks.
- Add branch/version comparison views, file-scoped revert, age/author Blame heatmaps and enhanced native merge-conflict actions.
- Restore full Log history-editing, file actions, path copy and keyboard navigation after the multi-repository rewrite.
- Fix the Log panel inline script (stray template marker, single VS Code API instance), route branch/commit actions to the owning repository, and add request-sequence guards plus incremental paging.
- Unify the Shelf tree on the patch-based shelf store (`.git/idea-shelf/`) while keeping standard `git stash` entries visible under a separate group.
- Parse selection history with a NUL-separated format and only open the panel after the Git command succeeds.
- Behavior change: `ideaGit.blameIgnoreWhitespace` now controls only `-w`; `-M` (moved lines) and `-C` (copied lines) are controlled by the new `ideaGit.blameDetectMoves` and `ideaGit.blameDetectCopies` settings.
- Blame heat maps are quantized to a fixed number of buckets and author colours are stable across files.
- The compare view is fully localized, uses the aggregated file tree and keeps its title in sync when swapping refs.
- Fix Log pagination (the "Load More" request was rejected while more commits existed), render appended rows incrementally and keep the HEAD branch ahead/behind badges.
- Fix the bilingual dictionary: English and Chinese values no longer overwrite each other in `src/i18n.js`.
- Keep deleted files deleted when shelving them (they are no longer restored from `HEAD`), support repositories without `HEAD` and filter the Shelf file diff down to the requested file.
- Show the `git stash` group in single-repository workspaces, split Shelf and Stash in the Unshelve picker, stash whole repositories from the branch action and save formatted documents before committing.
- Fix Shelf round trips: deleted files and renames are restored byte for byte, paths with spaces are parsed correctly and repositories without `HEAD` are supported.
- Fix the Compare view so the changed-file tree reaches the webview, keep merge commit lanes inside the graph bounds and restore the `HEAD (current)` scope entry in the Log branch tree.
- Only offer `Undo Commit` for the current HEAD commit, refresh the Commit tab when switching back from Shelf and preview the diff on a single click.
- Keep Blame heat maps per editor and remove the duplicated webview strings from `package.nls.json`.
- Keep the Blame heat map editor set consistent so annotating a second file never breaks the heat map, and re-read the Git state before resolving the commit panel focus targets.

## 1.0.2

- Full pure-JS zero-dependency implementation of IntelliJ IDEA Git workflows for VS Code / Cursor / Qoder.
- Dual Activity Bar tool windows: **Commit (`Alt+0`)** and **Git (`Alt+9`)**.
- Multi-Changelist support, Group By (Repository / Module / Directory + Compact Directories), Hunk-level Partial Commit dialog, Amend (HEAD & older commits), Before-Commit checks, AI Commit Message generation.
- Four-pane Git Log with vector SVG graph, interactive rebase dialog, Undo Commit / Reword / Drop / Squash / Push All up to Here.
- Branches popup (``Ctrl+Shift+` ``), VCS Operations popup (``Alt+` ``), Push Commits dialog (`Ctrl+Shift+K`), multi-repo Update Project (`Ctrl+T`), Smart Checkout, Worktrees, Annotate with `-w -M -C` (`Alt+B`), Shelf & Patch tools.
- Bilingual support (English & Simplified Chinese).
