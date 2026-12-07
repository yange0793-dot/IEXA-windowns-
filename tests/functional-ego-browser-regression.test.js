'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const ts = require('typescript');
const { EgoBrowser, egoWebUrl } = require('../dist/main/tools/EgoBrowser');
const { ToolRuntime } = require('../dist/main/runtime/ToolRuntime');
const { makeAgentTools } = require('../dist/main/tools/ToolDefinitions');
const { ToolRegistry } = require('../dist/main/runtime/ToolRegistry');
const { compactToolResultForContext } = require('../dist/main/agent/AgentLoop');
const { LoopDetector } = require('../dist/main/runtime/LoopDetector');
const entry = ts.createSourceFile('electron-entry.js', fs.readFileSync(path.join(__dirname, '../electron-entry.js'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function statement(predicate) {
  let result;
  function visit(node) { if (predicate(node)) result = node; ts.forEachChild(node, visit); }
  visit(entry);
  assert.ok(result);
  return result.getText(entry);
}
const ipc = statement(node => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
  && node.expression.expression.getText(entry) === 'ipcMain.handle' && node.expression.arguments[0]?.text === 'iexa:open-external');
const popup = statement(node => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
  && node.expression.expression.getText(entry) === 'mainWindow.webContents.setWindowOpenHandler');

test('Ego URLs reject executable schemes, credentials and malformed input before dispatch', async () => {
  assert.equal(egoWebUrl('https://example.com/a?x=1'), 'https://example.com/a?x=1');
  const browser = new EgoBrowser(os.tmpdir(), '/missing-ego-cli-fixture');
  for (const url of ['javascript:alert(1)', 'file:///tmp/fixture', 'mailto:test@example.com', 'https://user:pass@example.com', 'bad url', '', null]) {
    assert.throws(() => egoWebUrl(url));
    const result = await browser.execute({ action: 'navigate', url });
    assert.equal(result.success, false);
    assert.doesNotMatch(result.output, /ENOENT/, 'invalid URL must not invoke a process');
  }
});

test('Ego CLI absence and cancellation are explicit failures', async () => {
  const browser = new EgoBrowser(os.tmpdir(), '/missing-ego-cli-fixture');
  const missing = await browser.execute({ action: 'pages' });
  assert.equal(missing.success, false);
  assert.equal(missing.metadata.backend, 'ego-lite');
  assert.match(missing.output, /Ego Lite.*ENOENT/);
  const controller = new AbortController(); controller.abort();
  const cancelled = await browser.execute({ action: 'pages' }, controller.signal);
  assert.equal(cancelled.success, false);
  assert.equal(cancelled.cancelled, true);
  assert.match(cancelled.output, /before dispatch/);
});

test('official CLI console output is accepted from stderr on successful exit', async t => {
  t.mock.method(require('node:child_process'), 'execFile', (_command, args, _options, callback) => {
    assert.equal(args[0], 'nodejs');
    const child = new EventEmitter();
    queueMicrotask(() => { callback(null, '', 'IEXA_EGO_RESULT={"backend":"ego-lite","taskSpaceId":11,"pages":[]}\n'); child.emit('close', 0); });
    return child;
  });
  const result = await new EgoBrowser(os.tmpdir()).execute({ action: 'pages' });
  assert.equal(result.success, true, result.output);
  assert.equal(JSON.parse(result.output).taskSpaceId, 11);
});

test('cancellation waits for the actual CLI process to finish cleanup', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-ego-cancel-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const ready = path.join(directory, 'ready'), stopped = path.join(directory, 'stopped'), cli = path.join(directory, 'ego-fixture');
  fs.writeFileSync(cli, '#!' + process.execPath + '\n' + `const fs = require('node:fs'); process.on('SIGTERM', () => setTimeout(() => { fs.writeFileSync(${JSON.stringify(stopped)}, 'stopped'); process.exit(0); }, 150)); fs.writeFileSync(${JSON.stringify(ready)}, 'ready'); setInterval(() => {}, 1000);`, { mode: 0o755 });
  const controller = new AbortController();
  const pending = new EgoBrowser(directory, cli).execute({ action: 'pages' }, controller.signal);
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(ready) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(fs.existsSync(ready));
  controller.abort();
  const result = await pending;
  assert.equal(result.cancelled, true);
  assert.equal(fs.existsSync(stopped), true, 'queue must remain held until the CLI close event');
});

test('long semantic snapshots remain intact in model context', () => {
  const output = JSON.stringify({ page: 'p1', snapshot: '@1 heading\n' + 'page evidence\n'.repeat(2000) + '@222 button "Save"' });
  assert.equal(compactToolResultForContext(output, 'browser_control'), output);
});

test('changing screenshots carry image hashes into loop progress', async t => {
  let image = 0;
  t.mock.method(require('node:child_process'), 'execFile', (_command, _args, _options, callback) => {
    const child = new EventEmitter();
    queueMicrotask(() => {
      callback(null, '', 'IEXA_EGO_RESULT=' + JSON.stringify({ backend: 'ego-lite', png: Buffer.from('frame-' + image++).toString('base64') }));
      child.emit('close', 0);
    });
    return child;
  });
  const detector = new LoopDetector(), browser = new EgoBrowser(os.tmpdir());
  const hashes = [];
  for (let index = 0; index < 4; index++) {
    const result = await browser.execute({ action: 'screenshot' });
    assert.equal(result.success, true);
    hashes.push(JSON.parse(result.output).imageSha256);
    assert.doesNotThrow(() => detector.record('browser_control', { action: 'screenshot' }, result));
  }
  assert.equal(new Set(hashes).size, 4);
});

test('new pages cannot be requested through an observation action', async () => {
  const result = await new EgoBrowser(os.tmpdir(), '/missing-ego-cli-fixture').execute({ action: 'snapshot', new_page: true });
  assert.equal(result.success, false);
  assert.match(result.output, /only supported for navigate/);
});

test('POSIX absolute HTML paths retain their leading slash in preview routes', () => {
  const text = fs.readFileSync(path.join(__dirname, '../src/renderer/services/HtmlPreview.js'), 'utf8');
  const tree = ts.createSourceFile('HtmlPreview.js', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const declaration = tree.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'htmlPreviewEncodedPath');
  const context = vm.createContext({});
  vm.runInContext(declaration.getText(tree), context);
  assert.equal(vm.runInContext('htmlPreviewEncodedPath("/Users/example/hello world.html")', context), '%2FUsers/example/hello%20world.html');
  assert.equal(vm.runInContext('htmlPreviewEncodedPath("project/page.html")', context), 'project/page.html');
});

test('default browser schema needs no endpoint and custom CDP remains usable', () => {
  const definitions = makeAgentTools();
  const browser = definitions.find(tool => tool.name === 'browser_control');
  assert.match(browser.description, /Ego Lite/);
  assert.deepEqual(browser.required, ['tool_title', 'action']);
  const registry = new ToolRegistry();
  for (const definition of definitions) registry.register({ ...definition, risk: 'medium', execute: async () => ({ success: true, output: '' }) });
  assert.doesNotThrow(() => registry.validate('browser_control', { tool_title: 'Open page', action: 'navigate', url: 'https://example.com' }));
  assert.doesNotThrow(() => registry.validate('desktop_control', { tool_title: 'Custom browser', action: 'list_windows', backend: 'chromium-cdp', cdpEndpoint: 'http://127.0.0.1:9222' }));
});

test('browser runtime enforces read-only planning and routes allowed operations to Ego', async t => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-ego-runtime-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const runtime = new ToolRuntime({ workspaceDir: workspace, memoryDir: path.join(workspace, '.iexa-memory'), permissionMode: 'plan' });
  runtime.registerDefaults();
  const calls = [];
  runtime.ego.execute = async (args, _signal, owner) => { calls.push({ args, owner }); return { success: true, output: 'EGO_RUNTIME_OK' }; };
  const context = id => ({ sessionId: 'ego-session', toolCallId: id, workspaceDir: workspace, signal: new AbortController().signal });
  for (const action of ['fill', 'evaluate', 'navigate', 'finish']) {
    const result = await runtime.execute('browser_control', { tool_title: action, action }, context(action));
    assert.equal(result.executionStatus, 'denied');
  }
  assert.equal(calls.length, 0);
  assert.equal((await runtime.execute('browser_control', { tool_title: 'Read', action: 'snapshot' }, context('snapshot'))).success, true);
  runtime.setPermissionMode('full');
  assert.equal((await runtime.execute('browser_control', { tool_title: 'Open', action: 'navigate', url: 'https://example.com' }, context('navigate-full'))).success, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].args.read_only, true);
  assert.equal(calls[1].args.read_only, false);
  assert.equal(calls[1].owner, 'ego-session');
});

