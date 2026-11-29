'use strict';

/**
 * Tests for the Git and three-way merge logic (without VS Code).
 * They run against real temporary repositories using the Git CLI.
 */

const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const git = require('../src/git');
const invert = require('../src/invert');

let passed = 0;

function gitIn(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
}

function gitInBuffer(root, args) {
  return execFileSync('git', ['-C', root, ...args], { windowsHide: true });
}

function writeIn(root, relativePath, content) {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

async function createRepository() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsi-test-'));
  gitIn(root, ['init', '-q', '-b', 'main']);
  gitIn(root, ['config', 'user.email', 'test@example.com']);
  gitIn(root, ['config', 'user.name', 'Test']);
  gitIn(root, ['config', 'core.autocrlf', 'false']);
  return root;
}

function snapshotWorktree(root) {
  const result = new Map();

  function walk(directory, prefix) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!prefix && entry.name === '.git') {
        continue;
      }
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(absolute, relative);
      } else {
        result.set(relative, fs.readFileSync(absolute));
      }
    }
  }

  walk(root, '');
  return result;
}

function assertSameSnapshot(actual, expected) {
  assert.deepStrictEqual([...actual.keys()].sort(), [...expected.keys()].sort());
  for (const [key, value] of expected) {
    assert.ok(actual.get(key).equals(value), `Content of ${key} changed on disk`);
  }
}

async function statusOf(root) {
  const status = await git.getRepoStatus(root);
  return {
    status,
    map: new Map(status.files.map((file) => [file.path, file])),
  };
}

async function planFor(status) {
  return invert.planInversion(
    [status],
    [{ root: status.root, paths: status.files.map((file) => file.path) }]
  );
}

function actionsByPath(plan) {
  return new Map(plan.actions.map((action) => [action.path, action]));
}

function choices(count, value) {
  return new Array(count).fill(value);
}

async function testDistinctRegionsMergeCleanly() {
  const root = await createRepository();

  writeIn(root, 'clean.txt', 'one\ntwo\nthree\nfour\nfive\n');
  gitIn(root, ['add', '-A']);
  gitIn(root, ['commit', '-q', '-m', 'initial']);

  // Staged: change line 2.
  writeIn(root, 'clean.txt', 'one\ntwo-STAGED\nthree\nfour\nfive\n');
  gitIn(root, ['add', 'clean.txt']);

  // Unstaged: change line 4 (without touching line 2).
  writeIn(root, 'clean.txt', 'one\ntwo-STAGED\nthree\nfour-FEATURE\nfive\n');

  const before = snapshotWorktree(root);
  const { status } = await statusOf(root);
  const plan = await planFor(status);
  const action = actionsByPath(plan).get('clean.txt');

  assert.strictEqual(plan.fileConflicts.length, 0);
  assert.strictEqual(plan.hunkConflicts.length, 0);
  assert.strictEqual(action.kind, 'merge');

  const summary = await invert.executeActions(plan.actions, { files: {}, hunks: {} });
  assert.strictEqual(summary.errors.length, 0, JSON.stringify(summary.errors));
  assert.strictEqual(summary.merged, 1);

  assert.strictEqual(
    gitIn(root, ['show', ':clean.txt']),
    'one\ntwo\nthree\nfour-FEATURE\nfive\n'
  );
  assertSameSnapshot(snapshotWorktree(root), before);

  const after = await statusOf(root);
  assert.strictEqual(after.map.get('clean.txt').staged, true);
  assert.strictEqual(after.map.get('clean.txt').unstaged, true);

  fs.rmSync(root, { recursive: true, force: true });
  passed += 1;
  console.log('ok 1 - distant hunks invert automatically (clean merge)');
}

