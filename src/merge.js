'use strict';

/**
 * Per-hunk inversion using a three-way merge:
 *
 *   ours   = HEAD     (what the commit would be with nothing staged)
 *   base   = index    (HEAD + staged changes)
 *   theirs = worktree (index + unstaged changes)
 *
 * The merge applies the unstaged changes on top of HEAD. Where both layers
 * touch the same text, Git reports a conflict and the user decides block by
 * block. The worktree content is never modified: the result goes to the index.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isUtf8 } = require('buffer');

const git = require('./git');

const MAX_TEXT_BYTES = 512 * 1024;
const FULL_VIEW_MAX_LINES = 400;
const CONTEXT_LINES = 8;
const LFS_POINTER_PREFIX = 'version https://git-lfs.github.com/spec/';

/**
 * @typedef {Object} MergeBlock
 * @property {number} id
 * @property {string[]} base
 * @property {string[]} theirs
 * @property {string[]} contextBefore
 * @property {string[]} contextAfter
 */

/**
 * @typedef {Object} MergeAnalysis
 * @property {boolean} supported
 * @property {string} [reason]
 * @property {string} [fingerprint]
 * @property {string} [mode]
 * @property {number} [conflictCount]
 * @property {Array<{type: 'text', lines: string[]}|{type: 'conflict', id: number, ours: string[], base: string[], theirs: string[]}>} [segments]
 * @property {MergeBlock[]} [blocks]
 * @property {number} [lineCount]
 * @property {boolean} [truncated]
 * @property {{ours: boolean, base: boolean, theirs: boolean}} [eol]
 */

/**
 * @param {Buffer} buffer
 */
function endsWithNewline(buffer) {
  return buffer.length > 0 && buffer[buffer.length - 1] === 0x0a;
}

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
 * An LFS blob is a text pointer; merging it is meaningless.
 * @param {Buffer} buffer
 */
function looksLikeLfsPointer(buffer) {
  if (buffer.length > 1024) {
    return false;
  }
  return buffer.toString('utf8', 0, Math.min(buffer.length, 200)).startsWith(LFS_POINTER_PREFIX);
}

/**
 * @param {string} root
 * @param {Buffer} ours
 * @param {Buffer} base
 * @param {Buffer} theirs
 * @returns {Promise<{text?: string, labels?: {ours: string, base: string, theirs: string}, conflictCount?: number, error?: string}>}
 */
