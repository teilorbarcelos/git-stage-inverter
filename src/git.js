'use strict';

/**
 * Small wrapper around the Git CLI.
 *
 * Everything here works with paths relative to the repository root, exactly
 * as `git status --porcelain` returns them. No operation changes the content
 * of files: only the index (stage) is touched.
 */

const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * @param {string} cwd
 * @param {string[]} args
 * @returns {Promise<Buffer>}
 */
function runGitBuffer(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      {
        encoding: 'buffer',
        maxBuffer: MAX_BUFFER,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout ? stdout.toString('utf8') : '';
          error.stderr = stderr ? stderr.toString('utf8') : '';
          reject(error);
          return;
        }
        resolve(stdout);
      }
    );
  });
}

/**
 * @param {string} cwd
 * @param {string[]} args
 * @returns {Promise<string>}
 */
async function runGit(cwd, args) {
  return (await runGitBuffer(cwd, args)).toString('utf8');
}

/**
 * Runs Git without rejecting on exit code. Required for commands such as
 * `git merge-file`, which return the number of conflicts as the exit code.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {Promise<{code: number, stdout: Buffer, stderr: string, spawnError: Error|null}>}
 */
function runGitRaw(cwd, args) {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      {
        encoding: 'buffer',
        maxBuffer: MAX_BUFFER,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        let code = 0;
        let spawnError = null;

        if (error) {
          if (typeof error.code === 'number') {
            code = error.code;
          } else {
            code = -1;
            spawnError = error;
          }
        }

        resolve({
          code,
          stdout: stdout || Buffer.alloc(0),
          stderr: stderr ? stderr.toString('utf8') : '',
          spawnError,
        });
      }
    );
  });
}

/**
 * Compares paths in a Windows-friendly way.
 * @param {string} a
 * @param {string} b
 */
function samePath(a, b) {
  if (!a || !b) {
    return false;
  }
  const normalize = (value) => {
    const normalized = path.normalize(value);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  return normalize(a) === normalize(b);
}

/**
 * Finds the repository root that contains each given directory.
 * @param {string[]} directories
 * @returns {Promise<string[]>}
 */
async function findRepositories(directories) {
  const roots = new Map();
  for (const directory of directories) {
    if (!directory) {
      continue;
    }
    try {
      const topLevel = (await runGit(directory, ['rev-parse', '--show-toplevel'])).trim();
      if (topLevel) {
        const normalized = path.normalize(topLevel);
        roots.set(normalized.toLowerCase(), normalized);
      }
    } catch {
      // Directory outside a Git repository: ignore.
    }
  }
  return [...roots.values()];
}

/**
 * @typedef {Object} GitFile
 * @property {string} path Path relative to the root (always with "/").
 * @property {string|undefined} origPath Previous path for renames/copies.
 * @property {string} x Index status (first porcelain column).
 * @property {string} y Worktree status (second porcelain column).
 * @property {boolean} staged Has staged changes?
 * @property {boolean} unstaged Has unstaged changes?
 * @property {boolean} untracked Is it a new untracked file?
 * @property {boolean} unmerged Is it in a merge conflict?
 */

/**
 * Reads the status of a repository.
 * @param {string} root
 * @returns {Promise<{root: string, name: string, branch: string, hasHead: boolean, files: GitFile[]}>}
 */
async function getRepoStatus(root) {
  const hasHead = await hasCommit(root);

  let branch;
  try {
    branch = (await runGit(root, ['symbolic-ref', '--short', '-q', 'HEAD'])).trim();
  } catch {
    branch = '';
  }
  if (!branch) {
    if (hasHead) {
      try {
        branch = `detached@${(await runGit(root, ['rev-parse', '--short', 'HEAD'])).trim()}`;
      } catch {
        branch = 'detached';
      }
    } else {
      branch = 'no commits';
    }
  }

  const raw = await runGit(root, [
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--ignore-submodules=none',
  ]);

  return {
    root,
    name: path.basename(root) || root,
    branch,
    hasHead,
    files: parsePorcelainZ(raw),
  };
}

/**
 * @param {string} root
 */
async function hasCommit(root) {
  try {
    await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

/**
 * Converts `git status --porcelain=v1 -z` output into a file list.
 * Each entry is "XY path"; for renames the previous path comes as the next
 * token.
 * @param {string} raw
 * @returns {GitFile[]}
 */
function parsePorcelainZ(raw) {
  const tokens = raw.split('\0');
  const files = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) {
      continue;
    }

    const x = token[0];
    const y = token[1];

    // "!!" means ignored by Git; not relevant here.
    if (x === '!') {
      continue;
    }

    let filePath = token.slice(3);
    /** @type {string|undefined} */
    let origPath;

    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      origPath = tokens[index + 1] || undefined;
      index += 1;
    }

    if (x === '?' && y === '?') {
      files.push({
        path: filePath,
        origPath,
        x,
        y,
        staged: false,
        unstaged: true,
        untracked: true,
        unmerged: false,
      });
      continue;
    }

    const unmerged =
      x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D');

    files.push({
      path: filePath,
      origPath,
      x,
      y,
      staged: x !== ' ',
      unstaged: y !== ' ',
      untracked: false,
      unmerged,
    });
  }

  // The same path can appear twice (e.g., a staged deletion plus a recreated
  // untracked file). Merge both into a single entry for the panel.
  const byPath = new Map();
  for (const file of files) {
    const existing = byPath.get(file.path);
    if (!existing) {
      byPath.set(file.path, { ...file });
      continue;
    }
    if (file.staged) {
      existing.staged = true;
      existing.x = file.x;
    }
    if (file.unstaged) {
      existing.unstaged = true;
      existing.y = file.y;
    }
    existing.untracked = existing.untracked || file.untracked;
    existing.unmerged = existing.unmerged || file.unmerged;
    if (!existing.origPath && file.origPath) {
      existing.origPath = file.origPath;
    }
  }

  const merged = [...byPath.values()];
  merged.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  return merged;
}

