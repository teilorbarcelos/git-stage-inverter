'use strict';

/**
 * Smoke test for the whole extension using a minimal mock of the VS Code API.
 * Covers activation, panel, per-hunk plan, whole-file fallback, execution,
 * cancellation, single-file actions, diff, and file opening.
 */

const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gsi-ext-smoke-'));
const messages = [];
const commands = new Map();
const executedCommands = [];
const openedDocuments = [];
const shownDocuments = [];
const registeredViewProviders = [];
let receiveMessage;
let currentPanel;

function uriOf(filePath) {
  return {
    scheme: 'file',
    fsPath: filePath,
    path: filePath,
    toString: () => `file:///${filePath.replace(/\\/g, '/')}`,
  };
}

const disposable = () => ({ dispose() {} });

const vscodeMock = {
  ViewColumn: { Active: 1 },
  StatusBarAlignment: { Left: 1 },
  Uri: {
    file: uriOf,
    joinPath: (base, ...parts) => uriOf(path.join(base.fsPath, ...parts)),
  },
  workspace: {
    workspaceFolders: [{ uri: uriOf(repoRoot) }],
    getConfiguration: () => ({ get: (_key, fallback) => fallback }),
    onDidChangeConfiguration: () => disposable(),
    openTextDocument: async (uri) => {
      openedDocuments.push(uri.fsPath);
      return { uri };
    },
  },
  window: {
    activeTextEditor: undefined,
    createOutputChannel: () => ({
      appendLine: () => {},
      show: () => {},
      dispose: () => {},
    }),
    createStatusBarItem: () => ({
      text: '',
      tooltip: '',
      command: '',
      show: () => {},
      hide: () => {},
      dispose: () => {},
    }),
    showErrorMessage: (message) => {
      throw new Error(`unexpected showErrorMessage: ${message}`);
    },
    showInformationMessage: async () => undefined,
    registerWebviewViewProvider: (id, provider, options) => {
      registeredViewProviders.push({ id, provider, options });
      return disposable();
    },
    showTextDocument: async (document) => {
      shownDocuments.push(document.uri.fsPath);
      return document;
    },
    createWebviewPanel: () => {
      currentPanel = {
        iconPath: undefined,
        webview: {
          html: '',
          cspSource: 'vscode-webview://test',
          asWebviewUri: (uri) => ({ toString: () => `vscode-webview://${uri.fsPath}` }),
          postMessage: (message) => {
            messages.push(message);
          },
          onDidReceiveMessage: (handler) => {
            receiveMessage = handler;
            return disposable();
          },
        },
        onDidDispose: () => disposable(),
        reveal: () => {},
      };
      return currentPanel;
    },
  },
  commands: {
    registerCommand: (id, handler) => {
      commands.set(id, handler);
      return disposable();
    },
    executeCommand: async (id, ...args) => {
      executedCommands.push({ id, args });
      return undefined;
    },
  },
  extensions: {
    getExtension: () => undefined,
  },
};

const originalLoad = Module._load;
Module._load = function patchedLoad(request, ...rest) {
  if (request === 'vscode') {
    return vscodeMock;
  }
  return originalLoad.call(this, request, ...rest);
};

const extension = require('../src/extension');

function gitIn(args) {
  return execFileSync('git', ['-C', repoRoot, ...args], {
    encoding: 'utf8',
    windowsHide: true,
  });
}

function gitInBuffer(args) {
  return execFileSync('git', ['-C', repoRoot, ...args], { windowsHide: true });
}

