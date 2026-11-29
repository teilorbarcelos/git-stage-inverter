'use strict';

const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const git = require('./git');
const invert = require('./invert');
const { getPanelHtml } = require('./panel');

const VIEW_TYPE = 'gitStageInverter.panel';
const VIEW_ID = 'gitStageInverter.view';
const TEMP_PREFIX = 'git-stage-inverter-';

/** @type {vscode.WebviewPanel | undefined} */
let panel;
/** @type {vscode.WebviewView | undefined} */
let view;
/** @type {vscode.StatusBarItem | undefined} */
let statusBarItem;
/** @type {vscode.OutputChannel | undefined} */
let output;
/** @type {Array<{dispose(): void}>} */
let gitListeners = [];
/** @type {string[]} */
let diffTempDirs = [];
/** @type {NodeJS.Timeout | undefined} */
let refreshTimer;
let applying = false;
/** @type {{
 *   token: string,
 *   selections: Array<{root: string, paths: string[]}>,
 *   actionKeys: string[],
 *   fileConflictKeys: string[],
 *   hunkConflicts: Array<{key: string, fingerprint: string, blockCount: number}>
 * } | undefined} */
let pendingPlan;

/**
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
  output = vscode.window.createOutputChannel('Git Stage Inverter');
  context.subscriptions.push(output);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, createViewProvider(context), {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('gitStageInverter.open', () => openPanel(context)),
    vscode.commands.registerCommand('gitStageInverter.refresh', () => {
      if (hasUi()) {
        void postState();
      } else {
        void vscode.window.showInformationMessage(
          'Open the Git Stage Inverter panel or sidebar view first.'
        );
      }
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('gitStageInverter.showStatusBar')) {
        updateStatusBar(context);
      }
    })
  );

  updateStatusBar(context);
  void setupGitWatcher(context);
}

function deactivate() {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
  }
  gitListeners.forEach((listener) => listener.dispose());
  gitListeners = [];
  for (const directory of diffTempDirs) {
    fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
  diffTempDirs = [];
  pendingPlan = undefined;
}

function hasUi() {
  return Boolean(panel || view);
}

/**
 * Sends a message to every open UI.
 * @param {any} message
 */
function broadcast(message) {
  panel?.webview.postMessage(message);
  view?.webview.postMessage(message);
}

/**
 * Sends a message to the UI that initiated the action.
 * @param {vscode.Webview | undefined} sender
 * @param {any} message
 */
function reply(sender, message) {
  const target = sender || panel?.webview || view?.webview;
  target?.postMessage(message);
}

/**
 * @param {vscode.ExtensionContext} context
 */
function createViewProvider(context) {
  return {
    /** @param {vscode.WebviewView} webviewView */
    resolveWebviewView(webviewView) {
      view = webviewView;

      webviewView.webview.options = {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
      };
      webviewView.webview.html = getPanelHtml(webviewView.webview, context.extensionUri);

      webviewView.webview.onDidReceiveMessage((message) => {
        handleMessage(message, context, webviewView.webview).catch((error) => {
          reportError('Failed to process the action', error);
          broadcast({ type: 'toast', kind: 'error', text: messageOf(error) });
        });
      });

      webviewView.onDidDispose(() => {
        if (view === webviewView) {
          view = undefined;
        }
      });

      void postState();
    },
  };
}

/**
 * @param {vscode.ExtensionContext} context
 */
function updateStatusBar(context) {
  if (!statusBarItem) {
    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    statusBarItem.text = '$(arrow-swap) Stage Inverter';
    statusBarItem.tooltip = 'Invert staged ↔ unstaged changes (Git)';
    statusBarItem.command = 'gitStageInverter.open';
    context.subscriptions.push(statusBarItem);
  }

  const enabled = vscode.workspace
    .getConfiguration('gitStageInverter')
    .get('showStatusBar', true);

  if (enabled) {
    statusBarItem.show();
  } else {
    statusBarItem.hide();
  }
}

/**
 * @param {vscode.ExtensionContext} context
 */
