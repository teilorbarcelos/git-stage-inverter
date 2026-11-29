'use strict';

/**
 * Inversion core, with no dependency on the VS Code API.
 *
 * Per-file rule:
 *  - staged only      -> unstage
 *  - unstaged only (or new/untracked) -> stage
 *  - both layers      -> three-way merge:
 *      - no overlap     -> invert by hunk automatically;
 *      - overlap        -> ask block by block;
 *      - special cases  -> ask per whole file (binary, rename, etc.).
 */

const path = require('path');
const git = require('./git');
const merge = require('./merge');
const newFile = require('./new-file');

/**
 * @param {string} root
 * @param {string} filePath
 */
function keyOf(root, filePath) {
  return `${root}\u0000${filePath}`;
}

/**
 * @typedef {Object} PlanAction
 * @property {string} kind 'stage' | 'unstage' | 'merge' | 'hunk' | 'new-file' | 'conflict' | 'skip'
 * @property {string} key
 * @property {string} root
 * @property {string} path
 * @property {string|undefined} origPath
 * @property {boolean} hasHead
 * @property {string} [reason]
 * @property {any} [analysis]
 */

/**
 * @typedef {Object} Selection
 * @property {string} root
 * @property {string[]} paths
 */

/**
 * @typedef {Object} HunkConflictPayload
 * @property {string} key
 * @property {string} root
 * @property {string} path
 * @property {string} name
 * @property {string} [mode]
 * @property {string} fingerprint
 * @property {number} blockCount
 * @property {import('./merge').MergeBlock[]} blocks
 * @property {Array<any>|null} segments
 * @property {boolean} truncated
 * @property {number} lineCount
 */

/**
 * Builds the inversion plan from the current status.
 * @param {Array<{root: string, hasHead: boolean, files: import('./git').GitFile[]}>} repos
 * @param {Selection[]} selections
 * @returns {Promise<{
 *   actions: PlanAction[],
 *   fileConflicts: Array<{key: string, root: string, path: string, name: string, reason: string}>,
 *   hunkConflicts: HunkConflictPayload[]
 * }>}
 */
async function planInversion(repos, selections) {
  /** @type {PlanAction[]} */
  const actions = [];
  /** @type {Array<{key: string, root: string, path: string, name: string, reason: string}>} */
  const fileConflicts = [];
  /** @type {HunkConflictPayload[]} */
  const hunkConflicts = [];
  const seen = new Set();

  for (const selection of selections) {
    if (!selection || typeof selection.root !== 'string' || !Array.isArray(selection.paths)) {
      continue;
    }

    const repo = repos.find((candidate) => git.samePath(candidate.root, selection.root));
    if (!repo) {
      continue;
    }

    for (const wantedPath of selection.paths) {
      const file = repo.files.find((candidate) => candidate.path === wantedPath);
      if (!file) {
        continue;
      }

      const key = keyOf(repo.root, file.path);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);

      /** @type {PlanAction} */
      const action = {
        key,
        root: repo.root,
        path: file.path,
        origPath: file.origPath,
        hasHead: repo.hasHead,
        kind: 'skip',
      };

      if (file.unmerged) {
        action.reason = 'unmerged';
        actions.push(action);
        continue;
      }

      if (file.staged && file.unstaged) {
        const isNewFile = file.x === 'A' && !file.origPath;
        const analysis = isNewFile
          ? await newFile.analyzeFile(repo.root, file)
          : await merge.analyzeFile(repo.root, file);

        if (!analysis.supported) {
          action.kind = 'conflict';
          action.reason = analysis.reason || 'Whole-file decision';
          action.analysis = analysis;
          fileConflicts.push({
            key,
            root: repo.root,
            path: file.path,
            name: path.basename(file.path),
            reason: action.reason,
          });
        } else if (isNewFile) {
          action.kind = 'new-file';
          action.analysis = analysis;
          hunkConflicts.push({
            key,
            root: repo.root,
            path: file.path,
            name: path.basename(file.path),
            mode: 'new-file',
            fingerprint: analysis.fingerprint || '',
            blockCount: (analysis.hunks || []).length,
            blocks: (analysis.hunks || []).map((hunk) => ({
              id: hunk.id,
              base: hunk.base,
              theirs: hunk.theirs,
              contextBefore: [],
              contextAfter: [],
            })),
            segments: null,
            truncated: false,
            lineCount: (analysis.hunks || []).length,
          });
        } else if (analysis.conflictCount === 0) {
          action.kind = 'merge';
          action.analysis = analysis;
        } else {
          action.kind = 'hunk';
          action.analysis = analysis;
          hunkConflicts.push({
            key,
            root: repo.root,
            path: file.path,
            name: path.basename(file.path),
            fingerprint: analysis.fingerprint || '',
            blockCount: analysis.conflictCount || 0,
            blocks: analysis.blocks || [],
            segments: analysis.truncated ? null : analysis.segments || [],
            truncated: Boolean(analysis.truncated),
            lineCount: analysis.lineCount || 0,
          });
        }
        actions.push(action);
        continue;
      }

      if (file.staged) {
        action.kind = 'unstage';
      } else if (file.unstaged) {
        action.kind = 'stage';
      } else {
        action.reason = 'unchanged';
      }

      actions.push(action);
    }
  }

  return { actions, fileConflicts, hunkConflicts };
}

