'use strict';

/**
 * Review support for files that are new in the index (staged as "A") and then
 * modified in the worktree.
 *
 * Such a file has no HEAD version, so a three-way merge is not possible. What
 * we can do is show the unstaged diff (index -> worktree) and let the user
 * choose which changes enter the commit. The baseline in the index stays
 * staged unless the user removes the whole file from the index.
 *
 * Nothing here touches the worktree: selected hunks are applied to the index
 * with `git apply --cached`.
 */

const crypto = require('crypto');
const { isUtf8 } = require('buffer');

const git = require('./git');

const MAX_TEXT_BYTES = 512 * 1024;
const LFS_POINTER_PREFIX = 'version https://git-lfs.github.com/spec/';

/**
 * @typedef {Object} NewFileHunk
 * @property {number} id
 * @property {string} header
 * @property {string[]} lines
 * @property {string[]} base
 * @property {string[]} theirs
 */

/**
 * @typedef {Object} NewFileAnalysis
 * @property {boolean} supported
 * @property {string} [reason]
 * @property {string} [fingerprint]
 * @property {string} [mode]
 * @property {string} [header]
 * @property {NewFileHunk[]} [hunks]
 * @property {string} [patch]
 */

/**
 * @param {Buffer} buffer
 */
function isTextBuffer(buffer) {
  if (buffer.indexOf(0) !== -1) {
    return false;
  }

  if (typeof isUtf8 === 'function') {
    return isUtf8(buffer);
  }

  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {Buffer} buffer
 */
function looksLikeLfsPointer(buffer) {
  if (buffer.length > 1024) {
    return false;
  }
  return buffer.toString('utf8', 0, Math.min(buffer.length, 200)).startsWith(LFS_POINTER_PREFIX);
}

/**
 * Splits a single-file unified diff into its header and raw hunks.
 * @param {string} patch
 * @returns {{header: string, rawHunks: Array<{header: string, lines: string[]}>}|null}
 */
function parsePatch(patch) {
  const lines = patch.split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }

  const header = [];
  const rawHunks = [];
  let current = null;

  for (const line of lines) {
    if (line.startsWith('diff --git ') && (current || rawHunks.length)) {
      // A single path was requested; multiple sections are unexpected.
      return null;
    }

    if (line.startsWith('@@ ')) {
      if (current) {
        rawHunks.push(current);
      }
      current = { header: line, lines: [] };
      continue;
    }

    if (!current) {
      header.push(line);
    } else {
      current.lines.push(line);
    }
  }

  if (current) {
    rawHunks.push(current);
  }

  return { header: header.join('\n'), rawHunks };
}

/**
 * @param {{header: string, lines: string[]}} raw
 * @param {number} id
 * @returns {NewFileHunk}
 */
function toHunk(raw, id) {
  const base = [];
  const theirs = [];

  for (const line of raw.lines) {
    if (line.startsWith('\\')) {
      continue;
    }
    if (line.startsWith(' ')) {
      base.push(line.slice(1));
      theirs.push(line.slice(1));
    } else if (line.startsWith('-')) {
      base.push(line.slice(1));
    } else if (line.startsWith('+')) {
      theirs.push(line.slice(1));
    }
  }

  return { id, header: raw.header, lines: raw.lines, base, theirs };
}

/**
 * @param {string} root
 * @param {import('./git').GitFile} file
 * @returns {Promise<NewFileAnalysis>}
 */
async function analyzeFile(root, file) {
  const unsupported = (reason) => ({ supported: false, reason });

  if (!file.staged || !file.unstaged) {
    return unsupported('The file does not have both layers of changes');
  }
  if (file.unmerged) {
    return unsupported('File has merge conflicts');
  }
  if (file.origPath) {
    return unsupported('Rename or copy — whole-file decision');
  }
  if (file.x !== 'A') {
    return unsupported('Not a new file in the index');
  }

  try {
    const [indexEntry, headEntry] = await Promise.all([
      git.getIndexEntry(root, file.path),
      git.getTreeEntry(root, 'HEAD', file.path),
    ]);

    if (!indexEntry) {
      return unsupported('File has no index entry');
    }
    if (headEntry) {
      return unsupported('File already exists in HEAD');
    }
    if (indexEntry.mode !== '100644' && indexEntry.mode !== '100755') {
      return unsupported('Binary, symlink, or submodule');
    }

    const [indexBlob, worktree] = await Promise.all([
      git.getBlobAtRevision(root, ':0', file.path),
      git.readWorktreeAsGitBlob(root, file.path),
    ]);

    if (!indexBlob) {
      return unsupported('Content unavailable in the index');
    }
    if (!worktree) {
      return unsupported('File deleted from disk');
    }

    for (const buffer of [indexBlob, worktree.content]) {
      if (buffer.length > MAX_TEXT_BYTES) {
        return unsupported('File too large to resolve by hunk');
      }
      if (!isTextBuffer(buffer) || looksLikeLfsPointer(buffer)) {
        return unsupported('Binary content or managed by LFS');
      }
    }

    if (worktree.content.equals(indexBlob)) {
      return unsupported('No unstaged changes');
    }

    const patch = await git.getUnstagedDiff(root, file.path);
    if (!patch.trim()) {
      return unsupported('No unstaged changes');
    }
    if (/^GIT binary patch$/m.test(patch) || /^Binary files /m.test(patch)) {
      return unsupported('Binary content or managed by LFS');
    }
    if (/^old mode /m.test(patch) || /^new mode /m.test(patch)) {
      return unsupported('File mode change — whole-file decision');
    }

    const parsed = parsePatch(patch);
    if (!parsed || !parsed.header || parsed.rawHunks.length === 0) {
      return unsupported('Could not read the unstaged changes');
    }

    const hunks = parsed.rawHunks.map(toHunk);
    const fingerprint = crypto
      .createHash('sha256')
      .update([indexEntry.sha, worktree.sha, patch].join('|'))
      .digest('hex');

    return {
      supported: true,
      mode: 'new-file',
      fingerprint,
      header: parsed.header,
      hunks,
      patch,
    };
  } catch (error) {
    return unsupported(
      `Failed to analyze the new file: ${String(error.message || error).trim()}`
    );
  }
}

/**
 * Builds the patch with only the hunks chosen as "keep".
 * @param {NewFileAnalysis} analysis
 * @param {string[]} choices
 * @returns {string|null}
 */
function buildPatch(analysis, choices) {
  const selected = (analysis.hunks || []).filter(
    (hunk, index) => choices[index] === 'keep'
  );

  if (!selected.length) {
    return null;
  }

  const parts = [analysis.header];
  for (const hunk of selected) {
    parts.push([hunk.header, ...hunk.lines].join('\n'));
  }

  return `${parts.join('\n')}\n`;
}

/**
 * Applies the selected hunks to the index. Returns false when nothing was
 * selected (the index stays as it is).
 * @param {string} root
 * @param {{path: string}} file
 * @param {NewFileAnalysis} analysis
 * @param {string[]} choices
 */
async function applyFile(root, file, analysis, choices) {
  const patch = buildPatch(analysis, choices);
  if (!patch) {
    return false;
  }

  await git.applyCachedPatch(root, patch);
  return true;
}

module.exports = {
  analyzeFile,
  applyFile,
  buildPatch,
  parsePatch,
  MAX_TEXT_BYTES,
};
