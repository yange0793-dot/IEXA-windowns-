'use strict';
// Run against the extracted/updated installed application, not the older checkout:
// IEXA_MODEL_TEST_ROOT=/path/to/app node --test tests/installed-model-inheritance.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { fork } = require('node:child_process');
const root = process.env.IEXA_MODEL_TEST_ROOT;

async function start(workspace) {
  const child = fork('-e', [String.raw`
    // Fixture-only codec; production SecretStore and OS keychain are unchanged.
    const secrets = require(process.env.IEXA_MODEL_TEST_ROOT + '/dist/main/security/SecretStore.js');
    Object.assign(secrets, secrets.createProtectedSettingsStore({
      id: 'fixture-only', encrypt: bytes => Buffer.from(bytes), decrypt: bytes => Buffer.from(bytes),
    }));
    const backend = require(process.env.IEXA_MODEL_TEST_ROOT + '/dist/main/server.js');
    backend.startServer(0, false).then(server => {
      process.send({ port: server.address().port, token: backend.getServerCredentials(server).token });
      process.on('message', () => {
        server.closeAllConnections();
        server.close(() => process.exit(0));
      });
    }).catch(error => { console.error(error); process.exit(1); });
  `], { env: { ...process.env, IEXA_WORKSPACE: workspace }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error('startup timeout: ' + stderr)); }, 30000);
    child.once('message', value => { clearTimeout(timer); resolve(value); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error('startup exit ' + code + ': ' + stderr)); });
  });
  return {
    async api(route, method = 'GET', body) {
      const response = await fetch(`http://127.0.0.1:${ready.port}` + route, {
        method, headers: { Authorization: 'Bearer ' + ready.token, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30000),
      });
      const text = await response.text();
      return { status: response.status, body: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : text };
    },
    async close() {
      if (child.exitCode !== null) return;
      await new Promise(resolve => {
        const timer = setTimeout(() => child.kill(), 5000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        child.send('stop');
      });
    },
  };
}

