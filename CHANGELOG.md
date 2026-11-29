# Changelog

## 0.2.0

- **Per-hunk resolution**: three-way merge between `HEAD`, the index, and the worktree. Hunks without overlap are inverted automatically.
- Resolution screen with file content, side-by-side comparison, and a choice per conflicting block (keep, unstage, or skip).
- Bulk actions to apply the same choice to every block.
- Automatic fallback to a whole-file decision for binary files, LFS, renames, new files in the index, deletions, mode changes, and large files.
- CRLF/Git filter normalization before the merge.
- Fix for paths that appear twice in the status output (staged deletion + recreated file).
- New tests for merges, CRLF, special paths, and the full extension flow.

## 0.1.0

- First release.
- Panel listing changed files per repository.
- Staged ↔ unstaged inversion with per-file selection.
- Decision dialog for files with overlapping changes.
- Quick stage/unstage actions and diff viewing.
- Automatic status refresh through the Git extension API.
