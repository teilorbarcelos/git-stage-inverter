'use strict';

const vscode = require('vscode');
const crypto = require('crypto');

/**
 * Builds the panel HTML with a CSP and a nonce for local scripts.
 * @param {vscode.Webview} webview
 * @param {vscode.Uri} extensionUri
 */
function getPanelHtml(webview, extensionUri) {
  const nonce = crypto.randomBytes(18).toString('base64');
  const mediaUri = (...parts) =>
    webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', ...parts));

  const styleUri = mediaUri('style.css');
  const scriptUri = mediaUri('main.js');
  const iconUri = mediaUri('icon.svg');

  const contentSecurityPolicy = [
    "default-src 'none'",
    `img-src ${webview.cspSource} data:`,
    `style-src ${webview.cspSource}`,
    `font-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}'`,
  ].join('; ');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Git Stage Inverter</title>
  <link rel="stylesheet" href="${styleUri}" />
</head>
<body>
  <div class="app">
    <header class="app-header">
      <div class="title-block">
        <div class="brand">
          <img class="logo" src="${iconUri}" alt="" />
          <div class="brand-text">
            <h1>Git Stage Inverter</h1>
            <p class="subtitle">
              Swap staged and unstaged changes — without touching file content.
            </p>
          </div>
        </div>
        <div class="stats" id="stats"></div>
      </div>

      <div class="toolbar">
        <button id="btn-refresh" class="btn ghost" type="button" title="Reload Git status">
          Refresh
        </button>
        <button id="btn-select-all" class="btn ghost" type="button">Select all</button>
        <button id="btn-select-none" class="btn ghost" type="button">Clear selection</button>
        <button id="btn-invert" class="btn primary" type="button" disabled>
          Invert selected
        </button>
      </div>

      <div class="progress" aria-hidden="true"><div class="progress-bar"></div></div>
    </header>

    <main class="content">
      <div id="repos" class="repos"></div>

      <div id="empty" class="empty" hidden>
        <img class="empty-logo" src="${iconUri}" alt="" />
        <p id="empty-title" class="empty-title">No changes found</p>
        <p id="empty-detail" class="empty-detail">
          Make a change in the project (or open a folder that is a Git repository) and click
          <strong>Refresh</strong>.
        </p>
      </div>

      <div id="loading" class="empty">
        <div class="spinner" aria-hidden="true"></div>
        <p class="empty-title">Reading Git status…</p>
      </div>
    </main>

    <footer class="app-footer">
      <span>
        File content is never modified: only the Git index (stage) changes. Nothing is lost on
        disk.
      </span>
      <span>
        Click the file name for the full diff. Click the badges for the staged or unstaged part
        only.
      </span>
    </footer>
  </div>

  <div id="modal" class="modal" hidden>
    <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="modal-title">
      <div class="modal-head">
        <h2 id="modal-title">Whole-file decision</h2>
        <span id="modal-progress" class="pill"></span>
      </div>

      <p class="modal-text">
        Could not safely split <code id="modal-file"></code> into hunks. It has both
        <strong>staged</strong> and <strong>unstaged</strong> changes.
      </p>
      <p id="modal-reason" class="modal-reason"></p>
      <p class="modal-hint">When inverting, what should happen to this file?</p>

      <div class="options">
        <label class="option">
          <input type="radio" name="conflict-choice" value="stage" checked />
          <span class="option-body">
            <strong>Keep staged and stage the unstaged change</strong>
            <small>The whole file becomes part of the commit.</small>
          </span>
        </label>

        <label class="option">
          <input type="radio" name="conflict-choice" value="unstage" />
          <span class="option-body">
            <strong>Unstage everything</strong>
            <small>The file stays out of the commit. The content remains on disk.</small>
          </span>
        </label>

        <label class="option">
          <input type="radio" name="conflict-choice" value="skip" />
          <span class="option-body">
            <strong>Skip this file</strong>
            <small>Nothing changes for this file.</small>
          </span>
        </label>
      </div>

      <label class="apply-all">
        <input type="checkbox" id="apply-all" />
        Use this choice for the remaining conflicts
      </label>

      <div class="modal-actions">
        <button id="modal-cancel" class="btn ghost" type="button">Cancel inversion</button>
        <button id="modal-ok" class="btn primary" type="button">Confirm</button>
      </div>
    </div>
  </div>

  <div id="resolver" class="resolver" hidden>
    <div class="resolver-card" role="dialog" aria-modal="true" aria-labelledby="resolver-title">
      <header class="resolver-head">
        <div class="resolver-title-block">
          <h2 id="resolver-title">Resolve conflicts by hunk</h2>
          <p id="resolver-subtitle" class="resolver-subtitle"></p>
          <p class="resolver-help">
            Hunks without overlap are inverted automatically. For new files, choose which
            changes to include or unstage the whole file.
          </p>
        </div>
        <div class="resolver-bulk">
          <button id="bulk-unstage" class="btn ghost" type="button">Unstage hunks</button>
          <button id="bulk-keep" class="btn ghost" type="button">Keep all</button>
          <button id="bulk-skip" class="btn ghost" type="button">Skip all</button>
          <button id="bulk-new-unstage" class="btn ghost" type="button" hidden>
            Unstage new files
          </button>
        </div>
      </header>

      <div id="resolver-body" class="resolver-body"></div>

      <footer class="resolver-foot">
        <span id="resolver-progress" class="pill">0 of 0</span>
        <div class="resolver-actions">
          <button id="resolver-cancel" class="btn ghost" type="button">Cancel inversion</button>
          <button id="resolver-apply" class="btn primary" type="button" disabled>
            Apply inversion
          </button>
        </div>
      </footer>
    </div>
  </div>

  <div id="toast" class="toast" hidden>
    <span id="toast-text"></span>
    <button id="toast-close" class="toast-close" type="button" aria-label="Close notification">×</button>
  </div>

  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

module.exports = { getPanelHtml };