async function runThreeWayMerge(root, ours, base, theirs) {
  const token = crypto.randomBytes(8).toString('hex');
  const labels = {
    ours: `GSI_OURS_${token}`,
    base: `GSI_BASE_${token}`,
    theirs: `GSI_THEIRS_${token}`,
  };

  const directory = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'git-stage-inverter-merge-')
  );

  try {
    const oursPath = path.join(directory, 'ours');
    const basePath = path.join(directory, 'base');
    const theirsPath = path.join(directory, 'theirs');

    await Promise.all([
      fs.promises.writeFile(oursPath, ours),
      fs.promises.writeFile(basePath, base),
      fs.promises.writeFile(theirsPath, theirs),
    ]);

    const result = await git.runGitRaw(root, [
      'merge-file',
      '--diff3',
      '-p',
      '-L',
      labels.ours,
      '-L',
      labels.base,
      '-L',
      labels.theirs,
      oursPath,
      basePath,
      theirsPath,
    ]);

    if (result.spawnError) {
      return { error: 'Git was not found to calculate the merge' };
    }
    // 0 = no conflicts; 1..127 = conflict count; negative = error.
    if (result.code < 0 || result.code > 127) {
      return { error: (result.stderr || 'failed to calculate the merge').trim() };
    }

    return {
      text: result.stdout.toString('utf8'),
      labels,
      conflictCount: result.code,
    };
  } finally {
    fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * @param {string} text
 * @param {{ours: string, base: string, theirs: string}} labels
 */
function parseMergeOutput(text, labels) {
  const lines = text.split('\n');
  const segments = [];
  let textLines = [];
  let index = 0;
  let conflictId = 0;

  const oursMarker = `<<<<<<< ${labels.ours}`;
  const baseMarker = `||||||| ${labels.base}`;
  const separator = '=======';
  const theirsMarker = `>>>>>>> ${labels.theirs}`;

  while (index < lines.length) {
    if (lines[index].startsWith(oursMarker)) {
      if (textLines.length) {
        segments.push({ type: 'text', lines: textLines });
        textLines = [];
      }

      index += 1;
      const ours = [];
      while (
        index < lines.length &&
        !lines[index].startsWith(baseMarker) &&
        lines[index] !== separator
      ) {
        ours.push(lines[index]);
        index += 1;
      }

      const base = [];
      if (index < lines.length && lines[index].startsWith(baseMarker)) {
        index += 1;
        while (index < lines.length && lines[index] !== separator) {
          base.push(lines[index]);
          index += 1;
        }
      }

      if (index >= lines.length || lines[index] !== separator) {
        throw new Error('Unexpected merge output (missing separator)');
      }
      index += 1;

      const theirs = [];
      while (index < lines.length && !lines[index].startsWith(theirsMarker)) {
        theirs.push(lines[index]);
        index += 1;
      }

      if (index >= lines.length) {
        throw new Error('Unexpected merge output (missing conflict end)');
      }
      index += 1;

      segments.push({ type: 'conflict', id: conflictId, ours, base, theirs });
      conflictId += 1;
      continue;
    }

    textLines.push(lines[index]);
    index += 1;
  }

  if (textLines.length) {
    segments.push({ type: 'text', lines: textLines });
  }

  return segments;
}

/**
 * @param {NonNullable<MergeAnalysis['segments']>} segments
 * @returns {MergeBlock[]}
 */
function collectBlocks(segments) {
  /** @type {MergeBlock[]} */
  const blocks = [];

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment.type !== 'conflict') {
      continue;
    }

    const previous = segments[index - 1];
    const next = segments[index + 1];

    blocks.push({
      id: segment.id,
      base: segment.base,
      theirs: segment.theirs,
      contextBefore:
        previous && previous.type === 'text' ? previous.lines.slice(-CONTEXT_LINES) : [],
      contextAfter: next && next.type === 'text' ? next.lines.slice(0, CONTEXT_LINES) : [],
    });
  }

  return blocks;
}

/**
 * Checks whether a file with staged + unstaged changes can be inverted by
 * hunk. Returns `supported: false` for cases where only a whole-file
 * decision is safe.
 *
 * @param {string} root
 * @param {import('./git').GitFile} file
 * @returns {Promise<MergeAnalysis>}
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

  try {
    const [indexEntry, headEntry] = await Promise.all([
      git.getIndexEntry(root, file.path),
      git.getTreeEntry(root, 'HEAD', file.path),
    ]);

    if (!indexEntry) {
      return unsupported('File has no index entry (staged deletion)');
    }
    if (indexEntry.mode !== '100644' && indexEntry.mode !== '100755') {
      return unsupported('Binary, symlink, or submodule');
    }
    if (!headEntry) {
      return unsupported('New file: it only exists in the index');
    }
    if (headEntry.mode !== indexEntry.mode) {
      return unsupported('File mode change — whole-file decision');
    }

    const [headBlob, indexBlob, worktree] = await Promise.all([
      git.getBlobAtRevision(root, 'HEAD', file.path),
      git.getBlobAtRevision(root, ':0', file.path),
      git.readWorktreeAsGitBlob(root, file.path),
    ]);

    if (!headBlob || !indexBlob) {
      return unsupported('Content unavailable in history or in the index');
    }
    if (!worktree) {
      return unsupported('File deleted from disk');
    }

    for (const buffer of [headBlob, indexBlob, worktree.content]) {
      if (buffer.length > MAX_TEXT_BYTES) {
        return unsupported('File too large to resolve by hunk');
      }
      if (!isTextBuffer(buffer) || looksLikeLfsPointer(buffer)) {
        return unsupported('Binary content or managed by LFS');
      }
    }

    if (indexBlob.equals(headBlob)) {
      return unsupported('No staged change');
    }
    if (worktree.content.equals(indexBlob)) {
      return unsupported('No unstaged change');
    }

    const mergeResult = await runThreeWayMerge(root, headBlob, indexBlob, worktree.content);
    if (mergeResult.error || typeof mergeResult.text !== 'string' || !mergeResult.labels) {
      return unsupported(mergeResult.error || 'Could not calculate the merge');
    }

    const segments = parseMergeOutput(mergeResult.text, mergeResult.labels);
    const blocks = collectBlocks(segments);
    const conflictSegments = segments.filter((segment) => segment.type === 'conflict');

    if (mergeResult.conflictCount > 0 && conflictSegments.length === 0) {
      return unsupported('Could not parse the merge conflicts');
    }
    if (conflictSegments.length !== mergeResult.conflictCount) {
      return unsupported('The merge returned an unexpected number of conflicts');
    }

    const fingerprint = crypto
      .createHash('sha256')
      .update(
        [headEntry.mode, headEntry.sha, indexEntry.sha, worktree.sha].join('|')
      )
      .digest('hex');

    const lineCount = mergeResult.text.split('\n').length;

    return {
      supported: true,
      fingerprint,
      mode: indexEntry.mode,
      conflictCount: conflictSegments.length,
      segments,
      blocks,
      lineCount,
      truncated: lineCount > FULL_VIEW_MAX_LINES,
      eol: {
        ours: endsWithNewline(headBlob),
        base: endsWithNewline(indexBlob),
        theirs: endsWithNewline(worktree.content),
      },
    };
  } catch (error) {
    return unsupported(
      `Failed to analyze the file: ${String(error.message || error).trim()}`
    );
  }
}

/**
 * Builds the final index text. Without conflicts it is the pure merge
 * (HEAD + unstaged). For each conflict:
 *  - keep    -> worktree content (staged + unstaged);
 *  - unstage -> HEAD content (nothing staged);
 *  - skip    -> current index content (keep it as it was).
 *
 * A merge adds a newline after the final marker; that newline is an artifact
 * and is removed. If the last block is a conflict, the final newline is
 * decided by the chosen side (to preserve files without a trailing newline).
 *
 * @param {NonNullable<MergeAnalysis['segments']>} segments
 * @param {string[]} choices
 * @param {{ours?: boolean, base?: boolean, theirs?: boolean}} [eol]
 */