test('installed app: inherit current model and restore last actual request across cold starts', { skip: !root, timeout: 120000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-model-inheritance-'));
  const workspace = path.join(directory, 'workspace');
  fs.mkdirSync(workspace);
  const calls = [];
  let holdNext = false, releaseHeld, signalHeld;
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      calls.push(JSON.parse(body || '{}'));
      const finish = () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: 'fixture answer' }) + '\n\n'
          + 'data: ' + JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 5, output_tokens: 3 } } }) + '\n\ndata: [DONE]\n\n');
      };
      if (holdNext) { holdNext = false; releaseHeld = finish; signalHeld(); }
      else finish();
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  let app;
  t.after(async () => {
    if (app) await app.close();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  app = await start(workspace);
  const api = (...args) => app.api(...args);
  const ok = async (...args) => {
    const response = await api(...args);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  let first, inherited;

  await t.test('no model remains configurable; first configured model becomes fallback', async () => {
    const empty = (await ok('/api/sessions', 'POST', {})).session;
    assert.equal(empty.modelSelectionRequired, true);
    for (const id of ['first', 'second']) await ok('/api/profiles', 'POST', {
      id, provider: 'custom', model: 'gpt-5', apiKey: 'FIXTURE-NOT-A-REAL-KEY',
      apiMode: 'responses', fastModeSupported: id === 'second', fastModeDefault: false,
      baseURL: `http://127.0.0.1:${upstream.address().port}/v1`, contextWindow: 4000000, maxOutputTokens: 128,
    });
    first = (await ok('/api/sessions', 'POST', {})).session;
    assert.equal(first.modelBinding.profileId, 'first');
    assert.equal(first.modelSelectionRequired, false);
  });

  await t.test('new chat inherits unsent selection and Fast from this window, not global active', async () => {
    await ok(`/api/sessions/${first.id}/model`, 'PUT', { profileId: 'second' });
    await ok(`/api/sessions/${first.id}/fast`, 'PUT', { enabled: true });
    await ok('/api/profiles', 'PUT', { activeProfileId: 'first' });
    inherited = (await ok('/api/sessions', 'POST', { sourceSessionId: first.id })).session;
    assert.equal(inherited.modelBinding.profileId, 'second');
    assert.equal(inherited.fastModeEnabled, true);
    assert.equal(inherited.messageCount, 0);
    const explicit = (await ok('/api/sessions', 'POST', { sourceSessionId: first.id, profileId: 'first' })).session;
    assert.equal(explicit.modelBinding.profileId, 'first');
    assert.equal(explicit.fastModeEnabled, false);
    assert.equal((await api('/api/sessions', 'POST', { sourceSessionId: 'missing' })).status, 404);
    assert.equal((await api('/api/sessions', 'POST', { profileId: 'missing' })).status, 404);
  });

  await t.test('request remembers selected route and settings before provider completes', async () => {
    await ok('/api/thinking-level', 'PUT', { thinkingLevel: 'high' });
    await ok('/api/context-compaction', 'PUT', { contextCompactionLimit: 2000000, contextCompactionThreshold: 0.9 });
    const result = await api('/api/chat', 'POST', { message: 'fixture', sessionId: inherited.id, expectedProfileId: 'second' });
    assert.equal(result.status, 200, result.body);
    assert.match(result.body, /fixture answer/);
    assert.ok(calls.some(call => call.service_tier === 'priority'), 'Fast reached the provider');
    const settings = JSON.parse(fs.readFileSync(path.join(workspace, '.iexa-settings.json'), 'utf8'));
    assert.equal(settings.activeProfileId, 'second');
    assert.equal(settings.lastRequestModelConfig.profileId, 'second');
    assert.equal(settings.lastRequestModelConfig.thinkingLevel, 'high');
    assert.equal(settings.lastRequestModelConfig.fastModeEnabled, true);
    assert.equal(settings.lastRequestModelConfig.contextCompactionLimit, 2000000);
    const next = (await ok('/api/sessions', 'POST', {})).session;
    assert.equal(next.modelBinding.profileId, 'second');
    assert.equal(next.fastModeEnabled, true);
  });

  await t.test('unsent changes and rejected requests do not replace last requested model', async () => {
    await ok(`/api/sessions/${first.id}/model`, 'PUT', { profileId: 'first' });
    await ok('/api/profiles', 'PUT', { activeProfileId: 'first' });
    await ok('/api/thinking-level', 'PUT', { thinkingLevel: 'low' });
    const rejected = await api('/api/chat', 'POST', { message: 'not sent', sessionId: first.id, expectedProfileId: 'second' });
    assert.equal(rejected.status, 409);
    const settings = JSON.parse(fs.readFileSync(path.join(workspace, '.iexa-settings.json'), 'utf8'));
    assert.equal(settings.lastRequestModelConfig.profileId, 'second');
    assert.equal(settings.lastRequestModelConfig.thinkingLevel, 'high');
  });

  await t.test('fresh process restores last request while keeping old conversations pinned', async () => {
    await app.close();
    app = await start(workspace);
    const config = await ok('/api/profiles');
    assert.equal(config.activeProfileId, 'second');
    assert.equal(config.thinkingLevel, 'high');
    assert.equal(config.contextCompactionLimit, 2000000);
    const next = (await ok('/api/sessions', 'POST', {})).session;
    assert.equal(next.modelBinding.profileId, 'second');
    assert.equal(next.fastModeEnabled, true);
    assert.equal((await ok(`/api/sessions/${first.id}`)).session.modelBinding.profileId, 'first');
  });

  await t.test('an earlier slow response cannot overwrite the latest accepted request', async () => {
    const held = new Promise(resolve => { signalHeld = resolve; });
    holdNext = true;
    const pending = api('/api/chat', 'POST', { message: 'slow fixture', sessionId: first.id, expectedProfileId: 'first' });
    try {
      await held;
      const settingsFile = path.join(workspace, '.iexa-settings.json');
      assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).lastRequestModelConfig.profileId, 'first', 'saved before completion');
      const blocked = await api('/api/chat', 'POST', { message: 'busy', sessionId: first.id, expectedProfileId: 'first' });
      assert.equal(blocked.status, 409);
      const newer = await api('/api/chat', 'POST', { message: 'newer fixture', sessionId: inherited.id, expectedProfileId: 'second' });
      assert.equal(newer.status, 200, newer.body);
      assert.match(newer.body, /fixture answer/);
      assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).lastRequestModelConfig.profileId, 'second');
    } finally {
      releaseHeld?.();
      await pending;
    }
    assert.equal(JSON.parse(fs.readFileSync(path.join(workspace, '.iexa-settings.json'), 'utf8')).lastRequestModelConfig.profileId, 'second');
  });

  await t.test('deleted last model safely falls back without rewriting pinned conversations', async () => {
    await ok('/api/profiles/second', 'DELETE');
    await app.close();
    app = await start(workspace);
    const next = (await ok('/api/sessions', 'POST', {})).session;
    assert.equal(next.modelBinding.profileId, 'first');
    assert.equal(next.fastModeEnabled, false);
    assert.equal((await ok(`/api/sessions/${inherited.id}`)).session.modelBinding.profileId, 'second');
  });
});

test('renderer: createSession waits for settings and sends the visible source session', { skip: !root }, async () => {
  const source = fs.readFileSync(path.join(root, 'src/renderer/services/SessionList.js'), 'utf8');
  const begin = source.indexOf('async function createSession()');
  const end = source.indexOf('\nfunction applySessionProject', begin);
  let release;
  const queue = new Promise(resolve => { release = resolve; });
  const requests = [];
  const context = vm.createContext({
    window: {}, console, currentSessionId: 'visible-model-session', sessionViewEpoch: 1, sessionCreateRequest: 0,
    API_BASE: '', thinkingLevelSaveQueue: queue, beginSessionMutation() {}, endSessionMutation() {},
    fetch: async (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); return { ok: true, json: async () => ({}) }; },
  });
  vm.runInContext(source.slice(begin, end), context);
  const creation = context.createSession();
  assert.equal(requests.length, 0);
  context.currentSessionId = 'other-window-session';
  release();
  await creation;
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.sourceSessionId, 'visible-model-session');
});
