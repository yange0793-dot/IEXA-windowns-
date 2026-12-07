'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const Module = require('node:module');
const { JSDOM } = require('jsdom');
const installI18n = require('./helpers/install-i18n');
const sourceRoot = path.resolve(__dirname, '..');
const renderer = path.join(sourceRoot, 'src/renderer');
const tick = () => new Promise(resolve => setImmediate(resolve));
const revision = text => crypto.createHash('sha256').update(text).digest('hex');
const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

// Workers can exercise the exact TS input without writing shared dist. The
// final integrated run uses dist normally, after main's single shared build.
const sourceModules = new Map();
function loadSource(file) {
  if (sourceModules.has(file)) return sourceModules.get(file).exports;
  const ts = require('typescript');
  const instance = new Module(file, module);
  sourceModules.set(file, instance);
  instance.filename = file;
  instance.paths = Module._nodeModulePaths(path.dirname(file));
  const nativeRequire = Module.createRequire(file);
  instance.require = id => {
    const candidate = path.resolve(path.dirname(file), id) + '.ts';
    return id.startsWith('.') && fs.existsSync(candidate) ? loadSource(candidate) : nativeRequire(id);
  };
  const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    fileName: file, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  });
  instance._compile(compiled.outputText, file);
  instance.loaded = true;
  return instance.exports;
}
const { handleFileRoute } = process.env.IEXA_DOCUMENT_SOURCE === '1'
  ? loadSource(path.join(sourceRoot, 'src/main/api/FileRoutes.ts'))
  : require('../dist/main/api/FileRoutes');