async function testOverlappingBlocks() {
  const root = await createRepository();

  writeIn(root, 'shared.txt', 'base\n');
  gitIn(root, ['add', '-A']);
  gitIn(root, ['commit', '-q', '-m', 'initial']);

  writeIn(root, 'shared.txt', 'staged\n');
  gitIn(root, ['add', 'shared.txt']);
  writeIn(root, 'shared.txt', 'staged+unstaged\n');

  const before = snapshotWorktree(root);
  const { status } = await statusOf(root);
  const plan = await planFor(status);
  const action = actionsByPath(plan).get('shared.txt');

  assert.strictEqual(plan.fileConflicts.length, 0);
  assert.strictEqual(plan.hunkConflicts.length, 1);
  assert.strictEqual(action.kind, 'hunk');
  assert.strictEqual(plan.hunkConflicts[0].blockCount, 1);
  assert.strictEqual(plan.hunkConflicts[0].blocks.length, 1);
  assert.ok(plan.hunkConflicts[0].segments, 'small file should include full content');

  const summary = await invert.executeActions(plan.actions, {
    files: {},
    hunks: { [action.key]: choices(1, 'unstage') },
  });
  assert.strictEqual(summary.errors.length, 0, JSON.stringify(summary.errors));

  assert.strictEqual(gitIn(root, ['show', ':shared.txt']), 'base\n');
  assertSameSnapshot(snapshotWorktree(root), before);

  const after = await statusOf(root);
  assert.strictEqual(after.map.get('shared.txt').staged, false);
  assert.strictEqual(after.map.get('shared.txt').unstaged, true);

  fs.rmSync(root, { recursive: true, force: true });
  passed += 1;
  console.log('ok 2 - overlapping block with "unstage" decision');
}

async function testKeepBlock() {
  const root = await createRepository();

  writeIn(root, 'shared.txt', 'base\n');
  writeIn(root, 'other.txt', 'o\n');
  gitIn(root, ['add', '-A']);
  gitIn(root, ['commit', '-q', '-m', 'initial']);

  writeIn(root, 'shared.txt', 'staged\n');
  gitIn(root, ['add', 'shared.txt']);
  writeIn(root, 'shared.txt', 'both\n');
  writeIn(root, 'other.txt', 'o2\n');

  const { status } = await statusOf(root);
  const plan = await planFor(status);
  const action = actionsByPath(plan).get('shared.txt');
  assert.strictEqual(action.kind, 'hunk');

  const summary = await invert.executeActions(plan.actions, {
    files: {},
    hunks: { [action.key]: choices(1, 'keep') },
  });
  assert.strictEqual(summary.errors.length, 0, JSON.stringify(summary.errors));

  assert.strictEqual(gitIn(root, ['show', ':shared.txt']), 'both\n');
  const after = await statusOf(root);
  assert.strictEqual(after.map.get('shared.txt').staged, true);
  assert.strictEqual(after.map.get('shared.txt').unstaged, false);
  assert.strictEqual(after.map.get('other.txt').staged, true);

  fs.rmSync(root, { recursive: true, force: true });
  passed += 1;
  console.log('ok 3 - overlapping block with "keep and stage" decision');
}

async function testSkipBlock() {
  const root = await createRepository();

  writeIn(root, 'shared.txt', 'base\n');
  gitIn(root, ['add', '-A']);
  gitIn(root, ['commit', '-q', '-m', 'initial']);

  writeIn(root, 'shared.txt', 'staged\n');
  gitIn(root, ['add', 'shared.txt']);
  writeIn(root, 'shared.txt', 'both\n');

  const { status } = await statusOf(root);
  const plan = await planFor(status);
  const action = actionsByPath(plan).get('shared.txt');

  const summary = await invert.executeActions(plan.actions, {
    files: {},
    hunks: { [action.key]: choices(1, 'skip') },
  });
  assert.strictEqual(summary.errors.length, 0, JSON.stringify(summary.errors));

  assert.strictEqual(gitIn(root, ['show', ':shared.txt']), 'staged\n');
  const after = await statusOf(root);
  assert.strictEqual(after.map.get('shared.txt').staged, true);
  assert.strictEqual(after.map.get('shared.txt').unstaged, true);

  fs.rmSync(root, { recursive: true, force: true });
  passed += 1;
  console.log('ok 4 - overlapping block with "skip" decision');
}

