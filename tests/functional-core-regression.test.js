'use strict';

// Run after the main build: node --test tests/functional-core-regression.test.js
// IEXA_CORE_DIST may point at an independently transpiled dist directory.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { randomBytes, createHash, createCipheriv, createDecipheriv } = require('node:crypto');
const { JSDOM } = require('jsdom');
const ts = require('typescript');

const source = path.resolve(__dirname, '..');
const evidence = path.resolve(source, '../evidence');
const dist = path.resolve(process.env.IEXA_CORE_DIST || path.join(source, 'dist'));
const reportFile = path.resolve(process.env.IEXA_CORE_REPORT || path.join(evidence, 'core-regression-results.json'));
const renderer = path.join(source, 'src/renderer');
const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const plain = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const appText = () => read(path.join(renderer, 'app.js'));

async function until(check, label, timeout = 7000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail('Timed out: ' + label);
}

function writeJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function exactFunction(name) {
  const text = appText();
  const parsed = ts.createSourceFile('app.js', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const node = parsed.statements.find(item => ts.isFunctionDeclaration(item) && item.name?.text === name);
  assert.ok(node, 'Production app.js must define ' + name);
  return node.getText(parsed);
}

function domFixture(t, html = read(path.join(renderer, 'index.html'))) {
  const dom = new JSDOM(html, { url: 'http://127.0.0.1/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.API_BASE = '';
  w.uiIcon = () => '';
  w.escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  w.IexaI18n = { t: key => key, getLocale: () => 'en-US' };
  w.IexaDialogs = { alert: async message => assert.fail(message) };
  t.after(() => { w.dispatchEvent(new w.Event('beforeunload')); w.close(); });
  return w;
}

function protectedSettings(root) {
  const secrets = require(path.join(dist, 'main/security/SecretStore'));
  const key = randomBytes(32);
  const store = secrets.createProtectedSettingsStore({
    id: 'fixture-aes-256-gcm-v1',
    encrypt(plainText) {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
      const bytes = Buffer.concat([cipher.update(plainText), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
    },
    decrypt(bytes) {
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]);
    },
  });
  const originals = { loadProtectedSettings: secrets.loadProtectedSettings, saveProtectedSettings: secrets.saveProtectedSettings };
  for (const name of Object.keys(originals)) secrets[name] = (file, ...args) => {
    const relative = path.relative(root, path.resolve(file));
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'Vault must stay inside disposable fixture');
    return store[name](file, ...args);
  };
  return () => { Object.assign(secrets, originals); key.fill(0); };
}

function lastUser(messages) {
  const message = [...(messages || [])].reverse().find(item => item.role === 'user');
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  return (message.content || message.parts || []).filter(part => part.type === 'text').map(part => part.text).join('\n');
}

async function backendFixture(t) {
  fs.mkdirSync(evidence, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(evidence, 'core-fixture-')));
  const workspace = path.join(root, 'workspace');
  const previousWorkspace = process.env.IEXA_WORKSPACE;
  process.env.IEXA_WORKSPACE = workspace;
  const restoreSecrets = protectedSettings(root);
  const nativeFetch = global.fetch;
  global.fetch = (url, options) => {
    const target = new URL(typeof url === 'string' || url instanceof URL ? url : url.url);
    assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname), 'Unexpected remote request: ' + target.hostname);
    return nativeFetch(url, options);
  };
  const seedId = 'sess_core_boot';
  const parkedId = 'sess_core_interrupted';
  writeJSON(path.join(workspace, '.iexa-sessions.json'), {
    sessions: [seedId, parkedId].map(id => ({ id, title: 'Core fixture', titleSource: 'manual', created: 1, updated: 1, messageCount: 2, projectRoot: '', projectName: 'No project' })),
    activeSessionId: seedId,
  });
  writeJSON(path.join(workspace, '.iexa-sessions', seedId + '.json'), [
    { role: 'user', content: 'VISIBLE_TAIL', timestamp: 1 }, { role: 'assistant', content: 'VISIBLE_REPLY', timestamp: 2 },
  ]);
  writeJSON(path.join(workspace, '.iexa-sessions', parkedId + '.json'), [
    { role: 'user', content: 'CORE_PARKED_REQUEST', timestamp: 1 },
    { role: 'assistant', content: 'RECOVERED_PARTIAL', status: 'running', timestamp: 2 },
  ]);
  const contextFile = path.join(workspace, '.iexa-session-context', seedId + '.json');
  writeJSON(contextFile, { version: 2, sessionId: seedId, content: 'INDEX', updatedAt: 1, summary: 'SUMMARY_ONLY_DECISION_7EA1',
    usage: { usedTokens: 1234, contextWindow: 200000, compactThreshold: 160000, estimated: false, updatedAt: 1 } });

  const { ProviderFactory } = require(path.join(dist, 'main/providers/ProviderFactory'));
  const originalCreate = ProviderFactory.create;
  const observations = { requests: [], pauseCounts: new Map(), thinkingEntered: false, resumeHadPartial: false, bots: null };
  const aborted = signal => new Promise((_, reject) => {
    const stop = () => reject(new Error('Core fixture stopped'));
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
  });
  ProviderFactory.create = function (config) {
    if (!['core-event-fixture', 'core-bot-fixture'].includes(config.model)) return originalCreate.call(this, config);
    return {
      name: 'core-fixture', model: config.model, defaultMaxTokens: 512,
      async *streamMessage(messages, _system, _tools, _maxTokens, signal) {
        const input = lastUser(messages);
        if (config.model === 'core-bot-fixture') {
          const state = observations.bots;
          assert.ok(state, 'Bot scenario is configured');
          const planning = input.includes('"tasks"') && state.calls.length === 0;
          state.calls.push({ planning });
          yield { type: 'textDelta', text: planning
            ? JSON.stringify({ tasks: state.ids.map(botId => ({ botId, instruction: 'CORE_BOT_WORK' })) })
            : 'CORE_BOT_PARTIAL' };
          if (!planning && state.holdWork) {
            state.holdEntered = true;
            await aborted(signal);
          }
          yield { type: 'done', stopReason: planning ? 'endTurn' : state.reason };
        } else if (input.includes('LC_STEER_FOLLOWUP')) {
          yield { type: 'textDelta', text: 'STEER_FINISHED' };
          yield { type: 'done', stopReason: 'endTurn' };
        } else if (input.includes('LC_STEER_INITIAL')) {
          yield { type: 'contentBlockStart', block: { type: 'toolUse', id: 'core_unstarted', name: 'file_read' } };
          yield { type: 'toolCallComplete', id: 'core_unstarted', name: 'file_read', args: { path: 'never-read.txt' } };
          await aborted(signal);
        } else if (input.includes('LC_THINKING_ONLY')) {
          observations.thinkingEntered = true;
          yield { type: 'thinkingDelta', text: 'CORE_THINKING_PROGRESS' };
          await aborted(signal);
        } else {
          yield { type: 'textDelta', text: 'FIXTURE_DONE' };
          yield { type: 'done', stopReason: 'endTurn' };
        }
      },
    };
  };
  const chats = [];
  let server, upstream, endpoint, token;
  const delta = (value, finish = null) => 'data: ' + JSON.stringify({ choices: [{ delta: value, finish_reason: finish }] }) + '\n\n';
  const finish = (res, text) => res.end(delta({ content: text }) + delta({}, 'stop') + 'data: [DONE]\n\n');
  upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      if (req.method === 'GET' && req.url.endsWith('/models')) {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: 'core-catalog-model', context_window: 96000, max_completion_tokens: 8192 }] }));
        return;
      }
      const request = JSON.parse(raw || '{}');
      if (!request.stream) { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content: 'Core fixture title' } }] })); return; }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (!request.tools?.length) { finish(res, 'Core fixture title'); return; }
      const input = lastUser(request.messages);
      const userIndex = request.messages.findLastIndex(item => item.role === 'user');
      const hasToolResult = request.messages.slice(userIndex + 1).some(item => item.role === 'tool');
      observations.requests.push({ model: request.model, input, maxTokens: request.max_tokens ?? request.max_completion_tokens,
        hasPartial: request.messages.some(item => item.role === 'assistant' && JSON.stringify(item.content).includes('PREFIX')) });
      if (input.includes('LC_PAUSE_TASK')) {
        const count = (observations.pauseCounts.get(input) || 0) + 1;
        observations.pauseCounts.set(input, count);
        if (count === 1) { res.write(delta({ content: 'PREFIX ' })); return; }
        observations.resumeHadPartial = request.messages.some(item => item.role === 'assistant' && JSON.stringify(item.content).includes('PREFIX'));
        finish(res, observations.resumeHadPartial ? 'SUFFIX' : 'PREFIX SUFFIX');
      } else if (input.includes('LC_RESET_LIVE')) res.write(delta({ content: 'RESET_PARTIAL' }));
      else if (input.includes('LC_DELETE_LIVE')) res.write(delta({ content: 'DELETE_PARTIAL' }));
      else if (input.includes('LC_ROOT_FOLLOWUP')) finish(res, 'FOLLOWUP_FINISHED');
      else if (input.includes('LC_CHILD_WORK')) res.write(delta({ content: 'CHILD_IN_PROGRESS' }));
      else if (input.includes('LC_ROOT_SPAWN')) {
        if (hasToolResult) finish(res, 'PARENT_FINISHED_CHILD_ASYNC');
        else res.end(delta({ tool_calls: [{ index: 0, id: 'core_spawn_1', type: 'function', function: {
          name: 'spawn_agent', arguments: JSON.stringify({ message: 'LC_CHILD_WORK', nickname: 'CoreChild' }),
        } }] }) + delta({}, 'tool_calls') + 'data: [DONE]\n\n');
      } else if (input.includes('LC_CP_')) {
        if (hasToolResult) { finish(res, 'CHECKPOINT_WRITTEN'); return; }
        const marker = /\bLC_CP_(BASE|A|B|CHAIN)\s*$/.exec(input)?.[1];
        assert.ok(marker, 'Checkpoint command must come from the current prompt tail');
        const [relative, content] = marker === 'BASE' ? ['base.txt', 'base1']
          : marker === 'A' ? ['a.txt', 'a1'] : marker === 'B' ? ['b.txt', 'b1'] : ['a.txt', 'a2'];
        res.end(delta({ tool_calls: [{ index: 0, id: 'core_write_' + observations.requests.length, type: 'function', function: {
          name: 'file_write', arguments: JSON.stringify({ tool_title: 'Write core checkpoint fixture file', path: path.join(workspace, 'checkpoint', relative), content }),
        } }] }) + delta({}, 'tool_calls') + 'data: [DONE]\n\n');
      } else finish(res, 'FIXTURE_DONE');
    });
  });

  async function api(route, method = 'GET', data, expected = 200) {
    const response = await nativeFetch(endpoint + route, { method, signal: AbortSignal.timeout(8000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    const payload = await response.json();
    assert.equal(response.status, expected, method + ' ' + route + ': ' + JSON.stringify(payload));
    return payload;
  }
  function chat(id, message, extra = {}) {
    const item = { id, text: '', status: 0, controller: new AbortController(), settled: false };
    item.work = (async () => {
      const response = await nativeFetch(endpoint + '/api/chat', { method: 'POST', signal: item.controller.signal,
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: id, message, ...extra }) });
      item.status = response.status;
      for await (const chunk of response.body) item.text += Buffer.from(chunk).toString('utf8');
      assert.equal(item.status, 200, item.text);
      return item;
    })().finally(() => { item.settled = true; });
    item.work.catch(() => {});
    chats.push(item);
    return item;
  }
  const idle = id => until(async () => !(await api('/api/agent/state?sessionId=' + id)).running, 'session settles: ' + id);
  const session = async (profileId = 'core-http') => {
    const { session: created } = await api('/api/sessions', 'POST', { profileId });
    await api('/api/sessions/' + created.id, 'PUT', { title: 'Core regression fixture' });
    return created.id;
  };
  const backend = require(path.join(dist, 'main/server'));
  const open = async () => {
    server = await backend.startServer(0, false);
    endpoint = 'http://127.0.0.1:' + server.address().port;
    token = backend.getServerCredentials(server).token;
  };
  const close = async target => {
    if (!target?.listening) return;
    target.closeAllConnections();
    await new Promise((resolve, reject) => target.close(error => error ? reject(error) : resolve()));
  };
  t.after(async () => {
    for (const item of chats.filter(item => !item.settled)) await api('/api/cancel?sessionId=' + item.id, 'POST', {}).catch(() => {});
    for (const item of chats) item.controller.abort();
    await Promise.allSettled(chats.map(item => item.work));
    await close(server);
    await close(upstream);
    ProviderFactory.create = originalCreate;
    global.fetch = nativeFetch;
    restoreSecrets();
    if (previousWorkspace === undefined) delete process.env.IEXA_WORKSPACE;
    else process.env.IEXA_WORKSPACE = previousWorkspace;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  process.once('exit', () => fs.rmSync(root, { recursive: true, force: true }));
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  await open();
  const profile = { id: 'core-http', provider: 'custom', model: 'core-http-fixture', apiKey: 'LOCAL-FIXTURE',
    baseURL: 'http://127.0.0.1:' + upstream.address().port, contextWindow: 200000, maxOutputTokens: 1024 };
  await api('/api/profiles', 'POST', profile);
  await api('/api/profiles', 'POST', { ...profile, id: 'core-event', model: 'core-event-fixture' });
  await api('/api/profiles', 'POST', { ...profile, id: 'core-bot', model: 'core-bot-fixture' });
  await api('/api/permissions/mode', 'PUT', { mode: 'full' });
  return { root, workspace, seedId, parkedId, contextFile, profile, api, chat, idle, session, observations, restart: async () => { await close(server); await open(); } };
}

test('functional core repaired behavior', { timeout: 150000, concurrency: false }, async t => {
  const results = [];
  const inputs = [{ file: __filename, sha256: hash(__filename) }, ...[
    'main/server.js', 'main/agent/AgentLoop.js', 'main/session/CheckpointStore.js', 'main/session/SessionManager.js',
  ].map(file => ({ file: path.join(dist, file), sha256: hash(path.join(dist, file)) }))];
  for (const file of ['app.js', 'services/QueueDock.js', 'services/ModelProfiles.js', 'services/MobileBridge.js', 'services/AppearanceView.js', 'components/Appearance.css']) {
    inputs.push({ file: path.join(renderer, file), sha256: hash(path.join(renderer, file)) });
  }
  t.after(() => {
    assert.ok(path.dirname(reportFile) === evidence && path.basename(reportFile).startsWith('core-'), 'Evidence must use core-*');
    writeJSON(reportFile, { generatedAt: new Date().toISOString(), dist, inputs, results,
      passed: results.filter(item => item.status === 'passed').length, failed: results.filter(item => item.status === 'failed').length });
  });
  const check = async (id, title, work) => t.test(id + ': ' + title, async sub => {
    const result = { id, title, status: 'running' };
    results.push(result);
    try { result.observation = await work(sub); result.status = 'passed'; }
    catch (error) { result.status = 'failed'; result.error = String(error.stack || error); throw error; }
  });
  const scenario = async (context, title, work) => {
    let failure;
    await context.test(title, async inner => {
      try { await work(inner); } catch (error) { failure = error; throw error; }
    });
    if (failure) throw failure;
  };
  const f = await backendFixture(t);
  const { planResume } = require(path.join(dist, 'main/session/TurnDurability'));

  await check('LC01', 'startup preserves inherited compaction summary and usage', async () => {
    const saved = await f.api('/api/sessions/' + f.seedId);
    assert.equal(saved.messages.length, 2);
    assert.equal(json(f.contextFile).summary, 'SUMMARY_ONLY_DECISION_7EA1');
    assert.equal(json(f.contextFile).usage.usedTokens, 1234);
    return { summary: json(f.contextFile).summary, usedTokens: 1234 };
  });

  await check('LC02', 'ordinary parent follow-up preserves a running asynchronous child', async () => {
    const id = await f.session(), first = f.chat(id, 'LC_ROOT_SPAWN');
    await first.work; await f.idle(id);
    assert.match(first.text, /PARENT_FINISHED_CHILD_ASYNC/);
    let child;
    await until(async () => { child = (await f.api('/api/subagents?sessionId=' + id)).agents[0]; return child?.status === 'running' && child.output === 'CHILD_IN_PROGRESS'; }, 'background child started');
    try {
      const next = f.chat(id, 'LC_ROOT_FOLLOWUP');
      await next.work; await f.idle(id);
      assert.match(next.text, /FOLLOWUP_FINISHED/);
      const after = (await f.api('/api/subagents?sessionId=' + id)).agents.find(item => item.id === child.id);
      assert.equal(after.status, 'running');
      assert.equal(after.output, 'CHILD_IN_PROGRESS');
      return { childId: child.id, statusAfterFollowup: after.status };
    } finally { await f.api('/api/cancel?sessionId=' + id, 'POST', {}); }
  });

  await check('LC03', 'API rewind preflights every checkpoint and retries after resolving a conflict', async () => {
    const directory = path.join(f.workspace, 'checkpoint');
    fs.mkdirSync(directory, { recursive: true });
    for (const [name, content] of [['base.txt', 'base0'], ['a.txt', 'a0'], ['b.txt', 'b0']]) fs.writeFileSync(path.join(directory, name), content);
    const id = await f.session();
    let base;
    for (const input of ['LC_CP_BASE', 'LC_CP_A', 'LC_CP_B']) {
      const turn = f.chat(id, input); await turn.work; await f.idle(id);
      assert.match(turn.text, /CHECKPOINT_WRITTEN/);
      if (!base) base = (await f.api('/api/checkpoints?sessionId=' + id)).checkpoints[0];
    }
    assert.ok(base);
    assert.equal((await f.api('/api/checkpoints?sessionId=' + id)).checkpoints.length, 3);
    fs.writeFileSync(path.join(directory, 'a.txt'), 'external-a');
    for (let attempt = 0; attempt < 2; attempt++) {
      const failure = await f.api('/api/checkpoints/rewind', 'POST', { sessionId: id, checkpointId: base.id }, 400);
      assert.match(failure.error, /a\.txt/);
      assert.equal(read(path.join(directory, 'b.txt')), 'b1', 'preflight must not undo the later valid file');
      assert.equal(read(path.join(directory, 'a.txt')), 'external-a');
      assert.equal((await f.api('/api/checkpoints?sessionId=' + id)).checkpoints.length, 3);
    }
    fs.writeFileSync(path.join(directory, 'a.txt'), 'a1');
    const repaired = await f.api('/api/checkpoints/rewind', 'POST', { sessionId: id, checkpointId: base.id });
    assert.equal(read(path.join(directory, 'a.txt')), 'a0');
    assert.equal(read(path.join(directory, 'b.txt')), 'b0');
    assert.equal(repaired.removed, 2);
    assert.equal((await f.api('/api/checkpoints?sessionId=' + id)).checkpoints.length, 1);
    return { rejectedWithoutMutation: 2, retryRestoredFiles: repaired.restored.map(file => path.basename(file)) };
  });

  await check('LC03-IO', 'partial I/O failure persists restored files across a multi-checkpoint hash chain', async () => {
    const directory = path.join(f.workspace, 'checkpoint');
    for (const [name, content] of [['base.txt', 'base0'], ['a.txt', 'a0'], ['b.txt', 'b0']]) fs.writeFileSync(path.join(directory, name), content);
    const id = await f.session();
    let base;
    for (const input of ['LC_CP_BASE', 'LC_CP_A', 'LC_CP_CHAIN', 'LC_CP_B']) {
      await f.chat(id, input).work; await f.idle(id);
      if (!base) base = (await f.api('/api/checkpoints?sessionId=' + id)).checkpoints[0];
    }
    assert.equal(read(path.join(directory, 'a.txt')), 'a2');
    assert.equal(read(path.join(directory, 'b.txt')), 'b1');
    const rename = fs.promises.rename;
    let injected = 0;
    fs.promises.rename = async function (from, to) {
      if (to === path.join(directory, 'b.txt') && String(from).endsWith('.undo.tmp')) {
        injected++;
        throw new Error('CORE_REWIND_IO_FAILURE');
      }
      return rename.call(this, from, to);
    };
    try {
      const failure = await f.api('/api/checkpoints/rewind', 'POST', { sessionId: id, checkpointId: base.id }, 400);
      assert.match(failure.error, /CORE_REWIND_IO_FAILURE/);
      assert.equal(injected, 1);
    } finally { fs.promises.rename = rename; }
    assert.equal(read(path.join(directory, 'a.txt')), 'a0');
    assert.equal(read(path.join(directory, 'b.txt')), 'b1');
    const pending = json(path.join(f.workspace, '.iexa-checkpoints', id + '.json'));
    assert.equal(pending.length, 2);
    assert.equal(pending.slice(1).flatMap(record => record.changes).some(change => change.absolutePath === path.join(directory, 'a.txt')), false,
      'already restored a.txt records must be removed durably, across both checkpoints');
    await f.api('/api/checkpoints/rewind', 'POST', { sessionId: id, checkpointId: base.id });
    assert.equal(read(path.join(directory, 'a.txt')), 'a0');
    assert.equal(read(path.join(directory, 'b.txt')), 'b0');
    assert.equal((await f.api('/api/checkpoints?sessionId=' + id)).checkpoints.length, 1);
    return { sameFileChangesAcrossCheckpoints: 2, injectedFailures: 1, persistedRemainingCheckpoints: 2, retrySucceeded: true };
  });

  await check('LC04', 'running reset returns 409; a settled reset stays truncated', async () => {
    const id = await f.session();
    await f.chat(id, 'LC_RESET_HISTORY').work; await f.idle(id);
    const active = f.chat(id, 'LC_RESET_LIVE');
    await until(() => active.text.includes('RESET_PARTIAL'), 'reset partial emitted');
    try {
      await f.api('/api/sessions/' + id + '/reset', 'POST', { messageIndex: 0, retainSelected: false }, 409);
      assert.equal((await f.api('/api/agent/state?sessionId=' + id)).running, true);
      assert.equal((await f.api('/api/sessions/' + id)).messages[0].content, 'LC_RESET_HISTORY');
    } finally { await f.api('/api/cancel?sessionId=' + id, 'POST', {}); await active.work; await f.idle(id); }
    const reset = await f.api('/api/sessions/' + id + '/reset', 'POST', { messageIndex: 0, retainSelected: false });
    assert.equal(reset.messages, 0);
    assert.deepEqual((await f.api('/api/sessions/' + id)).messages, []);
    assert.deepEqual(json(path.join(f.workspace, '.iexa-sessions', id + '.json')), []);
    return { runningReset: 409, settledMessages: 0 };
  });

  await check('LC05', 'warm continue sends saved partial prose to the model exactly once', async () => {
    const id = await f.session(), active = f.chat(id, 'LC_PAUSE_TASK_CONTINUE');
    await until(() => active.text.includes('PREFIX '), 'pause partial emitted');
    await f.api('/api/pause?sessionId=' + id, 'POST', {}, 202); await active.work; await f.idle(id);
    const before = (await f.api('/api/sessions/' + id)).messages;
    assert.equal(before.at(-1).status, 'paused');
    assert.equal(before.at(-1).content, 'PREFIX ');
    const resumed = f.chat(id, '', { continueTurn: true }); await resumed.work; await f.idle(id);
    const after = (await f.api('/api/sessions/' + id)).messages;
    assert.equal(f.observations.resumeHadPartial, true);
    assert.equal(after.at(-1).content, 'PREFIX SUFFIX');
    assert.equal(after.filter(item => item.role === 'user').length, 1);
    assert.equal(after.filter(item => item.role === 'assistant').length, 1);
    assert.equal(planResume(after), null);
    return { modelSawSavedPartial: true, savedContent: after.at(-1).content, userMessages: 1 };
  });

  await check('LC06', 'ending paused and recovered interrupted work persists a non-resumable terminal state', async () => {
    const id = await f.session(), active = f.chat(id, 'LC_PAUSE_TASK_END');
    await until(() => active.text.includes('PREFIX '), 'parked partial emitted');
    await f.api('/api/pause?sessionId=' + id, 'POST', {}, 202); await active.work; await f.idle(id);
    for (const target of [id, f.parkedId]) {
      const before = (await f.api('/api/sessions/' + target)).messages;
      assert.ok(planResume(before));
      await f.api('/api/cancel?sessionId=' + target, 'POST', {});
      const after = (await f.api('/api/sessions/' + target)).messages;
      assert.equal(planResume(after), null);
      assert.equal(planResume(json(path.join(f.workspace, '.iexa-sessions', target + '.json'))), null);
      assert.equal(after.at(-1).content, before.at(-1).content);
    }
    return { pausedEnded: true, interruptedEnded: true, contentPreserved: true };
  });

  await check('LC07', 'editing a queued message restores complete independent attachment objects', async sub => {
    const w = domFixture(sub, '<div id="composerDock"></div><textarea id="chatInput"></textarea><div id="chatMessages"></div>');
    const text = appText(), start = text.indexOf('window.withdrawQueuedMessage ='), end = text.indexOf('/**', start);
    assert.ok(start >= 0 && end > start);
    w.eval('let promptQueue = [], pendingAttachments = []; const chatInput = document.getElementById("chatInput"); const chatMessages = document.getElementById("chatMessages"); const isProcessing = false; let previewCount = 0; function cloneAttachments(value) { return JSON.parse(JSON.stringify(value)); } function renderAttachPreview() { previewCount++; } function updateComposerForQueue() {}\n' +
      exactFunction('withdrawQueuedMessage') + '\n' + text.slice(start, end) + '\nwindow.seed = item => { promptQueue = [item]; }; window.state = () => ({ queue: promptQueue.length, attachments: pendingAttachments, text: chatInput.value, previews: previewCount });');
    w.eval(read(path.join(renderer, 'services/QueueDock.js')));
    const item = { id: 'q1', sessionId: 's', text: 'Inspect attached files', mode: 'queue', attachments: [
      { name: 'fixture.txt', kind: 'text', mime: 'text/plain', text: 'ATTACHMENT_BODY' },
      { name: 'fixture.png', kind: 'image', mime: 'image/png', data: 'RklYVFVSRQ==', width: 1, height: 1 },
    ] };
    w.seed(item); w.IexaQueueDock.setQueue('s', [item]);
    w.document.querySelector('.dock-queue-chip .dock-icon-btn').click();
    const after = plain(w.state());
    assert.equal(after.queue, 0); assert.equal(after.text, item.text);
    assert.deepEqual(after.attachments, item.attachments);
    assert.ok(after.previews > 0);
    w.state().attachments[0].text = 'EDITED';
    assert.equal(item.attachments[0].text, 'ATTACHMENT_BODY');
    return { restoredAttachments: after.attachments.length, independentCopy: true };
  });

  await check('LC08', 'steer gives every published unexecuted tool a cancelled result and terminal job', async () => {
    const id = await f.session('core-event'), active = f.chat(id, 'LC_STEER_INITIAL');
    await until(() => active.text.includes('event: tool_complete'), 'tool published before provider finished');
    await f.api('/api/steer', 'POST', { sessionId: id, steerId: 'core_steer', message: 'LC_STEER_FOLLOWUP' }, 202);
    await active.work; await f.idle(id);
    assert.match(active.text, /event: steer_applied/); assert.match(active.text, /STEER_FINISHED/);
    const jobs = (await f.api('/api/jobs?sessionId=' + id)).jobs;
    const job = jobs.find(item => item.toolId === 'core_unstarted');
    assert.ok(job); assert.equal(job.status, 'cancelled');
    const saved = (await f.api('/api/sessions/' + id)).messages;
    const call = saved.flatMap(item => item.toolCalls || []).find(item => item.id === 'core_unstarted');
    assert.equal(call.result.success, false); assert.equal(call.result.executionStatus, 'cancelled');
    const state = await f.api('/api/agent/state?sessionId=' + id);
    assert.equal(state.running, false); assert.equal(state.state.toolExecutions.length, 0);
    return { jobStatus: job.status, persistedToolStatus: call.result.executionStatus, executedTools: 0 };
  });

  await check('LC09', 'thinking-only accepted work already has an on-disk recoverable assistant checkpoint', async () => {
    const id = await f.session('core-event'), active = f.chat(id, 'LC_THINKING_ONLY');
    await until(() => f.observations.thinkingEntered, 'thinking provider entered');
    try {
      const stored = json(path.join(f.workspace, '.iexa-sessions', id + '.json'));
      assert.equal(stored.length, 2); assert.equal(stored.at(-1).role, 'assistant');
      assert.equal(stored.at(-1).status, 'running');
      assert.equal(stored.at(-1).content, '');
      assert.ok(planResume(stored));
      assert.equal((await f.api('/api/sessions/' + id)).messages.at(-1).status, 'running');
      return { diskRoles: stored.map(item => item.role), resumableBeforeFirstText: true };
    } finally { await f.api('/api/cancel?sessionId=' + id, 'POST', {}); await active.work; await f.idle(id); }
  });

  await check('LC10', 'deleting a live session drains old writes and removes readable backups', async () => {
    const id = await f.session();
    await f.chat(id, 'LC_DELETE_HISTORY').work; await f.idle(id);
    const active = f.chat(id, 'LC_DELETE_LIVE');
    await until(() => active.text.includes('DELETE_PARTIAL'), 'delete partial emitted');
    const messageFile = path.join(f.workspace, '.iexa-sessions', id + '.json');
    const contextFile = path.join(f.workspace, '.iexa-session-context', id + '.json');
    assert.ok(fs.existsSync(messageFile + '.bak'), 'fixture must really have a backup to clean');
    await f.api('/api/sessions/' + id, 'DELETE'); await active.work; await f.idle(id);
    assert.equal((await f.api('/api/sessions')).sessions.some(item => item.id === id), false);
    for (const file of [messageFile, messageFile + '.bak', contextFile, contextFile + '.bak']) assert.equal(fs.existsSync(file), false, file);
    const { SessionManager } = require(path.join(dist, 'main/session/SessionManager'));
    assert.equal(new SessionManager(path.dirname(messageFile)).loadSync(id), null);
    const store = new SessionManager(path.join(f.root, 'session-backups'));
    store.saveSync('s', [{ role: 'user', content: 'OLD_MESSAGE' }]);
    store.saveSync('s', [{ role: 'user', content: 'NEW_MESSAGE' }]);
    store.deleteSync('s'); assert.equal(store.loadSync('s'), null);
    return { oldStreamSettled: true, remainingSessionFiles: 0, backupLoad: null };
  });

  await check('LC10-BOT', 'deleting a running team Bot session rejects its late terminal save', async () => {
    const ids = [];
    for (const suffix of ['a', 'b']) ids.push((await f.api('/api/bots', 'POST', {
      name: 'Core delete ' + suffix, description: 'Core fixture', persona: '', memory: '', profileId: 'core-bot', allowedTools: [],
    })).bot.id);
    const state = { ids, reason: 'endTurn', calls: [], holdWork: true };
    f.observations.bots = state;
    const started = (await f.api('/api/bot-teams', 'POST', { goal: 'CORE_BOT_DELETE', botIds: ids })).team;
    let team;
    await until(async () => {
      team = (await f.api('/api/bot-teams')).teams.find(item => item.id === started.id);
      return state.holdEntered && Boolean(team.tasks[0]?.sessionId);
    }, 'team Bot reaches held provider output');
    const id = team.tasks[0].sessionId;
    assert.equal((await f.api('/api/agent/state?sessionId=' + id)).running, true);
    await f.api('/api/sessions/' + id, 'DELETE');
    await until(async () => {
      team = (await f.api('/api/bot-teams')).teams.find(item => item.id === started.id);
      return ['failed', 'cancelled', 'interrupted', 'completed'].includes(team.status);
    }, 'deleted Bot terminal callback settles');
    assert.equal(team.status, 'failed');
    assert.equal(state.calls.length, 2, 'later team task must never start');
    assert.equal((await f.api('/api/sessions')).sessions.some(item => item.id === id), false);
    for (const directory of ['.iexa-sessions', '.iexa-session-context']) {
      for (const suffix of ['.json', '.json.bak']) assert.equal(fs.existsSync(path.join(f.workspace, directory, id + suffix)), false,
        'Bot terminal save must not recreate ' + directory + '/' + id + suffix);
    }
    return { terminalStatus: team.status, remainingSessionFiles: 0, laterTasksStarted: 0 };
  });

  await check('PRV01', 'real profile editor and API preserve metadata; catalog output limit reaches the next model request', async sub => {
    const profile = { ...f.profile, id: 'core-metadata', name: 'Before', contextWindow: 120000, maxOutputTokens: 4096, contextCompactionLimit: 64000 };
    await f.api('/api/profiles', 'POST', profile);
    const w = domFixture(sub);
    // UI requests retain the real backend route/authentication and protected settings.
    w.fetch = async (url, init) => {
      const result = await f.api(url, init?.method || 'GET', init?.body ? JSON.parse(init.body) : undefined);
      return { ok: true, json: async () => result };
    };
    w.eval(read(path.join(renderer, 'services/ModelProfiles.js')));
    w.eval('renderProfileList = async () => {}; loadVisionProfileSetting = async () => {}; refreshModelSelector = async () => {};');
    let saved = (await f.api('/api/profiles')).profiles.find(item => item.id === profile.id);
    w.showProfileEditor(saved); w.document.getElementById('profileEditorName').value = 'Renamed'; await w.saveProfile();
    saved = (await f.api('/api/profiles')).profiles.find(item => item.id === profile.id);
    assert.deepEqual([saved.contextWindow, saved.maxOutputTokens, saved.contextCompactionLimit], [120000, 4096, 64000]);
    assert.equal(saved.name, 'Renamed');
    // An older client omitting metadata must also preserve it server-side.
    const legacy = { ...profile, name: 'Legacy rename' };
    delete legacy.contextWindow; delete legacy.maxOutputTokens; delete legacy.contextCompactionLimit; delete legacy.apiKey;
    await f.api('/api/profiles', 'POST', legacy);
    saved = (await f.api('/api/profiles')).profiles.find(item => item.id === profile.id);
    assert.deepEqual([saved.contextWindow, saved.maxOutputTokens, saved.contextCompactionLimit], [120000, 4096, 64000]);
    const firstId = await f.session(profile.id); await f.chat(firstId, 'CORE_METADATA_FIRST').work; await f.idle(firstId);
    assert.equal(f.observations.requests.findLast(item => item.input.includes('CORE_METADATA_FIRST')).maxTokens, 4096);
    w.showProfileEditor(saved); await w.fetchModels();
    const select = w.document.getElementById('profileEditorModelSelect');
    select.value = 'core-catalog-model'; w.document.getElementById('profileEditorModel').value = select.value;
    await w.saveProfile();
    saved = (await f.api('/api/profiles')).profiles.find(item => item.id === profile.id);
    assert.equal(saved.contextWindow, 96000); assert.equal(saved.maxOutputTokens, 8192);
    const nextId = await f.session(profile.id); await f.chat(nextId, 'CORE_METADATA_CATALOG').work; await f.idle(nextId);
    assert.equal(f.observations.requests.findLast(item => item.input.includes('CORE_METADATA_CATALOG')).maxTokens, 8192);
    return { renamedMetadata: [120000, 4096, 64000], outboundMaxTokens: [4096, 8192] };
  });

  await check('PRV10', 'new speech results preserve manual edits and deletions during recording', async sub => {
    const w = domFixture(sub, '<button id="voiceBtn"></button><textarea id="chatInput"></textarea>');
    let engine;
    w.SpeechRecognition = class { constructor() { engine = this; } start() {} stop() {} abort() {} };
    Object.defineProperty(w.navigator, 'permissions', { configurable: true, value: { query: async () => ({ state: 'granted' }) } });
    w.voiceBtn = w.document.getElementById('voiceBtn'); w.chatInput = w.document.getElementById('chatInput'); w.setStatusText = () => {};
    const text = appText(), start = text.indexOf('// Native streaming speech input:'), end = text.indexOf("sendBtn.addEventListener('click', sendMessage);", start);
    assert.ok(start >= 0 && end > start); w.eval(text.slice(start, end));
    const emit = transcript => engine.onresult({ resultIndex: 0, results: [Object.assign([{ transcript }], { isFinal: true })] });
    w.chatInput.value = 'original draft'; w.voiceBtn.click(); await tick(); engine.onstart();
    w.chatInput.value = 'corrected draft'; w.chatInput.dispatchEvent(new w.Event('input', { bubbles: true })); emit('dictated segment');
    assert.ok(w.chatInput.value.startsWith('corrected draft')); assert.equal(w.chatInput.value.includes('original draft'), false);
    w.chatInput.value = ''; w.chatInput.dispatchEvent(new w.Event('input', { bubbles: true })); emit('fresh segment');
    assert.equal(w.chatInput.value.includes('corrected draft'), false); assert.equal(w.chatInput.value.includes('original draft'), false);
    return { editedDraftRetained: true, deletedDraftNotResurrected: true };
  });

  await check('F13', 'failed appearance saves remain visible after both old success timer stages', async sub => {
    for (const stage of ['first', 'second']) await scenario(sub, stage + ' success timer pending', async inner => {
      const w = domFixture(inner, '<span id="appearanceSaved" class="appearance-saved" hidden></span>'), timers = new Map(); let nextTimer = 0;
      const style = w.document.createElement('style');
      style.textContent = read(path.join(renderer, 'components/Appearance.css'));
      w.document.head.appendChild(style);
      w.setTimeout = callback => { const id = ++nextTimer; timers.set(id, callback); return id; };
      w.clearTimeout = id => timers.delete(id);
      const run = async id => { const callback = timers.get(id); timers.delete(id); if (callback) await callback(); };
      w.eval(read(path.join(renderer, 'services/AppearanceView.js')));
      w.IexaSkins = { snapshot: () => ({ skinPreset: 'fixture' }) };
      w.currentAppearance = () => ({ theme: 'light' });
      w.eval('let appearanceSaveTimer = null;\n' + exactFunction('scheduleAppearanceSave'));
      let success = true;
      w.fetch = async () => ({ ok: success, status: success ? 200 : 500, json: async () => success ? {} : { error: 'Fixture save rejected' } });
      w.scheduleAppearanceSave(); await run(nextTimer);
      const status = w.document.getElementById('appearanceSaved');
      assert.equal(status.hidden, false); assert.equal(status.classList.contains('is-visible'), true);
      const firstSuccessTimer = nextTimer;
      if (stage === 'second') await run(firstSuccessTimer);
      const staleTimers = [...timers.keys()];
      success = false; w.scheduleAppearanceSave(); await run(nextTimer);
      assert.equal(status.hidden, false); assert.equal(status.classList.contains('is-visible'), true, 'failure must have the visible class');
      assert.equal(w.getComputedStyle(status).opacity, '1', 'real Appearance.css must render the failure opaque');
      assert.notEqual(status.textContent, 'ui.265'); assert.match(status.textContent, /失败|reject|error|fail/i);
      for (const id of staleTimers) await run(id);
      for (const id of [...timers.keys()]) await run(id);
      assert.equal(status.hidden, false, 'old success hide timeout must not hide the save error');
      assert.equal(status.classList.contains('is-visible'), true);
      assert.equal(w.getComputedStyle(status).opacity, '1');
      assert.notEqual(status.textContent, 'ui.265');
    });
    return { failedHTTP: 500, visibleAcrossBothSuccessTimerStages: true };
  });

  await check('INT-BOT01', 'abnormal model terminal reasons fail the real team API and stop later tasks', async sub => {
    for (const reason of ['maxTokens', 'refusal', 'toolUse']) await scenario(sub, reason, async () => {
      const ids = [];
      for (const suffix of ['a', 'b']) ids.push((await f.api('/api/bots', 'POST', { name: 'Core ' + reason + suffix, description: 'Core fixture', persona: '', memory: '', profileId: 'core-bot', allowedTools: [] })).bot.id);
      const state = { ids, reason, calls: [] }; f.observations.bots = state;
      const started = (await f.api('/api/bot-teams', 'POST', { goal: 'CORE_BOT_TERMINAL_' + reason, botIds: ids })).team;
      let team;
      await until(async () => { team = (await f.api('/api/bot-teams')).teams.find(item => item.id === started.id); return ['completed', 'failed', 'cancelled', 'interrupted'].includes(team.status); }, 'team terminal ' + reason);
      assert.equal(team.status, 'failed'); assert.equal(team.tasks[0].status, 'failed');
      assert.equal(team.tasks[1].status, 'pending'); assert.equal(state.calls.length, 2);
      const messages = (await f.api('/api/sessions/' + team.tasks[0].sessionId)).messages;
      assert.equal(messages.at(-1).content, 'CORE_BOT_PARTIAL'); assert.equal(messages.at(-1).status, 'interrupted');
    });
    return { reasons: ['maxTokens', 'refusal', 'toolUse'], teamStatus: 'failed', laterTasksStarted: 0 };
  });

  await check('INT-MOB01', 'paired chat/files devices cannot select steer and full control remains selectable', async sub => {
    for (const capability of ['chat', 'files', 'full']) await scenario(sub, capability, async inner => {
      const w = domFixture(inner), text = appText();
      const start = text.indexOf("const followUpModeSelect = document.getElementById('followUpModeSelect');"), end = text.indexOf("stopBtn.addEventListener('click'", start);
      assert.ok(start >= 0 && end > start);
      w.eval('let followUpMode = "steer"; const FOLLOW_UP_MODES = ["interrupt", "steer", "queue"]; const FOLLOW_UP_MODE_KEY = "fixture-followup"; function updateComposerForQueue() {}\n' + text.slice(start, end));
      w.eval(read(path.join(renderer, 'services/MobileBridge.js')));
      w.fetch = async () => ({ ok: true, json: async () => ({ local: false, authenticated: true, capability }) });
      assert.equal(await w.verifyMobileAccess(), true);
      const select = w.document.getElementById('followUpModeSelect'), option = select.querySelector('option[value="steer"]');
      assert.equal(option.disabled, capability !== 'full');
      if (capability !== 'full') assert.notEqual(select.value, 'steer');
      select.value = 'steer'; select.dispatchEvent(new w.Event('change', { bubbles: true }));
      assert.equal(select.value === 'steer', capability === 'full');
    });
    return { chatSteerDisabled: true, filesSteerDisabled: true, fullSteerEnabled: true };
  });
});
