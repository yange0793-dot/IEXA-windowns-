'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const renderer = path.resolve(__dirname, '../src/renderer');
const source = name => fs.readFileSync(path.join(renderer, 'services', name + '.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const plain = value => JSON.parse(JSON.stringify(value));
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function response(data, status = 200) {
  return { ok: status >= 200 && status < 300, json: async () => data };
}
function windowFixture(t, html) {
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.ResizeObserver = class { observe() {} disconnect() {} };
  w.IexaI18n = { t: key => key, getLocale: () => 'en-US', onLocaleChange() {} };
  w.IexaDialogs = { confirm: async () => true, prompt: async () => null };
  w.API_BASE = '';
  w.uiIcon = () => '';
  w.escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  t.after(() => { w.dispatchEvent(new w.Event('pagehide')); w.close(); });
  return w;
}

function retryFixture(t, hooks = {}) {
  const w = windowFixture(t, '<div id="transcript"><div class="message user" data-message-index="0"></div><div class="message assistant"><button id="retry"></button></div></div>');
  const messages = [
    { role: 'user', content: 'PROMPT_FROM_A', attachments: [{ name: 'a.txt', kind: 'text', text: 'ATTACHMENT_FROM_A' }] },
    { role: 'assistant', content: 'OLD_REPLY_FROM_A' },
  ];
  const requests = [], appended = [], turns = [], errors = [], reloads = [];
  const makeRuntime = () => ({ historyReady: true, isProcessing: false, fragment: w.document.createDocumentFragment() });
  w.currentSessionId = w.visibleSessionId = 'session-A';
  w.sessionViewEpoch = 1;
  w.isProcessing = false;
  w.suppressQueueDrain = false;
  w.sessionRuntimes = new Map([['session-A', makeRuntime()], ['session-B', makeRuntime()]]);
  w.eval(source('UiHelpers'));
  w.fetch = async (url, options) => {
    requests.push({ url, method: options?.method || 'GET', body: options?.body ? JSON.parse(options.body) : undefined });
    if (!options) {
      await hooks.historyFetch?.();
      return { ok: true, json: async () => { await hooks.historyJSON?.(); return { messages }; } };
    }
    assert.equal(url, '/api/sessions/session-A/reset');
    await hooks.resetFetch?.();
    return { ok: true, json: async () => { await hooks.resetJSON?.(); return {}; } };
  };
  // reloadSessionView is production code; the session loader is an async boundary.
  w.switchSession = async id => {
    reloads.push(id);
    w.sessionViewEpoch++;
    w.currentSessionId = w.visibleSessionId = id;
    w.sessionRuntimes.set(id, makeRuntime());
    await hooks.reload?.();
  };
  w.cloneAttachments = value => plain(value);
  w.addMessage = (role, content, attachments) => appended.push({ sessionId: w.currentSessionId, role, content, attachments: plain(attachments) });
  w.runChatTurn = async (prompt, displayText, attachments, opts) => {
    turns.push({ sessionId: w.currentSessionId, prompt, displayText, attachments: plain(attachments), opts: plain(opts) });
  };
  w.addError = error => errors.push(error);
  const button = w.document.getElementById('retry');
  const retry = () => w.retryAssistantMessage(w.document.querySelector('.assistant'), button);
  const select = id => { w.currentSessionId = w.visibleSessionId = id; w.sessionViewEpoch++; };
  return { w, retry, select, button, requests, appended, turns, errors, reloads };
}

test('F06: switching sessions at each retry await never dispatches the old prompt to the new session', async t => {
  for (const boundary of ['historyFetch', 'historyJSON', 'resetFetch', 'resetJSON', 'reload']) {
    await t.test(boundary, async t => {
      const entered = deferred(), release = deferred();
      const f = retryFixture(t, { [boundary]: () => { entered.resolve(); return release.promise; } });
      const pending = f.retry();
      await entered.promise;
      f.select('session-B');
      release.resolve();
      await pending;
      assert.equal(f.requests.some(request => request.url.includes('session-B')), false);
      assert.deepEqual(f.appended, [], 'a cancelled retry must not append into the newly visible transcript');
      assert.deepEqual(f.turns, [], 'a cancelled retry must not start a turn in session B');
      if (boundary.startsWith('history')) assert.equal(f.requests.some(request => request.method === 'POST'), false, 'leaving before reset must preserve session A history');
      assert.deepEqual(f.errors, []);
      assert.equal(f.button.disabled, false);
      assert.equal(f.button.classList.contains('is-retrying'), false);
    });
  }
});

test('F06: switching away and back invalidates the earlier retry before its reset', async t => {
  const entered = deferred(), release = deferred();
  const f = retryFixture(t, { historyJSON: () => { entered.resolve(); return release.promise; } });
  const pending = f.retry();
  await entered.promise;
  f.select('session-B');
  f.select('session-A');
  release.resolve();
  await pending;
  assert.equal(f.requests.some(request => request.method === 'POST'), false);
  assert.deepEqual(f.turns, []);
});

test('F06: switching away and back during reset or reload cannot revive the earlier retry', async t => {
  for (const boundary of ['resetJSON', 'reload']) {
    await t.test(boundary, async t => {
      const entered = deferred(), release = deferred();
      const f = retryFixture(t, { [boundary]: () => { entered.resolve(); return release.promise; } });
      const pending = f.retry();
      await entered.promise;
      f.select('session-B');
      f.select('session-A');
      release.resolve();
      await pending;
      assert.deepEqual(f.appended, []);
      assert.deepEqual(f.turns, []);
    });
  }
});

test('F06: an unchanged session resets and regenerates its own prompt with its attachments exactly once', async t => {
  const f = retryFixture(t);
  await f.retry();
  assert.deepEqual(f.requests.map(request => [request.url, request.method]), [
    ['/api/sessions/session-A', 'GET'], ['/api/sessions/session-A/reset', 'POST'],
  ]);
  assert.deepEqual(f.requests[1].body, { messageIndex: 0, retainSelected: false });
  assert.deepEqual(f.reloads, ['session-A']);
  assert.equal(f.appended.length, 1);
  assert.equal(f.appended[0].sessionId, 'session-A');
  assert.equal(f.turns.length, 1);
  assert.deepEqual(f.turns[0], {
    sessionId: 'session-A', prompt: 'PROMPT_FROM_A', displayText: 'PROMPT_FROM_A',
    attachments: [{ name: 'a.txt', kind: 'text', text: 'ATTACHMENT_FROM_A' }], opts: { fromRetry: true },
  });
  assert.deepEqual(f.errors, []);
});

test('F06: retry does not reset history if another turn starts during its initial read', async t => {
  const entered = deferred(), release = deferred();
  const f = retryFixture(t, { historyFetch: () => { entered.resolve(); return release.promise; } });
  const pending = f.retry();
  await entered.promise;
  f.w.isProcessing = true;
  release.resolve();
  await pending;
  assert.equal(f.requests.some(request => request.method === 'POST'), false);
  assert.deepEqual(f.turns, []);
});

test('F08: untracked files offer single-file stage, retain ?? and never offer restore or unstage', async t => {
  const w = windowFixture(t, '<div id="gitPanel"></div>'), requests = [];
  w.eval(source('FilesPanel') + '\nprojectRoot = "C:/fixtures/project";');
  w.addError = error => assert.fail(error);
  w.fetch = async (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); return response({}); };
  w.renderGitStatus({ available: true, repository: true, files: [
    { path: 'new file.txt', index: '?', workTree: '?' },
    { path: 'tracked.txt', index: ' ', workTree: 'M' },
    { path: 'added.txt', index: 'A', workTree: ' ' },
  ] });
  const rows = w.document.querySelectorAll('.git-file');
  const actions = row => [...row.querySelectorAll('[data-git-action]')].map(button => button.dataset.gitAction);
  assert.deepEqual(actions(rows[0]), ['stage']);
  assert.equal(rows[0].querySelector('.git-file-status').textContent, '??');
  assert.equal(rows[0].querySelector('.git-file-status').classList.contains('is-staged'), false);
  assert.equal(rows[0].dataset.staged, '0');
  assert.deepEqual(actions(rows[1]), ['stage', 'restore']);
  assert.deepEqual(actions(rows[2]), ['unstage']);
  assert.equal(rows[2].dataset.staged, '1');
  rows[0].querySelector('[data-git-action="stage"]').click();
  await tick();
  assert.deepEqual(requests, [{ url: '/api/git/stage', body: { paths: ['new file.txt'] } }]);
});

function ideFixture(t, options = {}) {
  const w = windowFixture(t, '<main id="view-chat" class="view active"><div class="chat-layout"><div id="idePanel"></div></div></main>');
  const project = { id: 'project-a', name: 'Project A', root: 'C:/fixtures/project-a' };
  const disk = new Map([['index.html', { path: 'index.html', content: '<script type="module" src="/src/main.ts"></script>\n', revision: 'original-revision', encoding: 'utf-8' }]]);
  const inspection = options.inspection || { type: 'vite', scripts: [{ name: 'dev', command: 'vite' }, { name: 'serve', command: 'vite --mode test' }] };
  const requests = [], writes = [], confirmations = [];
  let server = { workspaceId: project.id, status: 'stopped', url: '', logs: [], ...options.server };
  const editor = {
    model: null, setModel(model) { this.model = model; }, getModel() { return this.model; },
    saveViewState: () => ({}), restoreViewState() {}, addCommand() {}, layout() {}, focus() {}, dispose() {},
    onDidChangeCursorPosition() {}, onDidChangeCursorSelection() {},
    getPosition: () => ({ lineNumber: 1, column: 1 }), getSelection: () => null,
  };
  w.monaco = {
    Uri: { parse: value => value }, KeyMod: { CtrlCmd: 1 }, KeyCode: { KeyS: 2 },
    editor: { create: () => editor, setTheme() {}, createModel(initial, _language, uri) {
      let value = initial;
      const listeners = new Set();
      return {
        uri, getValue: () => value, getLineCount: () => value.split('\n').length,
        setValue(text) { value = text; listeners.forEach(listener => listener()); },
        onDidChangeContent(listener) { listeners.add(listener); }, dispose() { listeners.clear(); },
      };
    } },
  };
  w.IexaDialogs.confirm = async text => { confirmations.push(text); return options.confirm ? options.confirm(text) : true; };
  const start = async (method, input) => {
    requests.push({ method, ...plain(input) });
    // Native start returns the existing server; switching modes requires restart.
    if (method === 'start' && server.status === 'running') return { ...server };
    server = { workspaceId: project.id, status: 'running', url: 'http://127.0.0.1:12345/', logs: [], ...(input.script ? { script: input.script } : { entryPath: input.entryPath }) };
    return { ...server };
  };
  w.iexaDesktop = { ide: {
    projects: async () => ({ projects: [project] }),
    list: async () => ({ entries: [...disk.values()].map(file => ({ name: file.path, path: file.path, directory: false })) }),
    read: async ({ path: file }) => {
      if (!disk.has(file)) { const error = new Error('ENOENT: file not found'); error.code = 'ENOENT'; throw error; }
      return { ...disk.get(file) };
    },
    write: async input => {
      const previous = disk.get(input.path);
      assert.equal(input.revision, previous.revision, 'save must use the restored disk revision');
      writes.push(plain(input));
      const next = { ...previous, content: input.content, revision: previous.revision + '+' };
      disk.set(input.path, next);
      return { ...next };
    },
    inspect: async () => inspection, status: async () => ({ ...server }),
    start: input => start('start', input), restart: input => start('restart', input),
    context: async () => ({ ok: true }), preview: async () => ({ visible: false }), onEvent: () => () => {},
  } };
  w.eval(source('IDEWorkspace'));
  return { w, api: w.IexaIDE, editor, disk, requests, writes, confirmations };
}

test('F09: opening HTML preview in Vite never silently starts a static server; Run respects the selected script', async t => {
  const f = ideFixture(t);
  await f.api.ready();
  await f.api.openFile('index.html');
  const d = f.w.document;
  d.getElementById('ideScript').value = 'serve';
  d.getElementById('ideViewPreview').click();
  await tick();
  assert.deepEqual(f.requests, [], 'switching the pane must not bypass the development script');
  d.getElementById('ideRun').click();
  await tick();
  assert.deepEqual(f.requests, [{ method: 'start', workspaceId: 'project-a', script: 'serve', confirmed: true }]);
  assert.equal(f.confirmations.length, 1);
  assert.match(f.confirmations[0], /serve: vite --mode test/);
  assert.equal(f.api.snapshot().server.script, 'serve');
  assert.equal(d.getElementById('ideScript').value, 'serve');
});

test('F09: Run with an active Vite index.html starts dev without an entryPath override', async t => {
  const f = ideFixture(t);
  await f.api.ready();
  await f.api.openFile('index.html');
  assert.equal(f.w.document.getElementById('ideScript').value, 'dev');
  f.w.document.getElementById('ideRun').click();
  await tick();
  assert.deepEqual(f.requests, [{ method: 'start', workspaceId: 'project-a', script: 'dev', confirmed: true }]);
});

test('F09: restart replaces an existing static HTML server with the explicitly selected dev server', async t => {
  const f = ideFixture(t, { server: { status: 'running', url: 'http://127.0.0.1:12345/index.html', entryPath: 'index.html' } });
  await f.api.ready();
  await f.api.openFile('index.html');
  f.w.document.getElementById('ideRestart').click();
  await tick();
  assert.deepEqual(f.requests, [{ method: 'restart', workspaceId: 'project-a', script: 'dev', confirmed: true }]);
  assert.equal(f.api.snapshot().server.script, 'dev');
});

test('F09: cancelling script confirmation preserves the stopped server', async t => {
  const f = ideFixture(t, { confirm: () => false });
  await f.api.ready();
  await f.api.openFile('index.html');
  f.w.document.getElementById('ideRun').click();
  await tick();
  assert.equal(f.confirmations.length, 1);
  assert.deepEqual(f.requests, []);
  assert.equal(f.api.snapshot().server.status, 'stopped');
});

test('F09: a project without scripts still previews and restarts its selected HTML file', async t => {
  const f = ideFixture(t, { inspection: { type: 'unknown', scripts: [] } });
  const name = 'pages/selected.htm';
  f.disk.set(name, { path: name, content: '<h1>Selected</h1>', revision: 'selected-revision' });
  await f.api.ready();
  await f.api.openFile(name);
  f.w.document.getElementById('ideViewPreview').click();
  await tick();
  f.w.document.getElementById('ideRestart').click();
  await tick();
  assert.deepEqual(f.requests, [
    { method: 'start', workspaceId: 'project-a', entryPath: name },
    { method: 'restart', workspaceId: 'project-a', entryPath: name },
  ]);
  assert.deepEqual(f.confirmations, []);
});

test('F10: identical revision restoration clears missing, preserves drafts and permits saving', async t => {
  for (const dirty of [false, true]) {
    await t.test(dirty ? 'dirty buffer' : 'clean buffer', async t => {
      const f = ideFixture(t);
      await f.api.ready();
      await f.api.openFile('index.html');
      const original = { ...f.disk.get('index.html') }, model = f.editor.model, d = f.w.document;
      if (dirty) model.setValue('LOCAL_DRAFT_BEFORE_DELETE');
      f.disk.delete('index.html');
      await f.api.refresh();
      assert.equal(d.getElementById('ideConflict').hidden, false);
      assert.equal(d.getElementById('ideReloadDisk').hidden, true);
      f.disk.set('index.html', original);
      await f.api.refresh();
      assert.equal(d.getElementById('ideConflict').hidden, true, 'a successful same-revision read must clear missing');
      assert.equal(f.editor.model, model);
      assert.equal(model.getValue(), dirty ? 'LOCAL_DRAFT_BEFORE_DELETE' : original.content);
      assert.equal(f.api.hasUnsavedChanges(), dirty);
      if (!dirty) model.setValue('LOCAL_EDIT_AFTER_RESTORE');
      const content = model.getValue();
      await f.api.save();
      assert.deepEqual(f.writes, [{ workspaceId: 'project-a', path: 'index.html', content, revision: original.revision }]);
      assert.equal(f.disk.get('index.html').content, content);
      assert.equal(f.api.hasUnsavedChanges(), false);
    });
  }
});

test('F10: restoring changed bytes clears missing but keeps a real dirty-buffer conflict resolvable', async t => {
  const f = ideFixture(t);
  await f.api.ready();
  await f.api.openFile('index.html');
  f.editor.model.setValue('KEEP_LOCAL_DRAFT');
  f.disk.delete('index.html');
  await f.api.refresh();
  f.disk.set('index.html', { path: 'index.html', content: 'EXTERNAL_RESTORED_EDIT', revision: 'external-revision' });
  await f.api.refresh();
  const d = f.w.document;
  assert.equal(d.getElementById('ideConflict').hidden, false);
  assert.equal(d.getElementById('ideReloadDisk').hidden, false);
  assert.equal(d.getElementById('ideKeepEdits').hidden, false);
  await f.api.save();
  assert.deepEqual(f.writes, []);
  d.getElementById('ideKeepEdits').click();
  await tick();
  await f.api.save();
  assert.equal(f.writes[0].revision, 'external-revision');
  assert.equal(f.disk.get('index.html').content, 'KEEP_LOCAL_DRAFT');
});
