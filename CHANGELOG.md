# Changelog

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