/**
 * Executes the plan.
 *
 * `decisions.files` maps key -> 'stage' | 'unstage' | 'skip' for files that
 * need a whole-file decision.
 * `decisions.hunks` maps key -> ['keep'|'unstage'|'skip', ...] for files
 * resolved by hunk.
 * `decisions.newFiles` maps key -> true when a new file should be removed
 * from the index entirely.
 *
 * @param {PlanAction[]} actions
 * @param {{files?: Record<string, string>, hunks?: Record<string, string[]>, newFiles?: Record<string, boolean>}} [decisions]
 */
async function executeActions(actions, decisions = {}) {
  const summary = {
    staged: 0,
    unstaged: 0,
    merged: 0,
    skipped: 0,
    errors: /** @type {Array<{path: string, message: string}>} */ ([]),
  };

  const fileDecisions = (decisions && decisions.files) || {};
  const hunkDecisions = (decisions && decisions.hunks) || {};
  const newFileDecisions = (decisions && decisions.newFiles) || {};

  for (const action of actions) {
    try {
      if (action.kind === 'merge') {
        await merge.applyAnalysis(action.root, action, action.analysis, []);
        summary.merged += 1;
        continue;
      }

      if (action.kind === 'new-file') {
        if (newFileDecisions[action.key]) {
          await git.unstageFile(action.root, action.path, action.hasHead, action.origPath);
          summary.unstaged += 1;
          continue;
        }

        const choices = hunkDecisions[action.key];
        const expected = action.analysis && action.analysis.hunks
          ? action.analysis.hunks.length
          : 0;

        if (!Array.isArray(choices) || choices.length !== expected) {
          summary.errors.push({
            path: action.path,
            message: `Incomplete choices for the ${expected} change(s)`,
          });
          summary.skipped += 1;
          continue;
        }

        if (choices.some((choice) => !['keep', 'skip', 'unstage'].includes(choice))) {
          summary.errors.push({
            path: action.path,
            message: 'Invalid choice in one of the changes',
          });
          summary.skipped += 1;
          continue;
        }

        const applied = await newFile.applyFile(
          action.root,
          action,
          action.analysis,
          choices
        );
        if (applied) {
          summary.merged += 1;
        } else {
          summary.skipped += 1;
        }
        continue;
      }

      if (action.kind === 'hunk') {
        const choices = hunkDecisions[action.key];
        const expected = action.analysis ? action.analysis.conflictCount || 0 : 0;

        if (!Array.isArray(choices) || choices.length !== expected) {
          summary.errors.push({
            path: action.path,
            message: `Incomplete choices for the ${expected} conflict(s)`,
          });
          summary.skipped += 1;
          continue;
        }

        if (choices.some((choice) => !['keep', 'unstage', 'skip'].includes(choice))) {
          summary.errors.push({
            path: action.path,
            message: 'Invalid choice in one of the conflicts',
          });
          summary.skipped += 1;
          continue;
        }

        await merge.applyAnalysis(action.root, action, action.analysis, choices);
        summary.merged += 1;
        continue;
      }

      if (action.kind === 'conflict') {
        const decision = fileDecisions[action.key];
        if (decision === 'stage') {
          await git.stageFile(action.root, action.path, action.origPath);
          summary.staged += 1;
        } else if (decision === 'unstage') {
          await git.unstageFile(action.root, action.path, action.hasHead, action.origPath);
          summary.unstaged += 1;
        } else {
          summary.skipped += 1;
        }
        continue;
      }

      if (action.kind === 'stage') {
        await git.stageFile(action.root, action.path, action.origPath);
        summary.staged += 1;
      } else if (action.kind === 'unstage') {
        await git.unstageFile(action.root, action.path, action.hasHead, action.origPath);
        summary.unstaged += 1;
      } else {
        summary.skipped += 1;
      }
    } catch (error) {
      summary.errors.push({
        path: action.path,
        message: String(error.stderr || error.message || error).trim(),
      });
      summary.skipped += 1;
    }
  }

  return summary;
}

/**
 * Compares two already sorted key lists.
 * @param {string[]} a
 * @param {string[]} b
 */
function sameKeys(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

module.exports = {
  keyOf,
  planInversion,
  executeActions,
  sameKeys,
};