async function testMixedBlocksAndCleanPart() {
  const root = await createRepository();

  const lines = ['alpha', 'beta', 'c1', 'c2', 'c3', 'c4', 'delta', 'd1', 'd2', 'd3', 'epsilon'];
  writeIn(root, 'mixed.txt', `${lines.join('\n')}\n`);
  gitIn(root, ['add', '-A']);
  gitIn(root, ['commit', '-q', '-m', 'initial']);

  const staged = lines
    .map((line) => (line === 'beta' ? 'beta-STAGED' : line === 'delta' ? 'delta-STAGED' : line))
    .join('\n');
  writeIn(root, 'mixed.txt', `${staged}\n`);
  gitIn(root, ['add', 'mixed.txt']);

  const worktree = staged
    .split('\n')
    .map((line) =>
      line === 'beta-STAGED'
        ? 'beta-BOTH'
        : line === 'delta-STAGED'
          ? 'delta-BOTH'
          : line === 'epsilon'
            ? 'epsilon-FEATURE'
            : line
    )
    .join('\n');
  writeIn(root, 'mixed.txt', `${worktree}\n`);

  const before = snapshotWorktree(root);
  const { status } = await statusOf(root);
  const plan = await planFor(status);
  const action = actionsByPath(plan).get('mixed.txt');

  assert.strictEqual(action.kind, 'hunk');
  assert.strictEqual(plan.hunkConflicts.length, 1);
  assert.strictEqual(plan.hunkConflicts[0].blockCount, 2, 'there should be two separate blocks');

  const summary = await invert.executeActions(plan.actions, {
    files: {},
    hunks: { [action.key]: ['keep', 'unstage'] },
  });
  assert.strictEqual(summary.errors.length, 0, JSON.stringify(summary.errors));

  const expected = [
    'alpha',
    'beta-BOTH',
    'c1',
    'c2',
    'c3',
    'c4',
    'delta',
    'd1',
    'd2',
    'd3',
    'epsilon-FEATURE',
    '',
  ].join('\n');

  assert.strictEqual(gitIn(root, ['show', ':mixed.txt']), expected);
  assertSameSnapshot(snapshotWorktree(root), before);

  fs.rmSync(root, { recursive: true, force: true });
  passed += 1;
  console.log('ok 5 - different decisions per block + clean hunk in the same file');
}

async function testUnbornRepository() {
  const root = await createRepository();

  writeIn(root, 'a.txt', 'a\n');
  gitIn(root, ['add', 'a.txt']);

  const { status, map } = await statusOf(root);
  assert.strictEqual(status.hasHead, false);
  assert.strictEqual(map.get('a.txt').staged, true);

  const plan = await planFor(status);
  const summary = await invert.executeActions(plan.actions, { files: {}, hunks: {} });
  assert.strictEqual(summary.errors.length, 0, JSON.stringify(summary.errors));

  const after = await statusOf(root);
  assert.strictEqual(after.map.get('a.txt').staged, false);
  assert.strictEqual(after.map.get('a.txt').untracked, true);
  assert.strictEqual(fs.existsSync(path.join(root, 'a.txt')), true);
  assert.strictEqual(gitIn(root, ['ls-files']).trim(), '');

  fs.rmSync(root, { recursive: true, force: true });
  passed += 1;
  console.log('ok 6 - repository without any commits');
}