function composeResolved(segments, choices, eol = {}) {
  const working = segments.slice();

  let trailingMarkerArtifact = false;
  const last = working[working.length - 1];
  const previous = working[working.length - 2];

  if (
    last &&
    last.type === 'text' &&
    last.lines.length === 1 &&
    last.lines[0] === '' &&
    previous &&
    previous.type === 'conflict'
  ) {
    working.pop();
    trailingMarkerArtifact = true;
  }

  /** @type {string[]} */
  const result = [];
  /** @type {{type: 'text'}|{type: 'conflict', choice: string}|null} */
  let lastPart = null;

  for (const segment of working) {
    if (segment.type === 'text') {
      result.push(...segment.lines);
      lastPart = { type: 'text' };
      continue;
    }

    const choice = choices[segment.id];
    if (choice === 'keep') {
      result.push(...segment.theirs);
    } else if (choice === 'unstage') {
      result.push(...segment.ours);
    } else if (choice === 'skip') {
      result.push(...segment.base);
    } else {
      throw new Error(`Missing choice for conflict ${segment.id + 1}`);
    }
    lastPart = { type: 'conflict', choice };
  }

  let text = result.join('\n');

  if (trailingMarkerArtifact && lastPart && lastPart.type === 'conflict') {
    const shouldEndWithNewline =
      lastPart.choice === 'keep'
        ? Boolean(eol.theirs)
        : lastPart.choice === 'unstage'
          ? Boolean(eol.ours)
          : Boolean(eol.base);

    if (shouldEndWithNewline) {
      text += '\n';
    }
  }

  return text;
}

/**
 * Applies the result to the index without touching the disk.
 * @param {string} root
 * @param {{path: string}} file
 * @param {MergeAnalysis} analysis
 * @param {string[]} [choices]
 */
async function applyAnalysis(root, file, analysis, choices = []) {
  if (!analysis.supported || !analysis.segments || !analysis.mode) {
    throw new Error(analysis.reason || 'Merge analysis unavailable');
  }

  const content = composeResolved(analysis.segments, choices, analysis.eol);
  await git.writeIndexBlob(root, file.path, analysis.mode, Buffer.from(content, 'utf8'));
}

module.exports = {
  analyzeFile,
  applyAnalysis,
  composeResolved,
  parseMergeOutput,
  collectBlocks,
  MAX_TEXT_BYTES,
  FULL_VIEW_MAX_LINES,
};