/**
 * Literal pathspec prefix: prevents "*", "?" etc. in a filename from being
 * interpreted as wildcards by Git.
 * @param {string} filePath
 */
function literalPathspec(filePath) {
  return `:(literal)${filePath}`;
}

/**
 * @param {Array<string|undefined>} paths
 * @returns {string[]}
 */
function uniquePaths(paths) {
  const seen = new Set();
  const result = [];
  for (const value of paths) {
    if (!value || seen.has(value)) {
      continue;
    }
    seen.add(value);
    result.push(value);
  }
  return result;
}

/**
 * Stages a file (git add), including deletions.
 * @param {string} root
 * @param {string} filePath
 * @param {string} [origPath]
 */
async function stageFile(root, filePath, origPath) {
  const paths = uniquePaths([filePath, origPath]).map(literalPathspec);
  await runGit(root, ['add', '-A', '--', ...paths]);
}

/**
 * Unstages a file (git restore --staged), keeping its content on disk.
 * @param {string} root
 * @param {string} filePath
 * @param {boolean} hasHead
 * @param {string} [origPath]
 */
async function unstageFile(root, filePath, hasHead, origPath) {
  const paths = uniquePaths([filePath, origPath]).map(literalPathspec);

  if (hasHead) {
    try {
      await runGit(root, ['restore', '--staged', '--', ...paths]);
      return;
    } catch {
      // Older Git or a special case: use the classic path.
      await runGit(root, ['reset', '-q', 'HEAD', '--', ...paths]);
      return;
    }
  }

  // Repository without commits: the index may contain new files.
  await runGit(root, [
    'rm',
    '--cached',
    '-r',
    '-q',
    '-f',
    '--ignore-unmatch',
    '--',
    ...paths,
  ]);
}

/**
 * Reads a blob from a revision (e.g., "HEAD" or ":0" for the index).
 * @param {string} root
 * @param {string} revision
 * @param {string} filePath
 * @returns {Promise<Buffer|null>}
 */
async function getBlobAtRevision(root, revision, filePath) {
  try {
    return await runGitBuffer(root, ['show', `${revision}:${filePath}`]);
  } catch {
    return null;
  }
}

/**
 * Index entry for a path (stage 0).
 * @param {string} root
 * @param {string} filePath
 * @returns {Promise<{mode: string, sha: string, stage: number}|null>}
 */