async function testRenameRoundTrip() {
  const root = await createRepository();

  writeIn(root, 'old.txt', 'content\n');
  gitIn(root, ['add', '-A']);
  gitIn(root, ['commit', '-q', '-m', 'initial']);

  gitIn(root, ['mv', 'old.txt', 'new.txt']);

  const { status, map } = await statusOf(root);
  const renamed = map.get('new.txt');
  assert.ok(renamed, 'the rename should appear as new.txt');
  assert.strictEqual(renamed.x, 'R');
  assert.strictEqual(renamed.origPath, 'old.txt');

  const plan = await planFor(status);
  const summary = await invert.executeActions(plan.actions, { files: {}, hunks: {} });
  assert.strictEqual(summary.errors.length, 0, JSON.stringify(summary.errors));

  const after = await statusOf(root);
  assert.strictEqual(after.map.get('old.txt').unstaged, true);
  assert.strictEqual(after.map.get('old.txt').y, 'D');
  assert.strictEqual(after.map.get('new.txt').untracked, true);
  assert.ok(!after.map.get('new.txt').staged);

  const redoPlan = await planFor(after.status);
  const redoSummary = await invert.executeActions(redoPlan.actions, { files: {}, hunks: {} });
  assert.strictEqual(redoSummary.errors.length, 0, JSON.stringify(redoSummary.errors));

  const nameStatus = gitIn(root, ['diff', '--cached', '--name-status']).trim();
  assert.match(nameStatus, /^R100\told\.txt\tnew\.txt$/m);

  fs.rmSync(root, { recursive: true, force: true });
  passed += 1;
  console.log('ok 7 - staged rename and reconstruction');
}

async function testBinaryFallsBackToWholeFile() {
  const root = await createRepository();

  const headContent = Buffer.from([0, 1, 2, 3, 0]);
  writeIn(root, 'binary.bin', headContent);
  gitIn(root, ['add', '-A']);
  gitIn(root, ['commit', '-q', '-m', 'initial']);

  writeIn(root, 'binary.bin', Buffer.from([0, 1, 9, 3, 0]));
  gitIn(root, ['add', 'binary.bin']);
  writeIn(root, 'binary.bin', Buffer.from([0, 1, 9, 9, 0]));

  const { status } = await statusOf(root);
  const plan = await planFor(status);
  const action = actionsByPath(plan).get('binary.bin');

  assert.strictEqual(plan.hunkConflicts.length, 0);
  assert.strictEqual(plan.fileConflicts.length, 1);
  assert.strictEqual(action.kind, 'conflict');
  assert.match(plan.fileConflicts[0].reason, /binary|LFS/i);

  const summary = await invert.executeActions(plan.actions, {
    files: { [action.key]: 'unstage' },
    hunks: {},
  });
  assert.strictEqual(summary.errors.length, 0, JSON.stringify(summary.errors));

  assert.ok(gitInBuffer(root, ['show', ':binary.bin']).equals(headContent));

  const after = await statusOf(root);
  assert.strictEqual(after.map.get('binary.bin').staged, false);
  assert.strictEqual(after.map.get('binary.bin').unstaged, true);

  fs.rmSync(root, { recursive: true, force: true });
  passed += 1;
  console.log('ok 8 - binary file falls back to a whole-file decision');
}

async function testStagedDeletionRecreated() {
  const root = await createRepository();

  writeIn(root, 'f.txt', 'original\n');
  gitIn(root, ['add', '-A']);
  gitIn(root, ['commit', '-q', '-m', 'initial']);

  gitIn(root, ['rm', '-q', 'f.txt']);
  writeIn(root, 'f.txt', 'recreated\n');

  const { status, map } = await statusOf(root);
  const file = map.get('f.txt');
  assert.ok(file, 'both entries should be merged into one');
  assert.strictEqual(status.files.filter((entry) => entry.path === 'f.txt').length, 1);
  assert.strictEqual(file.staged, true);
  assert.strictEqual(file.unstaged, true);

  const plan = await planFor(status);
  const action = actionsByPath(plan).get('f.txt');
  assert.strictEqual(plan.fileConflicts.length, 1);
  assert.strictEqual(action.kind, 'conflict');

  const summary = await invert.executeActions(plan.actions, {
    files: { [action.key]: 'unstage' },
    hunks: {},
  });
  assert.strictEqual(summary.errors.length, 0, JSON.stringify(summary.errors));

  const after = await statusOf(root);
  assert.strictEqual(after.map.get('f.txt').staged, false);
  assert.strictEqual(after.map.get('f.txt').unstaged, true);
  assert.strictEqual(fs.readFileSync(path.join(root, 'f.txt'), 'utf8'), 'recreated\n');

  fs.rmSync(root, { recursive: true, force: true });
  passed += 1;
  console.log('ok 9 - staged deletion + recreated file (whole-file fallback)');
}