function writeIn(relativePath, content) {
  const target = path.join(repoRoot, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function snapshotWorktree() {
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
  walk(repoRoot, '');
  return result;
}

async function waitForMessage(predicate, label) {
  const started = Date.now();
  while (Date.now() - started < 10000) {
    const index = messages.findIndex(predicate);
    if (index !== -1) {
      return messages.splice(index, 1)[0];
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for message: ${label}`);
}

async function waitForCommand(commandId) {
  const started = Date.now();
  while (Date.now() - started < 8000) {
    const command = executedCommands.find((candidate) => candidate.id === commandId);
    if (command) {
      return command;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for command: ${commandId}`);
}

async function waitForLength(list, length, label) {
  const started = Date.now();
  while (Date.now() - started < 8000) {
    if (list.length >= length) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const keyOf = (filePath) => `${repoRoot}\u0000${filePath}`;

async function main() {
  gitIn(['init', '-q', '-b', 'main']);
  gitIn(['config', 'user.email', 'test@example.com']);
  gitIn(['config', 'user.name', 'Test']);
  gitIn(['config', 'core.autocrlf', 'false']);

  writeIn('a.txt', 'a\n');
  writeIn('staged.txt', 's\n');
  writeIn('shared.txt', 'base\n');
  writeIn('clean.txt', 'one\ntwo\nthree\nfour\nfive\n');
  writeIn('binary.bin', Buffer.from([0, 1, 2, 3, 0]));
  gitIn(['add', '-A']);
  gitIn(['commit', '-q', '-m', 'initial']);

  // Staged (standalone).
  writeIn('staged.txt', 's2\n');
  writeIn('shared.txt', 'staged\n');
  writeIn('clean.txt', 'one\ntwo-STAGED\nthree\nfour\nfive\n');
  writeIn('binary.bin', Buffer.from([0, 1, 9, 3, 0]));
  gitIn(['add', 'staged.txt', 'shared.txt', 'clean.txt', 'binary.bin']);

  // Unstaged (feature).
  writeIn('shared.txt', 'staged+unstaged\n');
  writeIn('clean.txt', 'one\ntwo-STAGED\nthree\nfour-FEATURE\nfive\n');
  writeIn('binary.bin', Buffer.from([0, 1, 9, 9, 0]));
  writeIn('a.txt', 'a2\n');
  writeIn('new.txt', 'n\n');

  const before = snapshotWorktree();

  const context = { subscriptions: [], extensionUri: uriOf(path.join(__dirname, '..')) };
  extension.activate(context);

  assert.ok(commands.has('gitStageInverter.open'), 'open command registered');
  await commands.get('gitStageInverter.open')();

  const initialState = await waitForMessage((message) => message.type === 'state', 'initial state');
  assert.strictEqual(currentPanel.webview.html.includes('Content-Security-Policy'), true);
  assert.strictEqual(initialState.repos.length, 1);
  assert.strictEqual(initialState.repos[0].files.length, 6);

  const paths = initialState.repos[0].files.map((file) => file.path);
  await receiveMessage({
    type: 'requestInvert',
    selections: [{ root: repoRoot, paths }],
  });

  const planMessage = await waitForMessage(
    (message) => message.type === 'invertPlan',
    'plan with per-hunk conflict'
  );

  assert.strictEqual(planMessage.hunkConflicts.length, 1, 'shared.txt should be resolved by hunk');
  assert.strictEqual(planMessage.hunkConflicts[0].path, 'shared.txt');
  assert.strictEqual(planMessage.hunkConflicts[0].blockCount, 1);
  assert.ok(Array.isArray(planMessage.hunkConflicts[0].segments));
  assert.ok(
    planMessage.hunkConflicts[0].segments.some((segment) => segment.type === 'conflict')
  );

  assert.strictEqual(planMessage.conflicts.length, 1, 'binary.bin should use the whole-file path');
  assert.strictEqual(planMessage.conflicts[0].path, 'binary.bin');
  assert.match(planMessage.conflicts[0].reason, /binary|LFS/i);

  assert.ok(
    !planMessage.hunkConflicts.some((conflict) => conflict.path === 'clean.txt'),
    'clean.txt should be resolved automatically without a prompt'
  );

  await receiveMessage({
    type: 'confirmInvert',
    token: planMessage.token,
    decisions: { [keyOf('binary.bin')]: 'unstage' },
    hunkDecisions: { [keyOf('shared.txt')]: ['unstage'] },
  });

  await waitForMessage((message) => message.type === 'busy', 'busy');
  const stateAfterInvert = await waitForMessage(
    (message) => message.type === 'state',
    'state after inversion'
  );
  const summary = await waitForMessage((message) => message.type === 'toast', 'summary');

  assert.match(summary.text, /Inversion complete/);
  assert.match(summary.text, /2 resolved by hunk/);

  const byPath = new Map(stateAfterInvert.repos[0].files.map((file) => [file.path, file]));

  assert.strictEqual(byPath.get('a.txt').staged, true, 'a.txt should have been staged');
  assert.strictEqual(byPath.get('new.txt').staged, true, 'new.txt should have been staged');
  assert.strictEqual(byPath.get('staged.txt').staged, false, 'staged.txt should have been unstaged');
  assert.strictEqual(byPath.get('shared.txt').staged, false, 'shared.txt should have been unstaged');
  assert.strictEqual(byPath.get('binary.bin').staged, false, 'binary.bin should have been unstaged');

  assert.strictEqual(byPath.get('clean.txt').staged, true);
  assert.strictEqual(byPath.get('clean.txt').unstaged, true);

  assert.strictEqual(
    gitIn(['show', ':clean.txt']),
    'one\ntwo\nthree\nfour-FEATURE\nfive\n',
    'the clean hunk should have been inverted automatically'
  );
  assert.strictEqual(gitIn(['show', ':shared.txt']), 'base\n');
  assert.ok(gitInBuffer(['show', ':binary.bin']).equals(Buffer.from([0, 1, 2, 3, 0])));

  for (const [relative, content] of before) {
    assert.ok(
      fs.readFileSync(path.join(repoRoot, relative)).equals(content),
      `Content of ${relative} changed on disk`
    );
  }

  // Review-only on a file without conflicts must not change anything.
  const cleanBeforeReview = gitIn(['show', ':clean.txt']);
  await receiveMessage({ type: 'reviewFile', root: repoRoot, path: 'clean.txt' });
  const reviewToast = await waitForMessage(
    (message) => message.type === 'toast',
    'review-only toast'
  );
  assert.match(reviewToast.text, /No conflicting hunks/i);
  await waitForMessage((message) => message.type === 'state', 'state after review-only');
  assert.strictEqual(gitIn(['show', ':clean.txt']), cleanBeforeReview);
  assert.strictEqual(
    messages.some((message) => message.type === 'invertPlan'),
    false
  );

  // Single-file action: stage staged.txt, then unstage it.
  await receiveMessage({ type: 'stage', root: repoRoot, path: 'staged.txt' });
  let state = await waitForMessage((message) => message.type === 'state', 'state after stage');
  let file = state.repos[0].files.find((candidate) => candidate.path === 'staged.txt');
  assert.strictEqual(file.staged, true);

  await receiveMessage({ type: 'unstage', root: repoRoot, path: 'staged.txt' });
  state = await waitForMessage((message) => message.type === 'state', 'state after unstage');
  file = state.repos[0].files.find((candidate) => candidate.path === 'staged.txt');
  assert.strictEqual(file.staged, false);

  // Full diff for a.txt (HEAD -> disk).
  await receiveMessage({ type: 'openDiff', root: repoRoot, path: 'a.txt', kind: 'all' });
  const diff = await waitForCommand('vscode.diff');
  assert.strictEqual(fs.readFileSync(diff.args[0].fsPath, 'utf8'), 'a\n');
  assert.strictEqual(fs.readFileSync(diff.args[1].fsPath, 'utf8'), 'a2\n');

  // Open the file in the editor.
  await receiveMessage({ type: 'openFile', root: repoRoot, path: 'shared.txt' });
  await waitForLength(shownDocuments, 1, 'file opening');
  assert.strictEqual(shownDocuments[0], path.join(repoRoot, 'shared.txt'));
  assert.strictEqual(openedDocuments[0], path.join(repoRoot, 'shared.txt'));

  // Cancellation: create a new conflict, request the plan, then cancel.
  writeIn('shared.txt', 'cancelled-staged\n');
  gitIn(['add', 'shared.txt']);
  writeIn('shared.txt', 'cancelled-both\n');

  await receiveMessage({
    type: 'reviewFile',
    root: repoRoot,
    path: 'shared.txt',
  });

  const cancelPlan = await waitForMessage(
    (message) => message.type === 'invertPlan',
    'plan to cancel'
  );
  assert.strictEqual(cancelPlan.hunkConflicts.length, 1);

  await receiveMessage({ type: 'cancelInvert', token: cancelPlan.token });
  await waitForMessage((message) => message.type === 'state', 'state after cancelling');

  assert.strictEqual(gitIn(['show', ':shared.txt']), 'cancelled-staged\n');
  assert.strictEqual(fs.readFileSync(path.join(repoRoot, 'shared.txt'), 'utf8'), 'cancelled-both\n');

  // Without conflicts, inversion runs directly, without opening a plan.
  assert.strictEqual(
    messages.some((message) => message.type === 'invertPlan'),
    false
  );

  await receiveMessage({
    type: 'requestInvert',
    selections: [{ root: repoRoot, paths: ['staged.txt'] }],
  });

  const noPromptState = await waitForMessage(
    (message) => message.type === 'state',
    'state without prompt'
  );
  const noPromptToast = await waitForMessage(
    (message) => message.type === 'toast',
    'summary without prompt'
  );

  assert.match(noPromptToast.text, /1 staged/);
  assert.strictEqual(
    noPromptState.repos[0].files.find((candidate) => candidate.path === 'staged.txt').staged,
    true
  );
  assert.strictEqual(
    messages.some((message) => message.type === 'invertPlan'),
    false
  );

  // Expired plan: the state changes before confirmation and nothing is applied.
  await receiveMessage({
    type: 'requestInvert',
    selections: [{ root: repoRoot, paths: ['shared.txt'] }],
  });

  const stalePlan = await waitForMessage(
    (message) => message.type === 'invertPlan',
    'plan that will expire'
  );
  assert.strictEqual(stalePlan.hunkConflicts.length, 1);

  gitIn(['add', 'shared.txt']);

  await receiveMessage({
    type: 'confirmInvert',
    token: stalePlan.token,
    decisions: {},
    hunkDecisions: { [keyOf('shared.txt')]: ['unstage'] },
  });

  const staleToast = await waitForMessage(
    (message) => message.type === 'toast',
    'expired plan warning'
  );
  assert.strictEqual(staleToast.kind, 'warning');
  assert.match(staleToast.text, /Git state changed/i);
  await waitForMessage((message) => message.type === 'state', 'state after expired plan');

  assert.strictEqual(gitIn(['show', ':shared.txt']), 'cancelled-both\n');

  // New file: review and remove the whole file from the index.
  writeIn('scripts/standalone.sh', 'echo one\necho two\n');
  gitIn(['add', 'scripts/standalone.sh']);
  writeIn('scripts/standalone.sh', 'echo one\necho two\necho feature\n');

  await receiveMessage({
    type: 'reviewFile',
    root: repoRoot,
    path: 'scripts/standalone.sh',
  });

  const newFilePlan = await waitForMessage(
    (message) => message.type === 'invertPlan',
    'new file plan'
  );
  assert.strictEqual(newFilePlan.hunkConflicts.length, 1);
  assert.strictEqual(newFilePlan.hunkConflicts[0].mode, 'new-file');
  assert.ok(newFilePlan.hunkConflicts[0].blockCount >= 1);

  await receiveMessage({
    type: 'confirmInvert',
    token: newFilePlan.token,
    decisions: {},
    hunkDecisions: {},
    newFileWholeUnstage: { [keyOf('scripts/standalone.sh')]: true },
  });

  await waitForMessage((message) => message.type === 'busy', 'busy new file');
  const newFileState = await waitForMessage(
    (message) => message.type === 'state',
    'state after new file inversion'
  );
  await waitForMessage((message) => message.type === 'toast', 'new file summary');

  const newFileEntry = newFileState.repos[0].files.find(
    (file) => file.path === 'scripts/standalone.sh'
  );
  assert.ok(newFileEntry);
  assert.strictEqual(newFileEntry.staged, false);
  assert.strictEqual(newFileEntry.untracked, true);
  assert.strictEqual(
    fs.readFileSync(path.join(repoRoot, 'scripts/standalone.sh'), 'utf8'),
    'echo one\necho two\necho feature\n'
  );

  // Activity Bar webview view provider.
  assert.strictEqual(registeredViewProviders.length, 1);
  assert.strictEqual(registeredViewProviders[0].id, 'gitStageInverter.view');

  const fakeView = {
    webview: {
      options: undefined,
      html: '',
      cspSource: 'vscode-webview://test',
      asWebviewUri: (uri) => ({ toString: () => `vscode-webview://${uri.fsPath}` }),
      postMessage: () => {},
      onDidReceiveMessage: () => disposable(),
    },
    onDidDispose: () => disposable(),
  };
  registeredViewProviders[0].provider.resolveWebviewView(fakeView);
  assert.match(fakeView.webview.html, /Git Stage Inverter/);
  assert.match(fakeView.webview.html, /Resolve conflicts by hunk/);

  extension.deactivate();
  Module._load = originalLoad;

  fs.rmSync(repoRoot, { recursive: true, force: true });
  console.log(
    'ok 13 - full extension: per-hunk, new files, fallback, actions, diff, open file, cancel, no prompt, and expired plan'
  );
}

main().catch((error) => {
  Module._load = originalLoad;
  console.error('\nFAILED');
  console.error(error);
  process.exitCode = 1;
});