async function getIndexEntry(root, filePath) {
  try {
    const raw = await runGit(root, ['ls-files', '-s', '-z', '--', literalPathspec(filePath)]);
    for (const entry of raw.split('\0')) {
      if (!entry) {
        continue;
      }
      const tabIndex = entry.indexOf('\t');
      if (tabIndex === -1) {
        continue;
      }
      const [mode, sha, stage] = entry.slice(0, tabIndex).split(' ');
      const entryPath = entry.slice(tabIndex + 1);
      if (entryPath === filePath && stage === '0') {
        return { mode, sha, stage: 0 };
      }
    }
  } catch {
    // No index entry.
  }
  return null;
}

/**
 * Tree entry (e.g., HEAD) for a path.
 * @param {string} root
 * @param {string} revision
 * @param {string} filePath
 * @returns {Promise<{mode: string, type: string, sha: string}|null>}
 */
async function getTreeEntry(root, revision, filePath) {
  try {
    const raw = await runGit(root, ['ls-tree', '-z', revision, '--', literalPathspec(filePath)]);
    for (const entry of raw.split('\0')) {
      if (!entry) {
        continue;
      }
      const tabIndex = entry.indexOf('\t');
      if (tabIndex === -1) {
        continue;
      }
      const [mode, type, sha] = entry.slice(0, tabIndex).split(' ');
      const entryPath = entry.slice(tabIndex + 1);
      if (entryPath === filePath) {
        return { mode, type, sha };
      }
    }
  } catch {
    // Path absent in the revision.
  }
  return null;
}

/**
 * Reads the worktree content already normalized by Git filters (CRLF,
 * .gitattributes, etc.). The written blob is what the index would see.
 * @param {string} root
 * @param {string} filePath
 * @returns {Promise<{sha: string, content: Buffer}|null>}
 */
async function readWorktreeAsGitBlob(root, filePath) {
  const absolutePath = path.join(root, filePath);

  try {
    const stat = await fs.promises.stat(absolutePath);
    if (!stat.isFile()) {
      return null;
    }
  } catch {
    return null;
  }

  const sha = (
    await runGit(root, ['hash-object', '-w', `--path=${filePath}`, '--', absolutePath])
  ).trim();

  const content = await runGitBuffer(root, ['cat-file', 'blob', sha]);
  return { sha, content };
}

/**
 * Writes content into the index as a blob without touching the disk.
 * @param {string} root
 * @param {string} filePath
 * @param {string} mode E.g., "100644" or "100755".
 * @param {Buffer} content Already normalized content (LF, no filters).
 * @returns {Promise<string>} Blob SHA.
 */
async function writeIndexBlob(root, filePath, mode, content) {
  const directory = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'git-stage-inverter-blob-')
  );

  try {
    const tempFile = path.join(directory, 'content');
    await fs.promises.writeFile(tempFile, content);

    const sha = (
      await runGit(root, ['hash-object', '-w', '--no-filters', '--', tempFile])
    ).trim();

    await runGit(root, [
      'update-index',
      '--add',
      '--cacheinfo',
      `${mode},${sha},${filePath}`,
    ]);

    return sha;
  } finally {
    fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Returns the unstaged diff (index -> worktree) for a single file.
 * @param {string} root
 * @param {string} filePath
 * @returns {Promise<string>}
 */
async function getUnstagedDiff(root, filePath) {
  return runGit(root, [
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--unified=3',
    '--',
    literalPathspec(filePath),
  ]);
}

/**
 * Applies a patch to the index only, leaving the worktree untouched.
 * The patch is checked first so a failure does not leave a partial update.
 * @param {string} root
 * @param {string} patch
 */
async function applyCachedPatch(root, patch) {
  const directory = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), 'git-stage-inverter-patch-')
  );

  try {
    const patchFile = path.join(directory, 'change.patch');
    await fs.promises.writeFile(patchFile, patch);

    await runGit(root, [
      'apply',
      '--cached',
      '--check',
      '--whitespace=nowarn',
      '--',
      patchFile,
    ]);
    await runGit(root, [
      'apply',
      '--cached',
      '--whitespace=nowarn',
      '--',
      patchFile,
    ]);
  } finally {
    fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = {
  findRepositories,
  getRepoStatus,
  getBlobAtRevision,
  getIndexEntry,
  getTreeEntry,
  readWorktreeAsGitBlob,
  writeIndexBlob,
  getUnstagedDiff,
  applyCachedPatch,
  stageFile,
  unstageFile,
  samePath,
  runGit,
  runGitBuffer,
  runGitRaw,
};
