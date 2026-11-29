'use strict';

(function () {
  const vscode = acquireVsCodeApi();

  const STATUS_TITLES = {
    M: 'Modified',
    A: 'Added',
    D: 'Deleted',
    R: 'Renamed',
    C: 'Copied',
    U: 'Merge conflict',
    T: 'Type changed',
    '?': 'Untracked',
  };

  const CHOICES = [
    {
      value: 'keep',
      title: 'Keep and stage',
      description: 'The whole hunk enters the commit (staged + unstaged).',
    },
    {
      value: 'unstage',
      title: 'Unstage',
      description: 'The hunk stays out of the commit. The content remains on disk.',
    },
    {
      value: 'skip',
      title: 'Skip',
      description: 'Keep the hunk as it is: staged stays staged, unstaged stays out.',
    },
  ];

  const NEW_FILE_CHOICES = [
    {
      value: 'keep',
      title: 'Stage change',
      description: 'This change enters the commit.',
    },
    {
      value: 'skip',
      title: 'Leave unstaged',
      description: 'This change stays out of the commit; the content remains on disk.',
    },
  ];

  const els = {
    app: document.querySelector('.app'),
    repos: document.getElementById('repos'),
    empty: document.getElementById('empty'),
    emptyTitle: document.getElementById('empty-title'),
    emptyDetail: document.getElementById('empty-detail'),
    loading: document.getElementById('loading'),
    stats: document.getElementById('stats'),
    btnRefresh: document.getElementById('btn-refresh'),
    btnSelectAll: document.getElementById('btn-select-all'),
    btnSelectNone: document.getElementById('btn-select-none'),
    btnInvert: document.getElementById('btn-invert'),
    modal: document.getElementById('modal'),
    modalFile: document.getElementById('modal-file'),
    modalReason: document.getElementById('modal-reason'),
    modalProgress: document.getElementById('modal-progress'),
    modalOk: document.getElementById('modal-ok'),
    modalCancel: document.getElementById('modal-cancel'),
    applyAll: document.getElementById('apply-all'),
    resolver: document.getElementById('resolver'),
    resolverBody: document.getElementById('resolver-body'),
    resolverSubtitle: document.getElementById('resolver-subtitle'),
    resolverProgress: document.getElementById('resolver-progress'),
    resolverApply: document.getElementById('resolver-apply'),
    resolverCancel: document.getElementById('resolver-cancel'),
    bulkUnstage: document.getElementById('bulk-unstage'),
    bulkKeep: document.getElementById('bulk-keep'),
    bulkSkip: document.getElementById('bulk-skip'),
    bulkNewUnstage: document.getElementById('bulk-new-unstage'),
    toast: document.getElementById('toast'),
    toastText: document.getElementById('toast-text'),
    toastClose: document.getElementById('toast-close'),
  };

  const state = { repos: [] };
  const selected = new Map();
  let busy = false;
  let busyTimer = null;
  let loaded = false;
  let plan = null;
  let toastTimer = null;

  window.addEventListener('message', (event) => {
    const message = event.data || {};
    switch (message.type) {
      case 'state':
        applyState(message.repos || []);
        break;
      case 'busy':
        setBusy(!!message.busy);
        break;
      case 'invertPlan':
        onInvertPlan(message);
        break;
      case 'toast':
        showToast(message.kind || 'info', message.text || '');
        break;
      default:
        break;
    }
  });

  els.btnRefresh.addEventListener('click', () => {
    if (busy) {
      return;
    }
    vscode.postMessage({ type: 'refresh' });
  });

  els.btnSelectAll.addEventListener('click', () => setAllSelected(true));
  els.btnSelectNone.addEventListener('click', () => setAllSelected(false));
  els.btnInvert.addEventListener('click', startInvert);

  els.modalOk.addEventListener('click', confirmFileConflict);
  els.modalCancel.addEventListener('click', cancelPlan);
  els.modal.addEventListener('click', (event) => {
    if (event.target === els.modal) {
      cancelPlan();
    }
  });

  els.resolverApply.addEventListener('click', applyResolver);
  els.resolverCancel.addEventListener('click', cancelPlan);
  els.bulkUnstage.addEventListener('click', () => setAllHunkChoices('unstage'));
  els.bulkKeep.addEventListener('click', () => setAllHunkChoices('keep'));
  els.bulkSkip.addEventListener('click', () => setAllHunkChoices('skip'));
  els.bulkNewUnstage.addEventListener('click', unstageAllNewFiles);

  els.toastClose.addEventListener('click', () => {
    els.toast.hidden = true;
  });

  document.addEventListener('keydown', (event) => {
    const resolverOpen = !els.resolver.hidden;
    const modalOpen = !els.modal.hidden;

    if (event.key === 'Escape' && (resolverOpen || modalOpen)) {
      event.preventDefault();
      cancelPlan();
      return;
    }

    if (event.key === 'Enter' && modalOpen) {
      if (event.target instanceof HTMLElement && event.target.tagName === 'BUTTON') {
        return;
      }
      event.preventDefault();
      confirmFileConflict();
    }
  });

  function keyOf(root, filePath) {
    return `${root}\u0000${filePath}`;
  }

  function fileKey(repo, file) {
    return keyOf(repo.root, file.path);
  }

  function allFiles() {
    const result = [];
    for (const repo of state.repos) {
      for (const file of repo.files || []) {
        result.push({ repo, file });
      }
    }
    return result;
  }

  function el(tag, className, text) {
    const element = document.createElement(tag);
    if (className) {
      element.className = className;
    }
    if (text !== undefined) {
      element.textContent = text;
    }
    return element;
  }

  function applyState(repos) {
    state.repos = Array.isArray(repos) ? repos : [];
    loaded = true;

    const validKeys = new Set();
    for (const { repo, file } of allFiles()) {
      validKeys.add(fileKey(repo, file));
    }

    for (const key of [...selected.keys()]) {
      if (!validKeys.has(key)) {
        selected.delete(key);
      }
    }
    for (const key of validKeys) {
      if (!selected.has(key)) {
        selected.set(key, true);
      }
    }

    setBusy(false);
    render();
  }

  function render() {
    const files = allFiles();

    els.repos.textContent = '';
    for (const repo of state.repos) {
      els.repos.append(renderRepo(repo));
    }

    renderStats(files);
    renderEmpty(files);
    els.loading.hidden = loaded;
    updateToolbar();
  }

  function renderRepo(repo) {
    const section = el('section', 'repo');
    const head = el('div', 'repo-head');

    const name = el('span', 'repo-name', repo.name || repo.root);
    name.title = repo.root;
    head.append(name);

    if (repo.branch) {
      const branch = el('span', 'repo-branch', repo.branch);
      branch.title = `Current branch: ${repo.branch}`;
      head.append(branch);
    }

    if (repo.error) {
      const error = el('span', 'repo-error', 'error reading repository');
      error.title = repo.error;
      head.append(error);
    } else {
      const total = (repo.files || []).length;
      head.append(el('span', 'repo-count', `${total} file${total === 1 ? '' : 's'}`));
    }

    section.append(head);

    if (repo.error) {
      section.append(el('div', 'repo-error-body', repo.error));
      return section;
    }

    const list = el('div', 'files');
    for (const file of repo.files || []) {
      list.append(renderFile(repo, file));
    }
    section.append(list);
    return section;
  }

  function renderFile(repo, file) {
    const key = fileKey(repo, file);
    const isChecked = selected.get(key) !== false;

    const row = el('div', 'file');
    row.classList.toggle('unselected', !isChecked);

    const label = el('label', 'check');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = isChecked;
    checkbox.setAttribute('aria-label', `Select ${file.path}`);
    checkbox.addEventListener('change', () => {
      selected.set(key, checkbox.checked);
      row.classList.toggle('unselected', !checkbox.checked);
      updateToolbar();
    });
    label.append(checkbox);

    const status = file.untracked ? '?' : file.staged ? file.x : file.y;
    const safeStatus = /^[A-Z?]$/.test(status) ? status : 'M';
    const code = el(
      'span',
      `code code-${safeStatus === '?' ? 'untracked' : safeStatus}`,
      safeStatus
    );
    code.title = STATUS_TITLES[safeStatus] || `Status ${safeStatus}`;

    const parts = splitPath(file.path);
    const main = el('div', 'file-main');

    const nameButton = el('button', 'file-name', parts.name);
    nameButton.type = 'button';
    nameButton.title = 'Open full diff (HEAD → disk)';
    nameButton.addEventListener('click', () => openDiff(repo, file, 'all'));

    const dir = el('span', 'file-dir', parts.dir || '\u00a0');
    main.append(nameButton, dir);

    const badges = el('div', 'badges');

    if (file.staged) {
      badges.append(
        badge('staged', 'Staged', 'View the staged diff (HEAD → index)', () =>
          openDiff(repo, file, 'staged')
        )
      );
    }
    if (file.unstaged) {
      badges.append(
        badge(
          'unstaged',
          file.untracked ? 'New' : 'Unstaged',
          file.untracked
            ? 'New file, not tracked by Git yet'
            : 'View the unstaged diff (index → disk)',
          () => openDiff(repo, file, 'unstaged')
        )
      );
    }
    if (file.staged && file.unstaged) {
      badges.append(chip('Partial', 'Has staged and unstaged changes'));
    }
    if (file.unmerged) {
      badges.append(chip('Conflict', 'Resolve the merge conflict first', 'danger'));
    }

    const actions = el('div', 'actions');

    if (file.staged && file.unstaged && !file.unmerged) {
      const reviewButton = actionButton(
        'Review',
        'Review conflicting hunks and choose what to do with each one',
        () => {
          setBusy(true);
          vscode.postMessage({ type: 'reviewFile', root: repo.root, path: file.path });
        }
      );
      actions.append(reviewButton);
    }

    const stageButton = actionButton('Stage', 'git add for this file', () => {
      vscode.postMessage({ type: 'stage', root: repo.root, path: file.path });
    });
    stageButton.disabled = !file.unstaged || file.unmerged;

    const unstageButton = actionButton(
      'Unstage',
      'Remove from the index, keeping the content on disk',
      () => {
        vscode.postMessage({ type: 'unstage', root: repo.root, path: file.path });
      }
    );
    unstageButton.disabled = !file.staged || file.unmerged;

    if (file.unstaged && !file.unmerged) {
      actions.append(stageButton);
    }
    if (file.staged && !file.unmerged) {
      actions.append(unstageButton);
    }

    row.append(label, code, main, badges, actions);
    return row;
  }

  function badge(tone, text, title, onClick) {
    const element = el('button', `badge ${tone}`, text);
    element.type = 'button';
    element.title = title;
    element.addEventListener('click', onClick);
    return element;
  }

  function chip(text, title, tone) {
    const element = el('span', `chip${tone ? ` ${tone}` : ''}`, text);
    if (title) {
      element.title = title;
    }
    return element;
  }

  function actionButton(text, title, onClick) {
    const element = el('button', 'icon-btn', text);
    element.type = 'button';
    element.title = title;
    element.addEventListener('click', onClick);
    return element;
  }

  function splitPath(filePath) {
    const index = filePath.lastIndexOf('/');
    if (index === -1) {
      return { dir: '', name: filePath };
    }
    return { dir: filePath.slice(0, index + 1), name: filePath.slice(index + 1) };
  }

  function renderStats(files) {
    els.stats.textContent = '';
    if (!files.length) {
      return;
    }

    const staged = files.filter(({ file }) => file.staged).length;
    const unstaged = files.filter(({ file }) => file.unstaged).length;
    const overlap = files.filter(({ file }) => file.staged && file.unstaged).length;

    els.stats.append(stat(String(files.length), files.length === 1 ? 'file' : 'files'));
    if (staged) {
      els.stats.append(stat(String(staged), 'staged', 'staged'));
    }
    if (unstaged) {
      els.stats.append(stat(String(unstaged), 'unstaged', 'unstaged'));
    }
    if (overlap) {
      els.stats.append(stat(String(overlap), 'overlapping', 'overlap'));
    }
  }

  function stat(value, label, tone) {
    const element = el('span', `stat${tone ? ` stat-${tone}` : ''}`);
    const strong = el('strong', '', value);
    element.append(strong, document.createTextNode(` ${label}`));
    return element;
  }

  function renderEmpty(files) {
    if (!loaded || files.length) {
      els.empty.hidden = true;
      return;
    }

    els.empty.hidden = false;

    if (!state.repos.length) {
      els.emptyTitle.textContent = 'No Git repository found';
      els.emptyDetail.textContent =
        'Open a folder that is part of a Git repository and click Refresh.';
      return;
    }

    els.emptyTitle.textContent = 'All clean';
    els.emptyDetail.textContent =
      'There are no staged or unstaged changes in this repository.';
  }

  function setAllSelected(value) {
    if (busy) {
      return;
    }
    for (const { repo, file } of allFiles()) {
      selected.set(fileKey(repo, file), value);
    }
    render();
  }

  function countSelected() {
    let count = 0;
    for (const { repo, file } of allFiles()) {
      if (selected.get(fileKey(repo, file)) !== false) {
        count += 1;
      }
    }
    return count;
  }

  function updateToolbar() {
    const count = countSelected();
    els.btnInvert.textContent = count ? `Invert selected (${count})` : 'Invert selected';
    els.btnInvert.disabled = busy || count === 0;
    els.btnRefresh.disabled = busy;
    els.btnSelectAll.disabled = busy;
    els.btnSelectNone.disabled = busy;
    els.app.classList.toggle('busy', busy);
  }

  function setBusy(value) {
    busy = value;
    if (busyTimer) {
      clearTimeout(busyTimer);
      busyTimer = null;
    }
    if (busy && !plan) {
      busyTimer = setTimeout(() => setBusy(false), 30000);
    }
    updateToolbar();
  }

  function openDiff(repo, file, kind) {
    vscode.postMessage({ type: 'openDiff', root: repo.root, path: file.path, kind });
  }

  function startInvert() {
    if (busy) {
      return;
    }

    const selections = [];
    for (const repo of state.repos) {
      const paths = (repo.files || [])
        .filter((file) => selected.get(fileKey(repo, file)) !== false)
        .map((file) => file.path);
      if (paths.length) {
        selections.push({ root: repo.root, paths });
      }
    }

    if (!selections.length) {
      showToast('warning', 'Select at least one file.');
      return;
    }

    plan = null;
    setBusy(true);
    vscode.postMessage({ type: 'requestInvert', selections });
  }

  function onInvertPlan(message) {
    plan = {
      token: message.token,
      hunkConflicts: Array.isArray(message.hunkConflicts) ? message.hunkConflicts : [],
      fileConflicts: Array.isArray(message.conflicts)
        ? message.conflicts
        : Array.isArray(message.fileConflicts)
          ? message.fileConflicts
          : [],
      hunkChoices: {},
      fileDecisions: {},
      newFileWholeUnstage: {},
      fileIndex: 0,
    };

    for (const conflict of plan.hunkConflicts) {
      const count = conflict.blockCount || (conflict.blocks || []).length;
      plan.hunkChoices[conflict.key] = new Array(count).fill(null);
    }

    setBusy(true);

    if (plan.hunkConflicts.length) {
      openResolver();
      return;
    }
    if (plan.fileConflicts.length) {
      openFileConflictDialog();
      return;
    }
    finishPlan();
  }

  /* ---------- Per-hunk resolution ---------- */

  function openResolver() {
    renderResolver();
    els.resolver.hidden = false;
    els.resolverBody.scrollTop = 0;
    updateResolverFooter();
    const firstBulk = els.bulkUnstage;
    if (firstBulk) {
      setTimeout(() => firstBulk.focus(), 0);
    }
  }

  function renderResolver() {
    els.resolverBody.textContent = '';

    let totalBlocks = 0;
    let hasNewFiles = false;
    for (const conflict of plan.hunkConflicts) {
      totalBlocks += (conflict.blocks || []).length;
      if (conflict.mode === 'new-file') {
        hasNewFiles = true;
      }
    }

    els.bulkNewUnstage.hidden = !hasNewFiles;

    const fileCount = plan.hunkConflicts.length;
    els.resolverSubtitle.textContent =
      `${fileCount} file${fileCount === 1 ? '' : 's'} · ` +
      `${totalBlocks} block${totalBlocks === 1 ? '' : 's'} to review`;

    plan.hunkConflicts.forEach((conflict, fileIndex) => {
      els.resolverBody.append(renderResolverFile(conflict, fileIndex));
    });
  }

  function renderResolverFile(conflict, fileIndex) {
    const isNewFile = conflict.mode === 'new-file';
    const section = el('section', 'resolver-file');
    section.dataset.fileIndex = String(fileIndex);

    const head = el('div', 'resolver-file-head');
    const left = el('div', 'resolver-file-title');

    const name = el('span', 'resolver-file-name', conflict.path);
    name.title = conflict.path;
    left.append(name);

    if (isNewFile) {
      left.append(chip('new file', 'New file in the index'));
    } else if (conflict.truncated) {
      left.append(chip('large file', 'Showing only conflicting hunks'));
    } else {
      left.append(
        chip(`${(conflict.blocks || []).length} conflict(s)`, 'Blocks that need a decision')
      );
    }

    const openButton = el('button', 'btn ghost resolver-open', 'Open file');
    openButton.type = 'button';
    openButton.title = 'Open the file in the VS Code editor';
    openButton.addEventListener('click', () => {
      vscode.postMessage({ type: 'openFile', root: conflict.root, path: conflict.path });
    });

    head.append(left, openButton);
    section.append(head);

    if (isNewFile) {
      section.append(
        el(
          'div',
          'resolver-note new-file-note',
          'This file is new in the index. Its baseline is already staged. Choose which unstaged changes to include, or unstage the whole file to keep it out of the commit.'
        )
      );

      const option = el('label', 'new-file-unstage');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = Boolean(plan.newFileWholeUnstage[conflict.key]);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) {
          plan.newFileWholeUnstage[conflict.key] = true;
        } else {
          delete plan.newFileWholeUnstage[conflict.key];
        }
        section.classList.toggle('whole-unstage', checkbox.checked);
        section.querySelectorAll('input[type="radio"]').forEach((radio) => {
          radio.disabled = checkbox.checked;
        });
        updateResolverFooter();
      });
      option.append(
        checkbox,
        document.createTextNode('Unstage the whole file (keep it out of the commit)')
      );
      section.append(option);
      section.classList.toggle('whole-unstage', checkbox.checked);
    }

    if (conflict.truncated && !isNewFile) {
      section.append(
        el(
          'div',
          'resolver-note',
          'This file is large: showing only the conflicting hunks with some context.'
        )
      );
    }

    const choices = isNewFile ? NEW_FILE_CHOICES : CHOICES;

    if (Array.isArray(conflict.segments) && conflict.segments.length) {
      for (const segment of conflict.segments) {
        if (segment.type === 'text') {
          if (segment.lines.length) {
            section.append(el('pre', 'resolver-code', segment.lines.join('\n')));
          }
          continue;
        }

        const block = (conflict.blocks || []).find((candidate) => candidate.id === segment.id);
        section.append(
          renderHunkBlock(
            {
              id: segment.id,
              base: segment.base,
              theirs: segment.theirs,
              contextBefore: block ? block.contextBefore : [],
              contextAfter: block ? block.contextAfter : [],
            },
            fileIndex,
            conflict,
            false,
            choices,
            isNewFile
          )
        );
      }
    } else {
      for (const block of conflict.blocks || []) {
        const wrapper = el('div', 'resolver-block-wrapper');
        if (block.contextBefore && block.contextBefore.length) {
          wrapper.append(el('pre', 'resolver-context', block.contextBefore.join('\n')));
        }
        wrapper.append(
          renderHunkBlock(block, fileIndex, conflict, true, choices, isNewFile)
        );
        if (block.contextAfter && block.contextAfter.length) {
          wrapper.append(el('pre', 'resolver-context', block.contextAfter.join('\n')));
        }
        section.append(wrapper);
      }
    }

    if (isNewFile && plan.newFileWholeUnstage[conflict.key]) {
      section.querySelectorAll('input[type="radio"]').forEach((radio) => {
        radio.disabled = true;
      });
    }

    return section;
  }

  function renderHunkBlock(
    block,
    fileIndex,
    conflict,
    showContextLabel,
    choicesForFile,
    isNewFile
  ) {
    const card = el('article', 'hunk-conflict');
    card.dataset.fileIndex = String(fileIndex);
    card.dataset.blockId = String(block.id);

    const head = el('div', 'hunk-head');
    head.append(
      el('span', 'hunk-title', `${isNewFile ? 'Change' : 'Conflict'} ${block.id + 1}`)
    );
    head.append(
      el(
        'span',
        'hunk-tag',
        isNewFile ? 'new file · staged × unstaged' : 'staged × unstaged overlap'
      )
    );
    card.append(head);

    if (showContextLabel) {
      card.append(
        el(
          'p',
          'hunk-hint',
          isNewFile
            ? 'Both versions of this change are below. Choose whether to stage it.'
            : 'Both versions of the hunk are below. Choose what should happen to it.'
        )
      );
    }

    const diff = el('div', 'hunk-diff');
    const marks = computeLineMarks(block.base, block.theirs);

    diff.append(renderHunkSide('Staged (index)', block.base, marks.base, 'del'));
    diff.append(renderHunkSide('Unstaged (disk)', block.theirs, marks.theirs, 'add'));
    card.append(diff);

    const availableChoices = choicesForFile || CHOICES;
    const choices = el(
      'div',
      availableChoices.length === 2 ? 'hunk-choices two' : 'hunk-choices'
    );
    const groupName = `hunk-${fileIndex}-${block.id}`;
    const current = plan.hunkChoices[conflict.key][block.id];

    for (const choice of availableChoices) {
      const label = el('label', 'hunk-choice');
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = groupName;
      input.value = choice.value;
      input.checked = current === choice.value;
      input.addEventListener('change', () => {
        if (!input.checked) {
          return;
        }
        plan.hunkChoices[conflict.key][block.id] = choice.value;
        card.classList.remove('unanswered');
        updateResolverFooter();
      });

      const body = el('span', 'hunk-choice-body');
      body.append(el('strong', '', choice.title), el('small', '', choice.description));
      label.append(input, body);
      choices.append(label);
    }

    if (!current) {
      card.classList.add('unanswered');
    }

    card.append(choices);
    return card;
  }

  function renderHunkSide(labelText, lines, marks, markClass) {
    const side = el('div', 'hunk-side');
    side.append(el('div', 'hunk-side-label', labelText));

    const code = el('div', 'hunk-code');
    const limit = 300;

    lines.slice(0, limit).forEach((line, index) => {
      const row = el('div', 'code-line', line);
      if (marks && marks.has(index)) {
        row.classList.add(markClass === 'del' ? 'line-del' : 'line-add');
      }
      code.append(row);
    });

    if (lines.length > limit) {
      code.append(el('div', 'code-line code-more', `… ${lines.length - limit} more line(s)`));
    }

    side.append(code);
    return side;
  }

  /**
   * Simple LCS to highlight what changed between the two versions of a hunk.
   * @param {string[]} base
   * @param {string[]} theirs
   * @returns {{base: Set<number>, theirs: Set<number>}}
   */
  function computeLineMarks(base, theirs) {
    const baseMarks = new Set();
    const theirsMarks = new Set();

    if (!base.length && !theirs.length) {
      return { base: baseMarks, theirs: theirsMarks };
    }

    // Avoid high cost on huge blocks.
    if (base.length * theirs.length > 160000) {
      return { base: baseMarks, theirs: theirsMarks };
    }

    const rows = base.length;
    const columns = theirs.length;
    const table = Array.from({ length: rows + 1 }, () => new Uint32Array(columns + 1));

    for (let row = rows - 1; row >= 0; row -= 1) {
      for (let column = columns - 1; column >= 0; column -= 1) {
        table[row][column] =
          base[row] === theirs[column]
            ? table[row + 1][column + 1] + 1
            : Math.max(table[row + 1][column], table[row][column + 1]);
      }
    }

    let row = 0;
    let column = 0;
    while (row < rows && column < columns) {
      if (base[row] === theirs[column]) {
        row += 1;
        column += 1;
      } else if (table[row + 1][column] >= table[row][column + 1]) {
        baseMarks.add(row);
        row += 1;
      } else {
        theirsMarks.add(column);
        column += 1;
      }
    }
    while (row < rows) {
      baseMarks.add(row);
      row += 1;
    }
    while (column < columns) {
      theirsMarks.add(column);
      column += 1;
    }

    return { base: baseMarks, theirs: theirsMarks };
  }

  function setAllHunkChoices(value) {
    if (!plan) {
      return;
    }

    if (value === 'keep' || value === 'skip') {
      plan.newFileWholeUnstage = {};
      for (const checkbox of els.resolverBody.querySelectorAll(
        '.new-file-unstage input[type="checkbox"]'
      )) {
        checkbox.checked = false;
      }
      for (const section of els.resolverBody.querySelectorAll('.resolver-file.whole-unstage')) {
        section.classList.remove('whole-unstage');
        section.querySelectorAll('input[type="radio"]').forEach((radio) => {
          radio.disabled = false;
        });
      }
    }

    for (const conflict of plan.hunkConflicts) {
      const target = conflict.mode === 'new-file' && value === 'unstage' ? 'skip' : value;
      plan.hunkChoices[conflict.key].fill(target);
    }

    for (const card of els.resolverBody.querySelectorAll('.hunk-conflict')) {
      card.classList.remove('unanswered');
      const fileIndex = Number(card.dataset.fileIndex);
      const conflict = plan.hunkConflicts[fileIndex];
      const target =
        conflict && conflict.mode === 'new-file' && value === 'unstage' ? 'skip' : value;
      const radio = card.querySelector(`input[type="radio"][value="${target}"]`);
      if (radio) {
        radio.checked = true;
      }
    }

    updateResolverFooter();
  }

  function unstageAllNewFiles() {
    if (!plan) {
      return;
    }

    for (const conflict of plan.hunkConflicts) {
      if (conflict.mode === 'new-file') {
        plan.newFileWholeUnstage[conflict.key] = true;
      }
    }

    for (const section of els.resolverBody.querySelectorAll('.resolver-file')) {
      const fileIndex = Number(section.dataset.fileIndex);
      const conflict = plan.hunkConflicts[fileIndex];
      if (!conflict || conflict.mode !== 'new-file') {
        continue;
      }
      const checkbox = section.querySelector(
        '.new-file-unstage input[type="checkbox"]'
      );
      if (checkbox) {
        checkbox.checked = true;
      }
      section.classList.add('whole-unstage');
      section.querySelectorAll('input[type="radio"]').forEach((radio) => {
        radio.disabled = true;
      });
    }

    updateResolverFooter();
  }

  function countHunkChoices() {
    let total = 0;
    let chosen = 0;
    for (const conflict of plan.hunkConflicts) {
      if (conflict.mode === 'new-file' && plan.newFileWholeUnstage[conflict.key]) {
        continue;
      }
      const values = plan.hunkChoices[conflict.key] || [];
      total += values.length;
      chosen += values.filter(Boolean).length;
    }
    return { total, chosen };
  }

  function updateResolverFooter() {
    if (!plan) {
      return;
    }
    const { total, chosen } = countHunkChoices();
    els.resolverProgress.textContent = `${chosen} of ${total} chosen`;
    els.resolverApply.disabled = total === 0 ? false : chosen < total;
  }

  function applyResolver() {
    if (!plan) {
      return;
    }

    const { total, chosen } = countHunkChoices();
    if (chosen < total) {
      showToast('warning', 'Choose an option for every block, or unstage the whole new file.');
      return;
    }

    els.resolver.hidden = true;

    if (plan.fileConflicts.length) {
      plan.fileIndex = 0;
      openFileConflictDialog();
      return;
    }

    finishPlan();
  }

  /* ---------- Whole-file decision ---------- */

  function openFileConflictDialog() {
    if (!plan) {
      return;
    }

    const conflict = plan.fileConflicts[plan.fileIndex];
    if (!conflict) {
      finishPlan();
      return;
    }

    els.modalFile.textContent = conflict.path;
    els.modalReason.textContent = conflict.reason ? `Reason: ${conflict.reason}.` : '';
    els.modalProgress.textContent = `${plan.fileIndex + 1} of ${plan.fileConflicts.length}`;

    const current = plan.fileDecisions[conflict.key];
    const choices = document.querySelectorAll('input[name="conflict-choice"]');
    choices.forEach((input) => {
      input.checked = current ? input.value === current : input.value === 'stage';
    });

    els.applyAll.checked = false;
    els.modal.hidden = false;
    setTimeout(() => els.modalOk.focus(), 0);
  }

  function confirmFileConflict() {
    if (!plan) {
      return;
    }

    const conflict = plan.fileConflicts[plan.fileIndex];
    if (!conflict) {
      finishPlan();
      return;
    }

    const choice = document.querySelector('input[name="conflict-choice"]:checked');
    const value = choice ? choice.value : 'skip';

    if (els.applyAll.checked) {
      for (let index = plan.fileIndex; index < plan.fileConflicts.length; index += 1) {
        plan.fileDecisions[plan.fileConflicts[index].key] = value;
      }
      plan.fileIndex = plan.fileConflicts.length;
    } else {
      plan.fileDecisions[conflict.key] = value;
      plan.fileIndex += 1;
    }

    if (plan.fileIndex >= plan.fileConflicts.length) {
      finishPlan();
    } else {
      openFileConflictDialog();
    }
  }

  /* ---------- Finishing ---------- */

  function finishPlan() {
    if (!plan) {
      return;
    }

    const token = plan.token;
    const decisions = plan.fileDecisions;
    const hunkDecisions = plan.hunkChoices;
    const newFileWholeUnstage = plan.newFileWholeUnstage;

    plan = null;
    closeModal();
    els.resolver.hidden = true;
    setBusy(true);

    vscode.postMessage({
      type: 'confirmInvert',
      token,
      decisions,
      hunkDecisions,
      newFileWholeUnstage,
    });
  }

  function cancelPlan() {
    if (!plan) {
      closeModal();
      els.resolver.hidden = true;
      setBusy(false);
      return;
    }

    const token = plan.token;
    plan = null;
    closeModal();
    els.resolver.hidden = true;
    setBusy(false);
    showToast('info', 'Inversion cancelled. Nothing was changed.');
    vscode.postMessage({ type: 'cancelInvert', token });
  }

  function closeModal() {
    els.modal.hidden = true;
  }

  function showToast(kind, text) {
    els.toast.className = `toast toast-${kind}`;
    els.toastText.textContent = text;
    els.toast.hidden = false;

    if (toastTimer) {
      clearTimeout(toastTimer);
    }
    toastTimer = setTimeout(
      () => {
        els.toast.hidden = true;
      },
      kind === 'error' ? 12000 : 7000
    );
  }

  vscode.postMessage({ type: 'ready' });
})();