function openPanel(context) {
  if (panel) {
    panel.reveal(vscode.ViewColumn.Active);
    void postState();
    return;
  }

  panel = vscode.window.createWebviewPanel(
    VIEW_TYPE,
    'Git Stage Inverter',
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
    }
  );

  panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'icon.svg');
  panel.webview.html = getPanelHtml(panel.webview, context.extensionUri);

  panel.webview.onDidReceiveMessage((message) => {
    handleMessage(message, context, panel?.webview).catch((error) => {
      reportError('Failed to process the action', error);
      broadcast({ type: 'toast', kind: 'error', text: messageOf(error) });
    });
  });

  panel.onDidDispose(() => {
    panel = undefined;
    pendingPlan = undefined;
  });

  void postState();
}

/**
 * Watches repository state through the built-in Git extension API.
 * @param {vscode.ExtensionContext} context
 */
async function setupGitWatcher(context) {
  const extension = vscode.extensions.getExtension('vscode.git');
  if (!extension) {
    return;
  }

  try {
    await extension.activate();
  } catch (error) {
    log('Git API unavailable:', messageOf(error));
    return;
  }

  const api = extension.exports.getAPI(1);
  if (!api) {
    return;
  }

  /** @param {any} repository */
  const attach = (repository) => {
    try {
      gitListeners.push(repository.state.onDidChange(scheduleAutoRefresh));
    } catch {
      // Repository already closed.
    }
  };

  api.repositories.forEach(attach);
  gitListeners.push(api.onDidOpenRepository(attach));

  context.subscriptions.push({
    dispose: () => {
      gitListeners.forEach((listener) => listener.dispose());
      gitListeners = [];
    },
  });
}

function scheduleAutoRefresh() {
  if (!hasUi()) {
    return;
  }
  // While the user is deciding conflicts, do not swap the state underneath them.
  if (pendingPlan || applying) {
    return;
  }
  if (refreshTimer) {
    clearTimeout(refreshTimer);
  }
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    void postState();
  }, 250);
}

/**
 * @param {any} message
 * @param {vscode.ExtensionContext} context
 * @param {vscode.Webview} [sender]
 */
async function handleMessage(message, context, sender) {
  switch (message && message.type) {
    case 'ready':
      // If the webview reloaded, any pending plan lost its context.
      pendingPlan = undefined;
      await postState();
      break;
    case 'refresh':
      await postState();
      break;
    case 'requestInvert':
      await handleRequestInvert(message, sender);
      break;
    case 'reviewFile':
      await handleReviewFile(message, sender);
      break;
    case 'confirmInvert':
      await handleConfirmInvert(message);
      break;
    case 'cancelInvert':
      if (pendingPlan && (!message.token || message.token === pendingPlan.token)) {
        pendingPlan = undefined;
      }
      await postState();
      break;
    case 'stage':
      await handleSingleAction(message, 'stage');
      break;
    case 'unstage':
      await handleSingleAction(message, 'unstage');
      break;
    case 'openDiff':
      await handleOpenDiff(message);
      break;
    case 'openFile':
      await handleOpenFile(message);
      break;
    case 'openSettings':
      await vscode.commands.executeCommand(
        'workbench.action.openSettings',
        'gitStageInverter'
      );
      break;
    default:
      break;
  }
}

/**
 * Directories that may contain a Git repository.
 * @returns {string[]}
 */
function getWorkspaceDirectories() {
  const folders = vscode.workspace.workspaceFolders || [];
  if (folders.length) {
    return folders.map((folder) => folder.uri.fsPath);
  }

  const active = vscode.window.activeTextEditor;
  if (active && active.document.uri.scheme === 'file') {
    return [path.dirname(active.document.uri.fsPath)];
  }

  return [];
}

/**
 * @returns {Promise<Array<any>>}
 */
async function collectRepositories() {
  const directories = getWorkspaceDirectories();
  if (!directories.length) {
    return [];
  }

  const roots = await git.findRepositories(directories);
  const repositories = [];

  for (const root of roots) {
    try {
      repositories.push(await git.getRepoStatus(root));
    } catch (error) {
      repositories.push({
        root,
        name: path.basename(root) || root,
        branch: '',
        hasHead: false,
        files: [],
        error: messageOf(error),
      });
      log(`Failed to read status of ${root}: ${messageOf(error)}`);
    }
  }

  return repositories;
}