async function filesFixture(t, options = {}) {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-document-regression-')));
  const a = path.join(directory, 'project-a'), b = path.join(directory, 'project-b'), other = path.join(directory, 'unauthorized');
  for (const root of [a, b, other]) fs.mkdirSync(root);
  let active = a, authorized = [a, b];
  const context = {
    workspaceDir: directory, getProjectRoot: () => active,
    sessionProjectRoots: () => [a, b, other], artifacts: new Map(),
    ...(options.currentOnly ? {} : { authorizedProjectRoots: () => authorized }),
  };
  const server = http.createServer((req, res) => {
    handleFileRoute(req, res, new URL(req.url, 'http://localhost'), context).then(handled => {
      if (!handled) { res.writeHead(404); res.end(); }
    }).catch(error => { res.writeHead(500); res.end(JSON.stringify({ error: error.message })); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (url, init) => fetch(origin + url, init);
  return {
    a, b, other, context, request,
    switchRoot: root => { active = root; },
    authorize: roots => { authorized = roots; },
    read: (file, root = a, edit = true) => request('/api/fs/read?' + new URLSearchParams({ path: file, projectRoot: root, ...(edit ? { mode: 'edit' } : {}) })),
    write: (body, root = a) => request('/api/fs/write', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'edit', projectRoot: root, ...body }) }),
  };
}

function documentFixture(t, root = '/document-project') {
  const dom = new JSDOM('<main id="view-doc"></main>', { url: 'http://document.invalid/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  installI18n(w);
  w.IexaI18n.setLocale('zh-CN');
  w.API_BASE = '';
  w.projectRoot = root;
  w.currentSessionId = 'session-a';
  w.uiIcon = () => '';
  w.IexaDialogs = { confirm: async () => true, prompt: async () => 'new.md' };
  // Controlled debounce tasks let the tests expire an autosave while a write
  // is pending, then verify the subsequent save rather than waiting on clocks.
  let timerId = 0;
  const timers = new Map();
  w.setTimeout = (callback, delay) => { const id = ++timerId; timers.set(id, { callback, delay }); return id; };
  w.clearTimeout = id => timers.delete(id);
  w.eval(fs.readFileSync(path.join(renderer, 'services/DocumentEditor.js'), 'utf8'));
  w.IexaDoc.init();
  t.after(() => w.close());
  const editor = w.document.getElementById('docEditor');
  return {
    w, editor, api: w.IexaDoc, timers,
    type(text) { editor.value = text; editor.dispatchEvent(new w.Event('input', { bubbles: true })); },
    async autosave() {
      const entries = [...timers].filter(([, task]) => task.delay === 1200);
      for (const [id, task] of entries) { timers.delete(id); task.callback(); }
      await tick();
    },
  };
}

function mockFile(content, file = 'note.md', root = '/document-project') {
  return { projectRoot: root, path: file, name: file.split('/').pop(), content, truncated: false, revision: revision(content), mtimeMs: 100 };
}
function writeResult(body) {
  return { ok: true, projectRoot: body.projectRoot, path: body.path, name: body.path.split('/').pop(), revision: revision(body.content), mtimeMs: 200 };
}

test('F01: editor reads and writes the complete long UTF-8 file; preview remains bounded', async t => {
  const files = await filesFixture(t), f = documentFixture(t, files.a);
  f.w.fetch = files.request;
  for (const [name, original] of [
    ['long.md', 'A'.repeat(90000) + '\nTAIL_MUST_SURVIVE\n'],
    ['large.md', '文字'.repeat(130000) + '\nLARGE_TAIL\n'],
    ['bom.md', '\ufeff# UTF-8 BOM\n'],
  ]) {
    fs.writeFileSync(path.join(files.a, name), original);
    await f.api.openFile(name);
    assert.equal(f.editor.value, original);
    f.type(original + 'EDIT');
    await f.api.save();
    assert.equal(f.api.getState().dirty, false, f.api.getState().status.text);
    assert.equal(fs.readFileSync(path.join(files.a, name), 'utf8'), original + 'EDIT');
    await f.api.openFile(name);
    assert.equal(f.editor.value, original + 'EDIT');
  }
  const preview = await (await files.read('long.md', files.a, false)).json();
  assert.equal(preview.truncated, true);
  assert.ok(preview.content.length < 81000);
  assert.equal(preview.content.includes('TAIL_MUST_SURVIVE'), false);
  assert.equal((await files.read('large.md', files.a, false)).status, 400);
});

test('F01: the full 2 MiB write/read limit agrees, including JSON escaping', async t => {
  const files = await filesFixture(t);
  const text = '\u0001'.repeat(2 * 1024 * 1024);
  const saved = await files.write({ path: 'limit.md', content: text, expectedRevision: null });
  assert.equal(saved.status, 200, await saved.text());
  const loaded = await files.read('limit.md');
  assert.equal(loaded.status, 200);
  assert.equal((await loaded.json()).content, text);
  const tooLarge = text + 'x';
  assert.equal((await files.write({ path: 'oversize.md', content: tooLarge, expectedRevision: null })).status, 400);
  fs.writeFileSync(path.join(files.a, 'oversize.md'), tooLarge);
  assert.equal((await files.read('oversize.md')).status, 400);
});

test('F01: binary/invalid UTF-8 and incomplete edit responses never replace the current buffer', async t => {
  const files = await filesFixture(t), f = documentFixture(t, files.a);
  f.w.fetch = files.request;
  fs.writeFileSync(path.join(files.a, 'binary.md'), Buffer.concat([Buffer.alloc(9000, 65), Buffer.from([0])]));
  fs.writeFileSync(path.join(files.a, 'invalid.md'), Buffer.from([0xff, 0x41]));
  f.type('KEEP DRAFT');
  for (const file of ['binary.md', 'invalid.md']) {
    await f.api.openFile(file);
    assert.equal(f.editor.value, 'KEEP DRAFT');
    assert.equal(f.api.getState().status.tone, 'error');
  }
  f.w.fetch = async () => response({ ...mockFile('partial', 'note.md', files.a), truncated: true });
  await f.api.openFile('note.md');
  assert.equal(f.editor.value, 'KEEP DRAFT');
  assert.equal((await files.write({ path: 'binary.md', content: 'x\u0000y', expectedRevision: null })).status, 400);
});

test('F02: manual save, autosave, save-as and picker stay bound to their authorized project', async t => {
  const files = await filesFixture(t), f = documentFixture(t, files.a);
  const targetA = path.join(files.a, 'note.md'), targetB = path.join(files.b, 'note.md');
  fs.writeFileSync(targetA, 'A'); fs.writeFileSync(targetB, 'B');
  f.w.fetch = files.request;
  await f.api.openFile('note.md');
  f.type('A autosaved');
  files.switchRoot(files.b); f.w.projectRoot = files.b;
  await f.autosave();
  // Wait for the real HTTP save, rather than treating a timer firing as a save.
  for (let i = 0; i < 100 && f.api.getState().saving; i++) await tick();
  assert.equal(fs.readFileSync(targetA, 'utf8'), 'A autosaved');
  assert.equal(fs.readFileSync(targetB, 'utf8'), 'B');
  f.type('A manual'); await f.api.save();
  assert.equal(fs.readFileSync(targetA, 'utf8'), 'A manual');
  f.w.IexaDialogs.prompt = async () => 'copy.md';
  await f.api.save({ saveAs: true });
  assert.equal(fs.readFileSync(path.join(files.a, 'copy.md'), 'utf8'), 'A manual');
  assert.equal(fs.existsSync(path.join(files.b, 'copy.md')), false);
  assert.equal(f.api.getState().projectRoot, files.a);

  const listed = deferred();
  f.w.projectRoot = files.a;
  f.w.fetch = async (url, init) => {
    const result = await files.request(url, init);
    if (url.includes('/api/fs/list')) listed.resolve();
    return result;
  };
  f.api.openPicker('.');
  await listed.promise; await tick(); await tick();
  f.w.projectRoot = files.b;
  const row = [...f.w.document.querySelectorAll('.doc-picker-row')].find(node => node.querySelector('.doc-picker-name').textContent === 'note.md');
  assert.ok(row);
  row.click();
  for (let i = 0; i < 100 && f.api.getState().path !== 'note.md'; i++) await tick();
  assert.equal(f.api.getState().projectRoot, files.a);
  assert.equal(f.editor.value, 'A manual');
});

test('F02: arbitrary/session-only roots, traversal, private paths and changed roots are refused', async t => {
  const files = await filesFixture(t);
  fs.writeFileSync(path.join(files.other, 'secret.md'), 'UNCHANGED');
  const payload = { path: 'secret.md', content: 'NO', expectedRevision: null };
  assert.equal((await files.read('secret.md', files.other)).status, 403);
  assert.equal((await files.write(payload, files.other)).status, 403);
  assert.equal((await files.request('/api/fs/list?' + new URLSearchParams({ projectRoot: files.other }))).status, 403);
  assert.equal((await files.write({ ...payload, path: '../unauthorized/secret.md' })).status, 400);
  assert.equal((await files.write({ ...payload, path: '.env' })).status, 403);
  assert.equal((await files.write({ ...payload, path: '.iexa-private' })).status, 400);
  fs.symlinkSync(files.other, path.join(files.a, 'outside'), 'dir');
  assert.equal((await files.write({ ...payload, path: 'outside/secret.md' })).status, 400);
  fs.renameSync(files.b, files.b + '-old');
  fs.symlinkSync(files.other, files.b, 'dir');
  assert.equal((await files.write(payload, files.b)).status, 403);
  assert.equal(fs.readFileSync(path.join(files.other, 'secret.md'), 'utf8'), 'UNCHANGED');
});

test('F02: missing/revoked cross-project authorization fails visibly and keeps the draft', async t => {
  const files = await filesFixture(t, { currentOnly: true }), f = documentFixture(t, files.a);
  fs.writeFileSync(path.join(files.a, 'note.md'), 'A'); fs.writeFileSync(path.join(files.b, 'note.md'), 'B');
  f.w.fetch = files.request;
  await f.api.openFile('note.md');
  files.switchRoot(files.b); f.w.projectRoot = files.b;
  f.type('A draft'); await f.api.save();
  assert.equal(f.api.getState().status.tone, 'error');
  assert.equal(f.api.getState().dirty, true);
  assert.equal(f.api.getState().projectRoot, files.a);
  assert.equal(f.editor.value, 'A draft');
  assert.equal(fs.readFileSync(path.join(files.a, 'note.md'), 'utf8'), 'A');
  assert.equal(fs.readFileSync(path.join(files.b, 'note.md'), 'utf8'), 'B');
  files.switchRoot(files.a); await f.api.save();
  assert.equal(fs.readFileSync(path.join(files.a, 'note.md'), 'utf8'), 'A draft');
});

test('F02: revoking a previously authorized project blocks further writes to the bound root', async t => {
  const files = await filesFixture(t), f = documentFixture(t, files.a);
  fs.writeFileSync(path.join(files.a, 'note.md'), 'ORIGINAL');
  f.w.fetch = files.request;
  await f.api.openFile('note.md');
  files.switchRoot(files.b); files.authorize([files.b]); f.w.projectRoot = files.b;
  f.type('KEEP REVOKED DRAFT'); await f.api.save();
  assert.equal(f.api.getState().status.tone, 'error');
  assert.equal(f.api.getState().dirty, true);
  assert.equal(f.editor.value, 'KEEP REVOKED DRAFT');
  assert.equal(fs.readFileSync(path.join(files.a, 'note.md'), 'utf8'), 'ORIGINAL');
});

test('F03: first save detects an external edit even with identical mtime', async t => {
  const files = await filesFixture(t), f = documentFixture(t, files.a);
  const file = path.join(files.a, 'note.md');
  fs.writeFileSync(file, 'original');
  const sent = [];
  f.w.fetch = (url, init) => { if (init?.body) sent.push(JSON.parse(init.body)); return files.request(url, init); };
  await f.api.openFile('note.md');
  assert.equal(f.api.getState().revision, revision('original'));
  assert.ok(f.api.getState().mtimeMs > 0);
  const stat = fs.statSync(file);
  fs.writeFileSync(file, 'EXTERNAL'); fs.utimesSync(file, stat.atime, stat.mtime);
  f.type('LOCAL'); await f.api.save();
  assert.equal(sent[0].expectedRevision, revision('original'));
  assert.equal(f.api.getState().status.tone, 'error');
  assert.equal(f.api.getState().dirty, true);
  assert.equal(f.editor.value, 'LOCAL');
  assert.equal(fs.readFileSync(file, 'utf8'), 'EXTERNAL');
});

test('F03: missing revision never permits replacement; null is create-only and deletion conflicts', async t => {
  const files = await filesFixture(t);
  fs.writeFileSync(path.join(files.a, 'note.md'), 'KEEP');
  assert.equal((await files.write({ path: 'note.md', content: 'NO' })).status, 400);
  assert.equal((await files.write({ path: 'note.md', content: 'NO', expectedRevision: null })).status, 409);
  assert.equal((await files.write({ path: 'note.md', content: 'NO', expectedRevision: 'invalid' })).status, 400);
  const initial = await (await files.read('note.md')).json();
  const write = content => files.write({ path: 'note.md', content, expectedRevision: initial.revision });
  const concurrent = await Promise.all([write('FIRST'), write('SECOND')]);
  assert.deepEqual(concurrent.map(result => result.status).sort(), [200, 409]);
  const current = await (await files.read('note.md')).json();
  fs.unlinkSync(path.join(files.a, 'note.md'));
  assert.equal((await files.write({ path: 'note.md', content: 'NO', expectedRevision: current.revision })).status, 409);
  assert.equal(fs.existsSync(path.join(files.a, 'note.md')), false);
  const legacy = body => files.request('/api/fs/write', { method: 'POST', body: JSON.stringify(body) });
  assert.equal((await legacy({ path: 'legacy.md', content: 'CREATE' })).status, 200);
  const mtime = Math.round(fs.statSync(path.join(files.a, 'legacy.md')).mtimeMs);
  assert.equal((await legacy({ path: 'legacy.md', content: 'NO', expectedMtimeMs: 0 })).status, 409);
  assert.equal((await legacy({ path: 'legacy.md', content: 'UPDATE', expectedMtimeMs: mtime })).status, 200);
});

test('F04: delayed save acknowledges only its snapshot and schedules newer edits with the new revision', async t => {
  const f = documentFixture(t), gate = deferred(), sent = [];
  f.w.fetch = async (url, init) => {
    if (!init) return response(mockFile('original'));
    const body = JSON.parse(init.body); sent.push(body);
    if (sent.length === 1) await gate.promise;
    return response(writeResult(body));
  };
  await f.api.openFile('note.md');
  f.type('SENT'); const saving = f.api.save();
  assert.equal(sent[0].content, 'SENT');
  f.type('NEWER');
  await f.autosave();
  assert.equal(sent.length, 1, 'an expired debounce cannot start a parallel save');
  gate.resolve(); await saving;
  assert.equal(f.api.getState().savedText, 'SENT');
  assert.equal(f.api.getState().dirty, true);
  assert.equal(f.w.document.getElementById('docSaveBtn').disabled, false);
  await f.autosave();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].content, 'NEWER');
  assert.equal(sent[1].expectedRevision, revision('SENT'));
  assert.equal(f.api.getState().dirty, false);
});

test('F04/F05: an old save response cannot replace a new document or unlock its pending save', async t => {
  const f = documentFixture(t), a = deferred(), b = deferred(), requests = [];
  f.w.fetch = async (url, init) => {
    if (!init) return response(mockFile('original'));
    const body = JSON.parse(init.body); requests.push(body);
    await (body.path === 'note.md' ? a.promise : b.promise);
    return response(writeResult(body));
  };
  await f.api.openFile('note.md'); f.type('OLD SENT');
  const oldSave = f.api.save();
  await f.api.newDocument(); f.type('NEW DRAFT');
  const newSave = f.api.save(); await tick();
  assert.equal(requests.length, 2);
  a.resolve(); await oldSave;
  assert.equal(f.api.getState().path, '');
  assert.equal(f.api.getState().revision, null);
  assert.equal(f.api.getState().saving, true);
  assert.equal(f.editor.value, 'NEW DRAFT');
  b.resolve(); await newSave;
  assert.equal(f.api.getState().path, 'new.md');
  assert.equal(f.api.getState().savedText, 'NEW DRAFT');
});

test('F04: cancelling or completing a stale save-path prompt cannot write a replacement document', async t => {
  const f = documentFixture(t), prompt = deferred(), sent = [];
  f.type('ORIGINAL');
  f.w.IexaDialogs.prompt = () => prompt.promise;
  f.w.fetch = async (url, init) => { sent.push(init); return response({}); };
  const saving = f.api.save();
  await f.api.newDocument(); f.type('REPLACEMENT');
  prompt.resolve('old.md'); await saving;
  assert.equal(sent.length, 0);
  assert.equal(f.editor.value, 'REPLACEMENT');
  f.w.IexaDialogs.prompt = async () => null;
  await f.api.save();
  assert.equal(sent.length, 0);
  assert.equal(f.api.getState().dirty, true);
});

test('F05: new, file-open, picker and reply-copy all honor the same discard cancellation', async t => {
  const f = documentFixture(t);
  const read = deferred();
  f.w.fetch = async url => {
    if (url.includes('/api/fs/list')) return response({ root: '/document-project', entries: [{ type: 'file', path: 'note.md', name: 'note.md', size: 5 }] });
    read.resolve(); return response(mockFile('FROM DISK'));
  };
  f.type('UNSAVED DRAFT');
  const initial = f.api.getState();
  let confirmations = 0;
  f.w.IexaDialogs.confirm = async () => { confirmations++; return false; };
  const message = f.w.document.createElement('div'); message._assistantText = 'FROM MESSAGE';
  await f.api.newDocument();
  await f.api.openFile('note.md');
  await f.api.openFromMessage(message);
  f.api.openPicker('.'); await tick();
  f.w.document.querySelector('.doc-picker-row').click();
  await read.promise; await tick(); await tick();
  assert.equal(confirmations, 4);
  assert.equal(f.editor.value, 'UNSAVED DRAFT');
  assert.equal(f.api.getState().documentId, initial.documentId);
  assert.equal(f.api.getState().historyIndex, initial.historyIndex);
  assert.equal(f.api.getState().savedText, '');
  assert.equal(f.api.getState().dirty, true);
  f.w.document.getElementById('docUndoBtn').click();
  assert.equal(f.editor.value, '');
  f.w.document.getElementById('docRedoBtn').click();
  assert.equal(f.editor.value, 'UNSAVED DRAFT');
});

test('F05: failed save and failed open retain the buffer, and late opens cannot overwrite a newer choice', async t => {
  const f = documentFixture(t), slow = deferred();
  f.w.fetch = async (url, init) => {
    if (init) return response({ error: 'WRITE FAILED' }, 500);
    const file = new URL(url, 'http://fixture').searchParams.get('path');
    if (file === 'bad.md') return response({ error: 'READ FAILED' }, 500);
    if (file === 'slow.md') await slow.promise;
    return response(mockFile(file, file));
  };
  f.type('KEEP'); await f.api.save();
  assert.equal(f.api.getState().dirty, true);
  await f.api.openFile('bad.md');
  assert.equal(f.editor.value, 'KEEP');
  const opening = f.api.openFile('slow.md');
  await f.api.openFile('fast.md');
  slow.resolve(); await opening;
  assert.equal(f.editor.value, 'fast.md');
  assert.equal(f.api.getState().path, 'fast.md');
});

test('F05: edits made while discard confirmation is pending remain intact', async t => {
  const f = documentFixture(t), confirmation = deferred();
  f.type('FIRST DRAFT');
  f.w.IexaDialogs.confirm = () => confirmation.promise;
  const replacing = f.api.newDocument();
  f.type('NEWER DRAFT');
  confirmation.resolve(true); await replacing;
  assert.equal(f.editor.value, 'NEWER DRAFT');
  assert.equal(f.api.getState().dirty, true);
});

test('F04/F05: reverting to the old baseline during a save still protects the pending document', async t => {
  const f = documentFixture(t), gate = deferred();
  f.w.fetch = async (url, init) => {
    if (!init) return response(mockFile('ORIGINAL'));
    const body = JSON.parse(init.body); await gate.promise;
    return response(writeResult(body));
  };
  await f.api.openFile('note.md'); f.type('SENT');
  const saving = f.api.save(); f.type('ORIGINAL');
  let confirmations = 0;
  f.w.IexaDialogs.confirm = async () => { confirmations++; return false; };
  await f.api.newDocument();
  assert.equal(confirmations, 1);
  assert.equal(f.editor.value, 'ORIGINAL');
  assert.equal(f.api.getState().path, 'note.md');
  gate.resolve(); await saving;
  assert.equal(f.api.getState().dirty, true, 'the in-flight snapshot differs from the reverted buffer');
});

test('F07: live multi-character search keeps focus and body caret; explicit navigation selects matches', t => {
  const f = documentFixture(t);
  f.type('alpha beta alpha');
  const input = f.w.document.getElementById('docSearchInput');
  input.focus();
  for (const value of ['a', 'al', 'alp', 'alph', 'alpha']) {
    input.value = value; input.dispatchEvent(new f.w.Event('input', { bubbles: true }));
    assert.equal(f.w.document.activeElement, input);
    assert.equal(f.editor.value, 'alpha beta alpha');
  }
  assert.equal(f.w.document.getElementById('docSearchCount').textContent, '1/2');
  input.dispatchEvent(new f.w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.equal(f.w.document.activeElement, f.editor);
  assert.equal(f.editor.selectionStart, 11);
  assert.equal(f.editor.value.slice(f.editor.selectionStart, f.editor.selectionEnd), 'alpha');
  f.type('alpha beta alpha!'); f.editor.setSelectionRange(17, 17);
  f.editor.dispatchEvent(new f.w.Event('input', { bubbles: true }));
  assert.equal(f.editor.selectionStart, 17);
  assert.equal(f.editor.selectionEnd, 17);
});

test('F12: reply copies use full message source, then every exact segment in order, then session source', async t => {
  const f = documentFixture(t);
  const message = f.w.document.createElement('div');
  message.innerHTML = '<div class="message-content"></div><div class="tool-steps"></div><div class="message-content"></div>';
  message.dataset.messageIndex = '1';
  const segments = message.querySelectorAll('.message-content');
  segments[0]._markdownSource = 'PREAMBLE\n\n'; segments[1]._markdownSource = 'FINAL_ANSWER';
  message._assistantText = '# COMPLETE\n\nFINAL ANSWER';
  let fetches = 0;
  f.w.fetch = async () => { fetches++; return response({ messages: [{ role: 'user', content: 'question' }, { role: 'assistant', content: 'SESSION FULL SOURCE' }] }); };
  await f.api.openFromMessage(message);
  assert.equal(f.editor.value, message._assistantText);
  assert.equal(fetches, 0);
  delete message._assistantText;
  await f.api.openFromMessage(message);
  assert.equal(f.editor.value, 'PREAMBLE\n\nFINAL_ANSWER');
  assert.equal(fetches, 0);
  delete segments[1]._markdownSource;
  await f.api.openFromMessage(message);
  assert.equal(f.editor.value, 'SESSION FULL SOURCE');
  assert.equal(fetches, 1);
  assert.equal(segments[0]._markdownSource, 'PREAMBLE\n\n');
});

test('F14: mounted controls, search, status and accessibility labels refresh without replacing editor/history', async t => {
  const f = documentFixture(t);
  f.type('KEEP DRAFT'); f.editor.focus(); f.editor.setSelectionRange(3, 3);
  const before = f.api.getState();
  f.w.IexaI18n.setLocale('en-US'); f.api.init();
  const d = f.w.document;
  assert.equal(d.getElementById('docSaveBtn').textContent, 'Save');
  assert.equal(d.getElementById('docNewBtn').textContent, 'New');
  assert.equal(d.getElementById('docSearchInput').placeholder, 'Search in the document');
  assert.equal(d.getElementById('docSearchInput').getAttribute('aria-label'), 'Search in the document');
  assert.equal(d.getElementById('docUndoBtn').title, 'Undo (Ctrl+Z)');
  assert.equal(f.editor.getAttribute('aria-label'), 'Document body');
  assert.equal(d.getElementById('docPreview').getAttribute('aria-label'), 'Document preview');
  assert.equal(d.getElementById('docStatus').textContent, 'New document, not saved yet');
  assert.match(d.querySelector('.doc-counts').textContent, /characters/);
  assert.equal(d.getElementById('docTitle').textContent, '\u2022 Untitled document');
  assert.equal(d.getElementById('docEditor'), f.editor);
  assert.equal(d.activeElement, f.editor);
  assert.equal(f.editor.selectionStart, 3);
  assert.equal(f.api.getState().documentId, before.documentId);
  assert.equal(f.api.getState().historyIndex, before.historyIndex);
  assert.equal(f.api.getState().dirty, true);
  d.getElementById('docUndoBtn').click(); assert.equal(f.editor.value, '');
  d.getElementById('docRedoBtn').click(); assert.equal(f.editor.value, 'KEEP DRAFT');
  d.getElementById('docPreviewBtn').click();
  assert.equal(d.getElementById('docPreviewBtn').textContent, f.w.IexaI18n.t('doc.preview'));
  d.getElementById('docPreviewBtn').click();
  f.w.IexaI18n.setLocale('ja-JP');
  assert.equal(d.getElementById('docPreviewBtn').textContent, f.w.IexaI18n.t('doc.edit'));
  const input = d.getElementById('docSearchInput'); input.focus(); input.value = 'absent';
  input.dispatchEvent(new f.w.Event('input', { bubbles: true }));
  f.w.IexaI18n.setLocale('en-US');
  assert.equal(d.getElementById('docSearchCount').textContent, 'No matches');
  assert.equal(d.activeElement, input);
});