async function testCrlfNormalization() {
  const root = await createRepository();
  gitIn(root, ['config', 'core.autocrlf', 'true']);

  writeIn(root, 'crlf.txt', 'one\r\ntwo\r\n');
  gitIn(root, ['add', '-A']);
  gitIn(root, ['commit', '-q', '-m', 'initial']);

  const worktree = await git.readWorktreeAsGitBlob(root, 'crlf.txt');
  assert.ok(worktree);
  assert.strictEqual(worktree.content.toString('utf8'), 'one\ntwo\n');

  fs.rmSync(root, { recursive: true, force: true });
  passed += 1;
  console.log('ok 10 - worktree content is normalized (CRLF) before the merge');
}

async function testSpecialPathMerge() {
  const root = await createRepository();
  const relative = 'folder with space/naïve, final.txt';

  writeIn(root, relative, 'one\ntwo\nthree\nfour\nfive\n');
  gitIn(root, ['add', '-A']);
  gitIn(root, ['commit', '-q', '-m', 'initial']);

  writeIn(root, relative, 'one\ntwo-STAGED\nthree\nfour\nfive\n');
  gitIn(root, ['add', '--', relative]);
  writeIn(root, relative, 'one\ntwo-STAGED\nthree\nfour-FEATURE\nfive\n');

  const { status } = await statusOf(root);
  const plan = await planFor(status);
  const action = actionsByPath(plan).get(relative);

  assert.ok(action, 'the special path should appear in the plan');
  assert.strictEqual(action.kind, 'merge');

  const summary = await invert.executeActions(plan.actions, { files: {}, hunks: {} });
  assert.strictEqual(summary.errors.length, 0, JSON.stringify(summary.errors));
  assert.strictEqual(
    gitIn(root, ['show', `:${relative}`]),
    'one\ntwo\nthree\nfour-FEATURE\nfive\n'
  );

  fs.rmSync(root, { recursive: true, force: true });
  passed += 1;
  console.log('ok 11 - merge and index work with spaces, commas, and accents in the path');
}