test('native web-link handler uses Ego and reports its failure without opening the system browser', async () => {
  let handler, systemCalls = 0, egoCalls = 0, failed = false;
  vm.runInNewContext(ipc, { URL, shell: { async openExternal() { systemCalls++; } },
    ipcMain: { handle(_name, callback) { handler = callback; } },
    async openEgoLink(url) { egoCalls++; if (failed) throw new Error('EGO_FIXTURE_FAILURE'); return { ok: true, backend: 'ego-lite', url }; },
  });
  const opened = await handler(null, 'https://example.com/a');
  assert.equal(opened.backend, 'ego-lite');
  assert.equal(egoCalls, 1);
  assert.equal(systemCalls, 0);
  failed = true;
  const rejected = await handler(null, 'https://example.com/b');
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, 'EGO_FIXTURE_FAILURE');
  assert.equal(systemCalls, 0);
  assert.equal((await handler(null, 'javascript:alert(1)')).ok, false);
  assert.equal(egoCalls, 2);
  assert.equal((await handler(null, 'mailto:test@example.com')).ok, true);
  assert.equal(systemCalls, 1);
});

test('window.open routes web URLs to Ego while keeping protected previews local', () => {
  let handler;
  const opened = [];
  vm.runInNewContext(popup, { URL, LOOPBACK_HOST: '127.0.0.1', PORT: 19840,
    mainWindow: { webContents: { setWindowOpenHandler(callback) { handler = callback; } } },
    openEgoLinkWithNotice(url) { opened.push(url); },
  });
  assert.equal(handler({ url: 'https://example.com/new' }).action, 'deny');
  assert.deepEqual(opened, ['https://example.com/new']);
  assert.equal(handler({ url: 'http://127.0.0.1:19840/api/fs/preview/file' }).action, 'allow');
  assert.equal(handler({ url: 'javascript:alert(1)' }).action, 'deny');
  assert.equal(handler({ url: 'https://user:pass@example.com' }).action, 'deny');
  assert.equal(opened.length, 1);
});