async function postState() {
  if (!hasUi()) {
    return;
  }

  try {
    const repositories = await collectRepositories();
    if (!hasUi()) {
      return;
    }
    broadcast({ type: 'state', repos: repositories });
  } catch (error) {
    reportError('Could not read Git status', error);
    broadcast({
      type: 'toast',
      kind: 'error',
      text: messageOf(error),
    });
  }
}

/**
 * @param {any} message
 * @param {vscode.Webview} [sender]
 * @param {{reviewOnly?: boolean}} [options]
 */
async function handleRequestInvert(message, sender, options = {}) {
  if (!hasUi()) {
    return;
  }

  // A new request invalidates any pending plan.
  pendingPlan = undefined;

  const repositories = await collectRepositories();
  const selections = normalizeSelections(message && message.selections);
  const plan = await invert.planInversion(repositories, selections);

  if (!plan.actions.length) {
    reply(sender, {
      type: 'toast',
      kind: 'warning',
      text: 'None of the selected files have changes to invert.',
    });
    await postState();
    return;
  }

  if (!plan.fileConflicts.length && !plan.hunkConflicts.length && options.reviewOnly) {
    reply(sender, {
      type: 'toast',
      kind: 'info',
      text: 'No conflicting hunks in this file. Use "Invert selected" to apply the inversion.',
    });
    await postState();
    return;
  }

  const token = crypto.randomUUID();
  pendingPlan = {
    token,
    selections,
    actionKeys: plan.actions.map((action) => action.key).sort(),
    fileConflictKeys: plan.fileConflicts.map((conflict) => conflict.key).sort(),
    hunkConflicts: plan.hunkConflicts.map((conflict) => ({
      key: conflict.key,
      fingerprint: conflict.fingerprint,
      blockCount: conflict.blockCount,
    })),
  };

  if (plan.fileConflicts.length || plan.hunkConflicts.length) {
    reply(sender, {
      type: 'invertPlan',
      token,
      conflicts: plan.fileConflicts,
      hunkConflicts: plan.hunkConflicts,
    });
    return;
  }

  await executePlan(token, { files: {}, hunks: {} });
}

/**
 * Opens the review flow for a single file. It uses the same plan/confirm
 * pipeline as a full inversion, but with a selection containing only that
 * file.
 * @param {any} message
 * @param {vscode.Webview} [sender]
 */
async function handleReviewFile(message, sender) {
  if (!message || typeof message.root !== 'string' || typeof message.path !== 'string') {
    return;
  }

  await handleRequestInvert(
    {
      selections: [{ root: message.root, paths: [message.path] }],
    },
    sender,
    { reviewOnly: true }
  );
}

/**
 * @param {any} message
 */
async function handleConfirmInvert(message) {
  if (!hasUi()) {
    return;
  }

  if (!pendingPlan || !message || message.token !== pendingPlan.token) {
    broadcast({
      type: 'toast',
      kind: 'warning',
      text: 'This inversion expired because the state changed. Review the list and try again.',
    });
    await postState();
    return;
  }

  await executePlan(message.token, {
    files: (message && message.decisions) || {},
    hunks: (message && message.hunkDecisions) || {},
    newFiles: (message && message.newFileWholeUnstage) || {},
  });
}

/**
 * @param {string} token
 * @param {{files: Record<string, string>, hunks: Record<string, string[]>, newFiles: Record<string, boolean>}} decisions
 */