async function testNoTrailingNewline() {
  {
    const root = await createRepository();
    writeIn(root, 'noeol.txt', 'one\ntwo\nthree');
    gitIn(root, ['add', '-A']);
    gitIn(root, ['commit', '-q', '-m', 'initial']);

    writeIn(root, 'noeol.txt', 'one\ntwo-STAGED\nthree');
    gitIn(root, ['add', 'noeol.txt']);
    writeIn(root, 'noeol.txt', 'one\ntwo-STAGED\nthree-FEATURE');

    const { status } = await statusOf(root);
    const plan = await planFor(status);
    const action = actionsByPath(plan).get('noeol.txt');
    assert.strictEqual(action.kind, 'hunk');

    const summary = await invert.executeActions(plan.actions, {
      files: {},
      hunks: { [action.key]: ['keep'] },
    });
    assert.strictEqual(summary.errors.length, 0, JSON.stringify(summary.errors));
    assert.strictEqual(gitIn(root, ['show', ':noeol.txt']), 'one\ntwo-STAGED\nthree-FEATURE');

    fs.rmSync(root, { recursive: true, force: true });
  }

  {
    const root = await createRepository();
    writeIn(root, 'noeol.txt', 'one\ntwo\nthree');
    gitIn(root, ['add', '-A']);
    gitIn(root, ['commit', '-q', '-m', 'initial']);

    writeIn(root, 'noeol.txt', 'one\ntwo-STAGED\nthree');
    gitIn(root, ['add', 'noeol.txt']);
    writeIn(root, 'noeol.txt', 'one\ntwo-STAGED\nthree-FEATURE');

    const { status } = await statusOf(root);
    const plan = await planFor(status);
    const action = actionsByPath(plan).get('noeol.txt');

    const summary = await invert.executeActions(plan.actions, {
      files: {},
      hunks: { [action.key]: ['unstage'] },
    });
    assert.strictEqual(summary.errors.length, 0, JSON.stringify(summary.errors));
    assert.strictEqual(gitIn(root, ['show', ':noeol.txt']), 'one\ntwo\nthree');

    fs.rmSync(root, { recursive: true, force: true });
  }

  {
    const root = await createRepository();
    writeIn(root, 'noeol.txt', 'one\ntwo\nthree\nfour\nfive');
    gitIn(root, ['add', '-A']);
    gitIn(root, ['commit', '-q', '-m', 'initial']);

    writeIn(root, 'noeol.txt', 'one\ntwo-STAGED\nthree\nfour\nfive');
    gitIn(root, ['add', 'noeol.txt']);
    writeIn(root, 'noeol.txt', 'one\ntwo-STAGED\nthree\nfour-FEATURE\nfive');

    const { status } = await statusOf(root);
    const plan = await planFor(status);
    assert.strictEqual(plan.actions[0].kind, 'merge');

    const summary = await invert.executeActions(plan.actions, { files: {}, hunks: {} });
    assert.strictEqual(summary.errors.length, 0, JSON.stringify(summary.errors));
    assert.strictEqual(
      gitIn(root, ['show', ':noeol.txt']),
      'one\ntwo\nthree\nfour-FEATURE\nfive'
    );

    fs.rmSync(root, { recursive: true, force: true });
  }

  passed += 1;
  console.log('ok 12 - files without a trailing newline keep their exact content');
}

async function testNewFileWholeUnstage() {
  const root = await createRepository();
  const relative = 'scripts/standalone.sh';

  writeIn(root, relative, 'echo one\necho two\n');
  gitIn(root, ['add', '-A']);
  writeIn(root, relative, 'echo one\necho two\necho feature\n');

  const before = snapshotWorktree(root);
  const { status, map } = await statusOf(root);
  const file = map.get(relative);

  assert.ok(file, 'the new file should appear in the status');
  assert.strictEqual(file.x, 'A');
  assert.strictEqual(file.staged, true);
  assert.strictEqual(file.unstaged, true);

  const plan = await planFor(status);
  const action = actionsByPath(plan).get(relative);

  assert.strictEqual(action.kind, 'new-file');
  assert.strictEqual(plan.fileConflicts.length, 0);
  assert.strictEqual(plan.hunkConflicts.length, 1);
  assert.strictEqual(plan.hunkConflicts[0].mode, 'new-file');
  assert.ok(plan.hunkConflicts[0].blockCount >= 1);

  const summary = await invert.executeActions(plan.actions, {
    files: {},
    hunks: {},
    newFiles: { [action.key]: true },
  });
  assert.strictEqual(summary.errors.length, 0, JSON.stringify(summary.errors));
  assert.strictEqual(summary.unstaged, 1);

  const after = await statusOf(root);
  const afterFile = after.map.get(relative);
  assert.ok(afterFile);
  assert.strictEqual(afterFile.staged, false);
  assert.strictEqual(afterFile.untracked, true);
  assert.ok(!gitIn(root, ['ls-files']).includes(relative));
  assertSameSnapshot(snapshotWorktree(root), before);

  fs.rmSync(root, { recursive: true, force: true });
  passed += 1;
  console.log('ok 13 - new file can be removed from the index as a whole');
}

