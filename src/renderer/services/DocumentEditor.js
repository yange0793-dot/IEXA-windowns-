/* Long Markdown document workspace.

   Why a textarea instead of CodeMirror: the renderer has no bundler (every
   module is a classic <script>), and CodeMirror 6 ships ESM-only, so adopting it
   would mean adding a build step for the renderer — an architecture change this
   task forbids. A native textarea is a real editable control with the best
   Chinese IME behaviour available, so undo/redo, search and autosave are
   implemented here on top of it.

   The document is copied out of a message; the transcript is never mutated. */
(() => {
  'use strict';

  const AUTOSAVE_DELAY = 1200;
  const SNAPSHOT_DELAY = 500;
  const MAX_HISTORY = 200;

  const state = {
    documentId: 0,
    projectRoot: null,
    path: '',
    name: '',
    mtimeMs: 0,
    revision: null,
    dirty: false,
    saving: false,
    savedText: '',
    lastSavedAt: 0,
    history: [],
    historyIndex: -1,
    lastSnapshotAt: 0,
    composing: false,
    searchHits: [],
    searchIndex: -1,
    status: { tone: 'idle', text: IexaI18n.t('doc.ready'), key: 'doc.ready' },
  };

  let ui = null;
  let autosaveTimer = null;
  let snapshotTimer = null;
  let ready = false;
  let replacementEpoch = 0;

  const base = () => {
    try { return typeof API_BASE === 'string' ? API_BASE : ''; } catch { return ''; }
  };

  const activeProjectRoot = () => typeof projectRoot === 'string' && projectRoot ? projectRoot : null;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function icon(name) {
    const span = el('span', 'doc-icon');
    span.innerHTML = window.uiIcon ? window.uiIcon(name) : '';
    return span;
  }

  // ---- markup --------------------------------------------------------------

  function build() {
    const host = document.getElementById('view-doc');
    if (!host || host.dataset.built === '1') return host && host.dataset.built === '1';
    host.dataset.built = '1';
    host.replaceChildren();

    const page = el('div', 'doc-page');

    // Header: name, path, primary actions.
    const head = el('div', 'doc-head');
    const headMain = el('div', 'doc-head-main');
    const title = el('h2', 'doc-title', IexaI18n.t('doc.untitled'));
    title.id = 'docTitle';
    const pathEl = el('p', 'doc-path', IexaI18n.t('doc.unsaved'));
    pathEl.id = 'docPath';
    headMain.append(title, pathEl);
    const headActions = el('div', 'doc-head-actions');
    const mk = (key, iconName, className) => {
      const button = el('button', 'doc-btn' + (className ? ' ' + className : ''));
      button.type = 'button';
      if (iconName) button.appendChild(icon(iconName));
      const label = el('span', null, IexaI18n.t(key));
      label.dataset.i18n = key;
      button.appendChild(label);
      return button;
    };
    const btnNew = mk('doc.new', 'plus');
    const btnOpen = mk('doc.open', 'folder');
    const btnSave = mk('doc.save', 'check', 'is-primary');
    const btnSaveAs = mk('doc.saveAs', 'copy');
    btnNew.id = 'docNewBtn';
    btnOpen.id = 'docOpenBtn';
    btnSave.id = 'docSaveBtn';
    btnSaveAs.id = 'docSaveAsBtn';
    headActions.append(btnNew, btnOpen, btnSave, btnSaveAs);
    head.append(headMain, headActions);
    page.appendChild(head);

    // Toolbar: history, search, layout.
    const toolbar = el('div', 'doc-toolbar');
    const history = el('div', 'doc-toolbar-group');
    const btnUndo = mk('doc.undo', 'arrow-left');
    const btnRedo = mk('doc.redo', 'arrow-right');
    btnUndo.id = 'docUndoBtn';
    btnRedo.id = 'docRedoBtn';
    btnUndo.title = IexaI18n.t('doc.undoTitle');
    btnRedo.title = IexaI18n.t('doc.redoTitle');
    btnUndo.dataset.i18nTitle = 'doc.undoTitle';
    btnRedo.dataset.i18nTitle = 'doc.redoTitle';
    history.append(btnUndo, btnRedo);

    const search = el('div', 'doc-toolbar-group doc-search');
    const searchInput = el('input', 'doc-search-input');
    searchInput.type = 'search';
    searchInput.id = 'docSearchInput';
    searchInput.placeholder = IexaI18n.t('doc.searchPlaceholder');
    searchInput.setAttribute('aria-label', IexaI18n.t('doc.searchPlaceholder'));
    searchInput.dataset.i18nPlaceholder = 'doc.searchPlaceholder';
    searchInput.dataset.i18nAria = 'doc.searchPlaceholder';
    const searchCount = el('span', 'doc-search-count', '');
    searchCount.id = 'docSearchCount';
    const btnPrev = el('button', 'doc-icon-btn');
    btnPrev.type = 'button';
    btnPrev.title = IexaI18n.t('doc.prev');
    btnPrev.setAttribute('aria-label', IexaI18n.t('doc.prevMatch'));
    btnPrev.dataset.i18nTitle = 'doc.prev';
    btnPrev.dataset.i18nAria = 'doc.prevMatch';
    btnPrev.appendChild(icon('arrow-up'));
    const btnNext = el('button', 'doc-icon-btn');
    btnNext.type = 'button';
    btnNext.title = IexaI18n.t('doc.next');
    btnNext.setAttribute('aria-label', IexaI18n.t('doc.nextMatch'));
    btnNext.dataset.i18nTitle = 'doc.next';
    btnNext.dataset.i18nAria = 'doc.nextMatch';
    btnNext.appendChild(icon('arrow-down'));
    search.append(searchInput, searchCount, btnPrev, btnNext);

    const layout = el('div', 'doc-toolbar-group');
    const btnPreview = mk('doc.preview', 'eye');
    btnPreview.id = 'docPreviewBtn';
    btnPreview.setAttribute('aria-pressed', 'true');
    layout.append(btnPreview);

    toolbar.append(history, search, layout);
    page.appendChild(toolbar);

    // Body: editor + preview.
    const body = el('div', 'doc-body');
    const editorWrap = el('div', 'doc-editor-wrap');
    const editor = el('textarea', 'doc-editor');
    editor.id = 'docEditor';
    editor.spellcheck = false;
    editor.setAttribute('autocorrect', 'off');
    editor.setAttribute('autocapitalize', 'off');
    editor.setAttribute('aria-label', IexaI18n.t('doc.body'));
    editor.dataset.i18nAria = 'doc.body';
    editorWrap.appendChild(editor);

    const previewWrap = el('div', 'doc-preview-wrap');
    const preview = el('div', 'doc-preview message-content');
    preview.id = 'docPreview';
    preview.setAttribute('aria-label', IexaI18n.t('doc.previewLabel'));
    preview.dataset.i18nAria = 'doc.previewLabel';
    previewWrap.appendChild(preview);

    body.append(editorWrap, previewWrap);
    page.appendChild(body);

    // Footer: counts + save status.
    const footer = el('div', 'doc-footer');
    const counts = el('span', 'doc-counts', IexaI18n.t('doc.zeroCounts'));
    const status = el('span', 'doc-status', IexaI18n.t('doc.ready'));
    status.id = 'docStatus';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    footer.append(counts, status);
    page.appendChild(footer);

    host.appendChild(page);

    ui = {
      host, title, pathEl, editor, preview, previewWrap, editorWrap,
      counts, status, searchInput, searchCount,
      btnSave, btnSaveAs, btnUndo, btnRedo, btnPreview, btnPrev, btnNext,
    };
    return true;
  }

  // ---- status / dirty ------------------------------------------------------

  function setStatus(tone, key, params, prefix = '', suffix = '') {
    const text = prefix + IexaI18n.t(key, params) + suffix;
    state.status = { tone, text, key, params, prefix, suffix };
    if (!ui) return;
    ui.status.dataset.tone = tone;
    ui.status.textContent = text;
  }

  function refreshDirty() {
    if (!ui) return;
    const value = ui.editor.value;
    state.dirty = value !== state.savedText;
    ui.host.dataset.dirty = state.dirty ? 'true' : 'false';
    const name = state.name || IexaI18n.t('doc.untitled');
    ui.title.textContent = (state.dirty ? '• ' : '') + name;
    // A copy with no path is still savable even though it is not "modified":
    // otherwise the Save button would be dead on a brand-new document.
    ui.btnSave.disabled = (!state.dirty && Boolean(state.path)) || state.saving;
    ui.btnSaveAs.disabled = state.saving;
    ui.pathEl.textContent = state.path ? state.path : IexaI18n.t('doc.unsaved');
  }

  function refreshCounts() {
    if (!ui) return;
    const value = ui.editor.value;
    // Characters excluding whitespace, plus line count: what a writer expects.
    const chars = value.replace(/\s/g, '').length;
    const lines = value ? value.split('\n').length : 0;
    ui.counts.textContent = IexaI18n.t('doc.counts', { chars, lines });
  }

  function refreshHistoryButtons() {
    if (!ui) return;
    ui.btnUndo.disabled = state.historyIndex <= 0;
    ui.btnRedo.disabled = state.historyIndex >= state.history.length - 1;
  }

  function refreshLocale() {
    if (!ui) return;
    IexaI18n.apply(ui.host);
    refreshDirty();
    refreshCounts();
    runSearch(true);
    const { tone, key, params, prefix, suffix } = state.status;
    const time = new Date(state.lastSavedAt).toLocaleTimeString(IexaI18n.getLocale(), { hour: '2-digit', minute: '2-digit' });
    setStatus(tone, key, key === 'doc.savedAt' ? { time } : params, prefix, suffix);
  }

  // ---- history -------------------------------------------------------------

  function pushSnapshot(force) {
    if (!ui) return;
    const value = ui.editor.value;
    const top = state.history[state.historyIndex];
    if (top === value) return;
    const now = Date.now();
    // Coalesce rapid keystrokes into one undo step, like a native editor.
    if (!force && top !== undefined && now - state.lastSnapshotAt < SNAPSHOT_DELAY) {
      state.history[state.historyIndex] = value;
      state.lastSnapshotAt = now;
      return;
    }
    state.history = state.history.slice(0, state.historyIndex + 1);
    state.history.push(value);
    if (state.history.length > MAX_HISTORY) state.history.shift();
    state.historyIndex = state.history.length - 1;
    state.lastSnapshotAt = now;
    refreshHistoryButtons();
  }

  function applyHistory(index) {
    if (!ui || index < 0 || index >= state.history.length) return;
    state.historyIndex = index;
    ui.editor.value = state.history[index];
    refreshDirty();
    refreshCounts();
    refreshHistoryButtons();
    renderPreview();
    scheduleAutosave();
  }

  function undo() { applyHistory(state.historyIndex - 1); }
  function redo() { applyHistory(state.historyIndex + 1); }

  // ---- preview -------------------------------------------------------------

  function renderPreview() {
    if (!ui) return;
    if (ui.previewWrap.hidden) return;
    const source = ui.editor.value;
    const html = window.SafeMarkdown
      ? window.SafeMarkdown.renderSafeMarkdown(source)
      : '';
    ui.preview.innerHTML = html;
    // Charts inside a document go through the same enhancer as the transcript.
    window.IexaChart?.enhance(ui.preview);
  }

  // ---- loading -------------------------------------------------------------

  function loadDocument({ text, path, name, mtimeMs, revision, projectRoot }) {
    if (!ui) return;
    clearTimeout(autosaveTimer);
    autosaveTimer = null;
    state.documentId++;
    state.projectRoot = projectRoot || null;
    state.saving = false;
    state.lastSavedAt = 0;
    state.composing = false;
    ui.editor.value = text;
    state.path = path || '';
    state.name = name || '';
    state.mtimeMs = mtimeMs || 0;
    state.revision = revision || null;
    state.savedText = ui.editor.value;
    state.history = [ui.editor.value];
    state.historyIndex = 0;
    state.lastSnapshotAt = 0;
    state.searchHits = [];
    state.searchIndex = -1;
    if (ui.searchInput) ui.searchInput.value = '';
    if (ui.searchCount) ui.searchCount.textContent = '';
    refreshDirty();
    refreshCounts();
    refreshHistoryButtons();
    renderPreview();
    setStatus('idle', path ? 'doc.opened' : 'doc.newUnsaved');
  }

  async function replaceDocument(next, epoch) {
    if (!ui || epoch !== replacementEpoch) return false;
    refreshDirty();
    const id = state.documentId;
    const text = ui.editor.value;
    if ((state.dirty || state.saving) && !(await window.IexaDialogs?.confirm(IexaI18n.t('doc.discardConfirm')))) return false;
    // A confirmation only covers the document and text that it presented.
    if (epoch !== replacementEpoch || id !== state.documentId || text !== ui.editor.value) return false;
    loadDocument(next);
    return true;
  }

  async function newDocument() {
    init();
    if (!(await replaceDocument({ text: '', projectRoot: activeProjectRoot() }, ++replacementEpoch))) return;
    setStatus('idle', 'doc.newDoc');
    ui?.editor.focus();
  }

  /** Open a message's own markdown as a *copy*: the transcript is untouched. */
  async function openFromMessage(messageEl) {
    if (!messageEl) return;
    // The view has to exist before loadDocument can write into it; init() is
    // idempotent, so calling it here is safe even if the nav already ran.
    navigateToDoc();
    init();
    const epoch = ++replacementEpoch;
    const root = activeProjectRoot();
    const sessionId = typeof currentSessionId === 'string' ? currentSessionId : '';
    const index = Number(messageEl.dataset.messageIndex);
    const sessionTitle = document.querySelector('.session-item.active .session-item-title')?.textContent?.trim();
    let text = '';
    let title = IexaI18n.t('doc.untitled');
    // The message owns the full source across text/tool/text segments.
    if (typeof messageEl._assistantText === 'string') text = messageEl._assistantText;
    else {
      const segments = Array.from(messageEl.querySelectorAll('.message-content'));
      if (segments.every(node => typeof node._markdownSource === 'string')) text = segments.map(node => node._markdownSource).join('');
    }
    if (!text) {
      try {
        const response = await fetch(`${base()}/api/sessions/${encodeURIComponent(sessionId)}`);
        if (!response.ok) throw new Error(IexaI18n.t('doc.sessionLoadFailed'));
        const data = await response.json();
        const message = Number.isInteger(index) ? (data.messages || [])[index] : null;
        if (message && typeof message.content === 'string') text = message.content;
      } catch (error) {
        if (epoch === replacementEpoch) setStatus('error', 'doc.readFailed', { error: error.message || error });
        return;
      }
    }
    if (epoch !== replacementEpoch) return;
    if (!text) { setStatus('error', 'doc.noEditableBody'); return; }
    if (sessionTitle) title = sessionTitle.slice(0, 40);
    if (!(await replaceDocument({ text, path: '', name: `${title}.md`, projectRoot: root }, epoch))) return;
    setStatus('idle', 'doc.copyCreated');
    navigateToDoc();
  }

  async function openFile(relPath, root = activeProjectRoot()) {
    init();
    const path = String(relPath || '').replace(/\\/g, '/');
    if (!path) return;
    const epoch = ++replacementEpoch;
    if (!root) { setStatus('error', 'doc.noProject'); return; }
    setStatus('idle', 'doc.opening');
    try {
      const response = await fetch(`${base()}/api/fs/read?mode=edit&projectRoot=${encodeURIComponent(root)}&path=${encodeURIComponent(path)}`);
      const data = await response.json();
      if (epoch !== replacementEpoch) return;
      if (!response.ok) throw new Error(data.error || IexaI18n.t('doc.openFailed'));
      if (data.truncated !== false || typeof data.content !== 'string' || !/^[a-f0-9]{64}$/.test(data.revision) || data.projectRoot !== root) {
        throw new Error(IexaI18n.t('doc.openFailed'));
      }
      if (!(await replaceDocument({ text: data.content, path: data.path || path, name: data.name || path.split('/').pop(), mtimeMs: data.mtimeMs, revision: data.revision, projectRoot: data.projectRoot }, epoch))) return;
      setStatus('ok', 'doc.opened', null, '', ' ' + (data.path || path));
    } catch (error) {
      if (epoch === replacementEpoch) setStatus('error', 'doc.openFailed', null, '', '：' + (error.message || error));
    }
  }

  function navigateToDoc() {
    const nav = document.querySelector('.nav-btn[data-view="doc"]');
    if (nav) nav.click();
  }

  // ---- saving --------------------------------------------------------------

  async function save({ saveAs = false } = {}) {
    if (!ui || state.saving) return;
    const id = state.documentId;
    const root = state.projectRoot || activeProjectRoot();
    if (!root) { setStatus('error', 'doc.noProject'); return; }
    // Bind a draft created without a project at its first save attempt.
    state.projectRoot = root;
    let target = state.path;
    if (saveAs || !target) {
      const initial = state.path || state.name || 'document.md';
      const answer = await window.IexaDialogs?.prompt(IexaI18n.t('doc.savePathPrompt'), initial);
      if (!answer) return;
      target = String(answer).trim().replace(/\\/g, '/');
      if (!target) return;
      if (!/\.(md|markdown|txt)$/i.test(target)) target += '.md';
    }
    if (id !== state.documentId || state.saving) return;
    const snapshot = {
      documentId: id, projectRoot: root, path: target, text: ui.editor.value,
      revision: target === state.path ? state.revision : null,
    };
    state.saving = true;
    refreshDirty();
    setStatus('idle', 'doc.saving');
    let saved = false;
    try {
      const response = await fetch(`${base()}/api/fs/write`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'edit',
          projectRoot: snapshot.projectRoot,
          path: snapshot.path,
          content: snapshot.text,
          expectedRevision: snapshot.revision,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || IexaI18n.t('doc.saveFailed', { status: response.status }));
      if (snapshot.documentId !== state.documentId) return;
      if (data.projectRoot !== snapshot.projectRoot || !/^[a-f0-9]{64}$/.test(data.revision)) throw new Error(IexaI18n.t('doc.saveFailed', { status: response.status }));
      state.path = data.path || target;
      state.name = data.name || state.path.split('/').pop();
      state.mtimeMs = data.mtimeMs || 0;
      state.revision = data.revision;
      state.savedText = snapshot.text;
      state.lastSavedAt = Date.now();
      saved = true;
      setStatus('ok', 'doc.savedAt', { time: new Date(state.lastSavedAt).toLocaleTimeString(IexaI18n.getLocale(), { hour: '2-digit', minute: '2-digit' }) });
    } catch (error) {
      // The buffer is never discarded: the user can retry or copy the text out.
      if (snapshot.documentId === state.documentId) setStatus('error', 'doc.contentKept', null, error.message || String(error));
    } finally {
      if (snapshot.documentId === state.documentId) {
        state.saving = false;
        refreshDirty();
        if (saved && state.dirty) scheduleAutosave();
      }
    }
  }

  function scheduleAutosave() {
    if (autosaveTimer) clearTimeout(autosaveTimer);
    if (!state.path || !state.dirty) return;
    autosaveTimer = setTimeout(() => {
      autosaveTimer = null;
      if (state.dirty && state.path) void save();
    }, AUTOSAVE_DELAY);
  }

  // ---- search --------------------------------------------------------------

  function runSearch(reset, focus = false) {
    if (!ui) return;
    const query = ui.searchInput.value;
    if (!query) {
      state.searchHits = [];
      state.searchIndex = -1;
      ui.searchCount.textContent = '';
      return;
    }
    const haystack = ui.editor.value.toLowerCase();
    const needle = query.toLowerCase();
    if (reset || !state.searchHits.length) {
      const hits = [];
      let at = haystack.indexOf(needle);
      while (at !== -1 && hits.length < 2000) { hits.push(at); at = haystack.indexOf(needle, at + needle.length); }
      state.searchHits = hits;
      state.searchIndex = hits.length ? 0 : -1;
    }
    if (!state.searchHits.length) {
      ui.searchCount.textContent = IexaI18n.t('doc.noMatch');
      return;
    }
    if (state.searchIndex < 0) state.searchIndex = 0;
    if (state.searchIndex >= state.searchHits.length) state.searchIndex = 0;
    const start = state.searchHits[state.searchIndex];
    ui.searchCount.textContent = `${state.searchIndex + 1}/${state.searchHits.length}`;
    if (focus) ui.editor.focus();
    // Live search may select a result without moving keyboard focus or the
    // caret when the user is editing the body.
    if (focus || document.activeElement !== ui.editor) ui.editor.setSelectionRange(start, start + query.length);
    // Bring the match into view without moving the caret's scroll anchor blindly.
    const ratio = start / Math.max(1, ui.editor.value.length);
    if (focus) ui.editor.scrollTop = Math.max(0, ratio * ui.editor.scrollHeight - ui.editor.clientHeight / 2);
  }

  function stepSearch(direction) {
    if (!state.searchHits.length) { runSearch(true, true); return; }
    const total = state.searchHits.length;
    state.searchIndex = ((state.searchIndex + direction) % total + total) % total;
    runSearch(false, true);
  }

  // ---- file picker ---------------------------------------------------------

  function closePicker() {
    document.getElementById('docPicker')?.remove();
  }

  async function listDirectory(rel, root) {
    const response = await fetch(`${base()}/api/fs/list?projectRoot=${encodeURIComponent(root)}&path=${encodeURIComponent(rel || '.')}`);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || IexaI18n.t('doc.listFailed', { status: response.status }));
    return data;
  }

  /** Minimal in-place picker: only directories and Markdown-ish files are listed. */
  function openPicker(startPath) {
    const root = activeProjectRoot();
    if (!root) { setStatus('error', 'doc.noProject'); return; }
    closePicker();
    const overlay = el('div', 'doc-picker-overlay');
    overlay.id = 'docPicker';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', IexaI18n.t('doc.openMarkdown'));
    overlay.dataset.i18nAria = 'doc.openMarkdown';

    const panel = el('div', 'doc-picker');
    const head = el('div', 'doc-picker-head');
    const crumb = el('span', 'doc-picker-crumb', IexaI18n.t('doc.projectRoot'));
    const close = el('button', 'doc-icon-btn');
    close.type = 'button';
    close.title = IexaI18n.t('doc.close');
    close.setAttribute('aria-label', IexaI18n.t('doc.close'));
    close.dataset.i18nTitle = 'doc.close';
    close.dataset.i18nAria = 'doc.close';
    close.appendChild(icon('close'));
    head.append(crumb, close);
    const list = el('div', 'doc-picker-list');
    list.setAttribute('role', 'listbox');
    panel.append(head, list);
    overlay.appendChild(panel);
    document.body.appendChild(overlay);
    close.focus();

    close.addEventListener('click', closePicker);
    overlay.addEventListener('click', (event) => { if (event.target === overlay) closePicker(); });
    const onKey = (event) => {
      if (event.key !== 'Escape') return;
      closePicker();
      document.removeEventListener('keydown', onKey, true);
    };
    document.addEventListener('keydown', onKey, true);

    const render = async (rel) => {
      crumb.textContent = rel === '.' ? IexaI18n.t('doc.projectRoot') : rel;
      if (rel === '.') crumb.dataset.i18n = 'doc.projectRoot';
      else delete crumb.dataset.i18n;
      list.replaceChildren(el('div', 'doc-picker-empty', IexaI18n.t('doc.reading')));
      list.firstChild.dataset.i18n = 'doc.reading';
      try {
        const data = await listDirectory(rel, root);
        const entries = (data.entries || []).filter((entry) =>
          entry.type === 'dir' ? true : /\.(md|markdown|txt)$/i.test(entry.name));
        if (!entries.length) {
          list.replaceChildren(el('div', 'doc-picker-empty', IexaI18n.t('doc.noMarkdown')));
          list.firstChild.dataset.i18n = 'doc.noMarkdown';
          return;
        }
        const fragment = document.createDocumentFragment();
        if (rel !== '.') {
          const up = el('button', 'doc-picker-row');
          up.type = 'button';
          up.appendChild(el('span', 'doc-picker-name', IexaI18n.t('doc.parent')));
          up.firstChild.dataset.i18n = 'doc.parent';
          up.addEventListener('click', () => void render(rel.split('/').slice(0, -1).join('/') || '.'));
          fragment.appendChild(up);
        }
        for (const entry of entries) {
          const row = el('button', 'doc-picker-row');
          row.type = 'button';
          row.dataset.type = entry.type;
          row.appendChild(el('span', 'doc-picker-name', entry.name));
          row.appendChild(el('span', 'doc-picker-meta', entry.type === 'dir'
            ? IexaI18n.t('doc.folder')
            : Math.max(1, Math.round(entry.size / 1024)) + ' KB'));
          if (entry.type === 'dir') row.lastChild.dataset.i18n = 'doc.folder';
          row.addEventListener('click', () => {
            if (entry.type === 'dir') void render(entry.path);
            else { closePicker(); void openFile(entry.path, root); }
          });
          fragment.appendChild(row);
        }
        list.replaceChildren(fragment);
      } catch (error) {
        list.replaceChildren(el('div', 'doc-picker-empty', error.message || String(error)));
      }
    };
    void render(startPath || '.');
  }

  // ---- wiring --------------------------------------------------------------

  function init() {
    if (ready) return;
    if (!build()) return;
    ready = true;

    ui.editor.addEventListener('input', () => {
      if (state.composing) return;
      refreshDirty();
      refreshCounts();
      if (ui.searchInput.value) runSearch(true);
      renderPreview();
      pushSnapshot(false);
      scheduleAutosave();
    });
    // IME: never snapshot or re-render in the middle of a composition.
    ui.editor.addEventListener('compositionstart', () => { state.composing = true; });
    ui.editor.addEventListener('compositionend', () => {
      state.composing = false;
      refreshDirty();
      refreshCounts();
      renderPreview();
      pushSnapshot(true);
      scheduleAutosave();
    });
    ui.editor.addEventListener('keydown', (event) => {
      const mod = event.ctrlKey || event.metaKey;
      if (!mod) return;
      const key = event.key.toLowerCase();
      if (key === 's') { event.preventDefault(); void save({ saveAs: event.shiftKey }); return; }
      if (key === 'z' && !event.shiftKey) { event.preventDefault(); undo(); return; }
      if ((key === 'z' && event.shiftKey) || key === 'y') { event.preventDefault(); redo(); return; }
      if (key === 'f') { event.preventDefault(); ui.searchInput.focus(); ui.searchInput.select(); }
    });
    // Let the browser's own undo stack stay authoritative for Ctrl+Z inside the
    // textarea; the buttons drive ours, which is why we only intercept above.

    document.getElementById('docNewBtn').addEventListener('click', () => void newDocument());
    document.getElementById('docOpenBtn').addEventListener('click', () => {
      const project = typeof projectRoot !== 'undefined' ? projectRoot : null;
      if (!project) { setStatus('error', 'doc.noProject'); return; }
      openPicker('.');
    });
    document.getElementById('docSaveBtn').addEventListener('click', () => void save());
    document.getElementById('docSaveAsBtn').addEventListener('click', () => void save({ saveAs: true }));
    ui.btnUndo.addEventListener('click', undo);
    ui.btnRedo.addEventListener('click', redo);
    ui.btnPrev.addEventListener('click', () => stepSearch(-1));
    ui.btnNext.addEventListener('click', () => stepSearch(1));
    ui.searchInput.addEventListener('input', () => runSearch(true));
    ui.searchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); stepSearch(event.shiftKey ? -1 : 1); }
    });
    ui.btnPreview.addEventListener('click', () => {
      const showing = ui.previewWrap.hidden;
      ui.previewWrap.hidden = !showing;
      ui.editorWrap.hidden = showing;
      ui.btnPreview.setAttribute('aria-pressed', String(showing));
      const label = ui.btnPreview.querySelector('span:last-child');
      label.dataset.i18n = showing ? 'doc.edit' : 'doc.preview';
      label.textContent = IexaI18n.t(label.dataset.i18n);
      if (showing) renderPreview();
      else ui.editor.focus();
    });

    // A first empty document so the view is never blank.
    if (!state.history.length) loadDocument({ text: '', projectRoot: activeProjectRoot() });
    IexaI18n.onLocaleChange(refreshLocale);
  }

  window.IexaDoc = Object.freeze({
    init,
    openFromMessage,
    openFile,
    newDocument,
    save,
    openPicker,
    getState: () => ({ ...state, history: undefined }),
  });
})();