async function executePlan(token, decisions) {
  if (!hasUi()) {
    pendingPlan = undefined;
    return;
  }

  const stored = pendingPlan;
  pendingPlan = undefined;

  if (!stored || stored.token !== token) {
    await postState();
    return;
  }

  const repositories = await collectRepositories();
  const freshPlan = await invert.planInversion(repositories, stored.selections);

  const actionsMatch = invert.sameKeys(
    freshPlan.actions.map((action) => action.key).sort(),
    stored.actionKeys
  );
  const fileConflictsMatch = invert.sameKeys(
    freshPlan.fileConflicts.map((conflict) => conflict.key).sort(),
    stored.fileConflictKeys
  );

  const freshHunkKeys = freshPlan.hunkConflicts.map((conflict) => conflict.key).sort();
  const storedHunkKeys = stored.hunkConflicts.map((conflict) => conflict.key).sort();
  const hunkKeysMatch = invert.sameKeys(freshHunkKeys, storedHunkKeys);

  let hunkFingerprintsMatch = hunkKeysMatch;
  if (hunkFingerprintsMatch) {
    const freshByKey = new Map(
      freshPlan.hunkConflicts.map((conflict) => [conflict.key, conflict])
    );
    for (const expected of stored.hunkConflicts) {
      const actual = freshByKey.get(expected.key);
      if (
        !actual ||
        actual.fingerprint !== expected.fingerprint ||
        actual.blockCount !== expected.blockCount
      ) {
        hunkFingerprintsMatch = false;
        break;
      }
    }
  }

  if (!actionsMatch || !fileConflictsMatch || !hunkFingerprintsMatch) {
    broadcast({
      type: 'toast',
      kind: 'warning',
      text: 'The Git state changed during the operation. Nothing was changed; review and try again.',
    });
    await postState();
    return;
  }

  broadcast({ type: 'busy', busy: true });

  applying = true;
  let summary;
  try {
    summary = await invert.executeActions(freshPlan.actions, decisions);
  } finally {
    applying = false;
  }

  log(
    `inversion: staged=${summary.staged}, unstaged=${summary.unstaged}, ` +
      `byHunk=${summary.merged}, skipped=${summary.skipped}, errors=${summary.errors.length}`
  );
  summary.errors.forEach((error) => log(`error in ${error.path}: ${error.message}`));

  await postState();

  if (!hasUi()) {
    return;
  }

  if (summary.errors.length) {
    broadcast({
      type: 'toast',
      kind: 'error',
      text: `${summary.errors.length} file(s) failed. Open the "Git Stage Inverter" output channel for details.`,
    });
    if (output) {
      output.show(true);
    }
  } else {
    broadcast({
      type: 'toast',
      kind: 'info',
      text: summaryText(summary),
    });
  }
}

/**
 * @param {{staged: number, unstaged: number, merged: number, skipped: number}} summary
 */
function summaryText(summary) {
  const parts = [];
  if (summary.staged) {
    parts.push(`${summary.staged} staged`);
  }
  if (summary.unstaged) {
    parts.push(`${summary.unstaged} unstaged`);
  }
  if (summary.merged) {
    parts.push(`${summary.merged} resolved by hunk`);
  }
  if (summary.skipped) {
    parts.push(`${summary.skipped} skipped`);
  }
  if (!parts.length) {
    return 'Nothing was changed.';
  }
  return `Inversion complete: ${parts.join(', ')}.`;
}


/**
 * @param {any} message
 * @param {'stage'|'unstage'} kind
 */
async function handleSingleAction(message, kind) {
  if (!message || typeof message.root !== 'string' || typeof message.path !== 'string') {
    return;
  }

  const repositories = await collectRepositories();
  const repo = repositories.find((candidate) => git.samePath(candidate.root, message.root));
  const file = repo && repo.files.find((candidate) => candidate.path === message.path);

  if (!repo || !file) {
    await postState();
    return;
  }

  if (file.unmerged) {
    broadcast({
      type: 'toast',
      kind: 'warning',
      text: 'This file has merge conflicts. Resolve the conflict before inverting.',
    });
    return;
  }

  try {
    if (kind === 'stage') {
      await git.stageFile(repo.root, file.path, file.origPath);
    } else {
      await git.unstageFile(repo.root, file.path, repo.hasHead, file.origPath);
    }
  } catch (error) {
    reportError(
      `Could not ${kind === 'stage' ? 'stage' : 'unstage'} ${file.path}`,
      error
    );
    broadcast({
      type: 'toast',
      kind: 'error',
      text: messageOf(error),
    });
  }

  await postState();
}

/**
 * @param {any} message
 */