async function testNewFileStageSelectedHunk() {
  const root = await createRepository();
  const relative = 'scripts/naïve feature.sh';
  const baseline =
    'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\ntwelve';

  writeIn(root, relative, baseline);
  gitIn(root, ['add', '-A']);
  writeIn(
    root,
    relative,
    'one\ntwo-FEATURE\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven-FEATURE\ntwelve'
  );

  const before = snapshotWorktree(root);
  const { status } = await statusOf(root);
  const plan = await planFor(status);
  const action = actionsByPath(plan).get(relative);

  assert.strictEqual(action.kind, 'new-file');
  assert.strictEqual(plan.fileConflicts.length, 0);
  assert.strictEqual(plan.hunkConflicts[0].blockCount, 2, 'there should be two changes');

  // Select only the second change (at EOF, without a trailing newline).
  const summary = await invert.executeActions(plan.actions, {
    files: {},
    hunks: { [action.key]: ['skip', 'keep'] },
    newFiles: {},
  });
  assert.strictEqual(summary.errors.length, 0, JSON.stringify(summary.errors));
  assert.strictEqual(summary.merged, 1);

  const expected =
    'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven-FEATURE\ntwelve';
  assert.strictEqual(gitIn(root, ['show', `:${relative}`]), expected);
  assertSameSnapshot(snapshotWorktree(root), before);

  const after = await statusOf(root);
  assert.strictEqual(after.map.get(relative).staged, true);
  assert.strictEqual(after.map.get(relative).unstaged, true);

  fs.rmSync(root, { recursive: true, force: true });
  passed += 1;
  console.log('ok 14 - selected changes in a new file are applied to the index only');
}

async function testNewBinaryFileFallback() {
  const root = await createRepository();
  const relative = 'scripts/standalone.bin';

  writeIn(root, relative, Buffer.from([0, 1, 2, 3, 0]));
  gitIn(root, ['add', '-A']);
  writeIn(root, relative, Buffer.from([0, 1, 9, 9, 0]));

  const { status } = await statusOf(root);
  const plan = await planFor(status);
  const action = actionsByPath(plan).get(relative);

  assert.strictEqual(action.kind, 'conflict');
  assert.strictEqual(plan.hunkConflicts.length, 0);
  assert.strictEqual(plan.fileConflicts.length, 1);
  assert.match(plan.fileConflicts[0].reason, /binary|LFS/i);

  const summary = await invert.executeActions(plan.actions, {
    files: { [action.key]: 'unstage' },
    hunks: {},
    newFiles: {},
  });
  assert.strictEqual(summary.errors.length, 0, JSON.stringify(summary.errors));

  const after = await statusOf(root);
  assert.strictEqual(after.map.get(relative).staged, false);
  assert.strictEqual(after.map.get(relative).untracked, true);

  fs.rmSync(root, { recursive: true, force: true });
  passed += 1;
  console.log('ok 15 - binary new file falls back to a whole-file decision');
}

async function main() {
  await testDistinctRegionsMergeCleanly();
  await testOverlappingBlocks();
  await testKeepBlock();
  await testSkipBlock();
  await testMixedBlocksAndCleanPart();
  await testUnbornRepository();
  await testRenameRoundTrip();
  await testBinaryFallsBackToWholeFile();
  await testStagedDeletionRecreated();
  await testCrlfNormalization();
  await testSpecialPathMerge();
  await testNoTrailingNewline();
  await testNewFileWholeUnstage();
  await testNewFileStageSelectedHunk();
  await testNewBinaryFileFallback();

  console.log(`\n${passed} test(s) passed.`);
}

main().catch((error) => {
  console.error('\nFAILED');
  console.error(error);
  process.exit(1);
});
