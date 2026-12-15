# Changelog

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

## 1.0.2

- Full pure-JS zero-dependency implementation of IntelliJ IDEA Git workflows for VS Code / Cursor / Qoder.
- Dual Activity Bar tool windows: **Commit (`Alt+0`)** and **Git (`Alt+9`)**.
- Multi-Changelist support, Group By (Repository / Module / Directory + Compact Directories), Hunk-level Partial Commit dialog, Amend (HEAD & older commits), Before-Commit checks, AI Commit Message generation.
- Four-pane Git Log with vector SVG graph, interactive rebase dialog, Undo Commit / Reword / Drop / Squash / Push All up to Here.
- Branches popup (``Ctrl+Shift+` ``), VCS Operations popup (``Alt+` ``), Push Commits dialog (`Ctrl+Shift+K`), multi-repo Update Project (`Ctrl+T`), Smart Checkout, Worktrees, Annotate with `-w -M -C` (`Alt+B`), Shelf & Patch tools.
- Bilingual support (English & Simplified Chinese).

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