async function handleOpenDiff(message) {
  if (!message || typeof message.root !== 'string' || typeof message.path !== 'string') {
    return;
  }

  const kind = ['staged', 'unstaged', 'all'].includes(message.kind) ? message.kind : 'all';

  const repositories = await collectRepositories();
  const repo = repositories.find((candidate) => git.samePath(candidate.root, message.root));
  const file = repo && repo.files.find((candidate) => candidate.path === message.path);

  if (!repo || !file) {
    await postState();
    return;
  }

  if (file.unmerged) {
    broadcast({
      type: 'toast',
      kind: 'warning',
      text: 'File has merge conflicts: the diff is not available here.',
    });
    return;
  }

  try {
    const [before, after] = await buildDiffSides(repo, file, kind);
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX));
    diffTempDirs.push(directory);

    const extension = path.extname(file.path) || '.txt';
    const beforePath = path.join(directory, `before${extension}`);
    const afterPath = path.join(directory, `after${extension}`);

    await fs.promises.writeFile(beforePath, before || Buffer.alloc(0));
    await fs.promises.writeFile(afterPath, after || Buffer.alloc(0));

    const labels = { staged: 'staged', unstaged: 'unstaged', all: 'full' };
    await vscode.commands.executeCommand(
      'vscode.diff',
      vscode.Uri.file(beforePath),
      vscode.Uri.file(afterPath),
      `${file.path} — ${labels[kind]}`,
      { preview: true }
    );
  } catch (error) {
    reportError(`Could not open the diff for ${file.path}`, error);
  }
}

/**
 * @param {any} message
 */
async function handleOpenFile(message) {
  if (!message || typeof message.root !== 'string' || typeof message.path !== 'string') {
    return;
  }

  const target = path.join(message.root, message.path);

  try {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
    await vscode.window.showTextDocument(document, { preview: true });
  } catch (error) {
    reportError(`Could not open ${message.path}`, error);
  }
}

/**
 * @param {any} repo
 * @param {import('./git').GitFile} file
 * @param {'staged'|'unstaged'|'all'} kind
 * @returns {Promise<[Buffer|null, Buffer|null]>}
 */
async function buildDiffSides(repo, file, kind) {
  const readHead = async () => {
    const candidates = [file.origPath, file.path].filter(Boolean);
    for (const candidate of candidates) {
      const blob = await git.getBlobAtRevision(repo.root, 'HEAD', candidate);
      if (blob) {
        return blob;
      }
    }
    return null;
  };

  const readIndex = () => git.getBlobAtRevision(repo.root, ':0', file.path);

  const readWorktree = async () => {
    try {
      return await fs.promises.readFile(path.join(repo.root, file.path));
    } catch {
      return null;
    }
  };

  if (kind === 'staged') {
    return [await readHead(), await readIndex()];
  }
  if (kind === 'unstaged') {
    return [await readIndex(), await readWorktree()];
  }
  return [await readHead(), await readWorktree()];
}

/**
 * @param {any} selections
 * @returns {Array<{root: string, paths: string[]}>}
 */
function normalizeSelections(selections) {
  if (!Array.isArray(selections)) {
    return [];
  }
  return selections
    .filter(
      (selection) =>
        selection && typeof selection.root === 'string' && Array.isArray(selection.paths)
    )
    .map((selection) => ({
      root: selection.root,
      paths: selection.paths.filter((value) => typeof value === 'string'),
    }));
}

/**
 * @param {string} text
 * @param {any} error
 */
function reportError(text, error) {
  const detail = messageOf(error);
  log(`${text}: ${detail}`);
  const firstLine = detail.split(/\r?\n/)[0];
  void vscode.window.showErrorMessage(
    `Git Stage Inverter: ${text}${firstLine ? ` — ${firstLine}` : ''}`
  );
}

/**
 * @param {any} error
 */
function messageOf(error) {
  if (!error) {
    return 'unknown error';
  }
  const value = error.stderr || error.message || error;
  return String(value).trim() || 'unknown error';
}

/**
 * @param {...any} args
 */
function log(...args) {
  if (!output) {
    return;
  }
  output.appendLine(`[${new Date().toISOString()}] ${args.join(' ')}`);
}

module.exports = { activate, deactivate };
