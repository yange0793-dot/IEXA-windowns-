'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const { Readable } = require('node:stream');
const sync = require('../dist/main/webdav-sync');
const { TaskScheduler } = require('../dist/main/tasks/Scheduler');
const { McpManager } = require('../dist/main/mcp/McpManager');
const { handleWebDAVRoute } = require('../dist/main/api/WebDAVRoutes');
const { IexaNativeApi } = require('../scripts/iexa-native-api.cjs');

const flush = () => new Promise(setImmediate);
const at = (hour, minute = 0, day = 7) => new Date(2026, 11, day, hour, minute).getTime();
const messages = content => [{ role: 'user', content, timestamp: 1 }];
const hash = text => crypto.createHash('sha256').update(text).digest('hex');

function scratch(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'iexa-integrations-repair-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(file, value, time) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  if (time !== undefined) fs.utimesSync(file, time / 1000, time / 1000);
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fakeDav() {
  const files = new Map();
  let clock = Date.UTC(2026, 11, 7, 1);
  const missing = () => Object.assign(new Error('fixture not found'), { status: 404 });
  const check = (name, options) => {
    const current = files.get(name), headers = options?.headers || {};
    if ((headers['If-None-Match'] === '*' && current) ||
        (headers['If-Match'] && headers['If-Match'] !== current?.etag) ||
        (headers['If-Unmodified-Since'] && current?.time > Date.parse(headers['If-Unmodified-Since']))) {
      throw Object.assign(new Error('fixture version changed'), { status: 412 });
    }
  };
  const client = {
    files, uploads: [], deletes: [], beforePut: null, onPut: null, onRead: null,
    exists: async () => true,
    createDirectory: async () => {},
    getDirectoryContents: async dir => [...files].filter(([name]) => path.posix.dirname(name) === dir)
      .map(([name, value]) => ({ type: 'file', basename: path.posix.basename(name), size: Buffer.byteLength(value.content) })),
    stat: async name => {
      const file = files.get(name);
      if (!file) throw missing();
      return { type: 'file', size: Buffer.byteLength(file.content), lastmod: new Date(file.time).toUTCString(), etag: file.etag };
    },
    createReadStream: name => Readable.from((async function* () {
      const file = files.get(name);
      if (!file) throw missing();
      const snapshot = file.content;
      if (client.onRead) await client.onRead(name);
      yield Buffer.from(snapshot);
    })()),
    putFileContents: async (name, content, options) => {
      if (client.beforePut) await client.beforePut(name);
      check(name, options);
      client.edit(name, String(content));
      client.uploads.push({ name, content: String(content), headers: options?.headers });
      if (client.onPut) await client.onPut(name);
      return true;
    },
    deleteFile: async (name, options) => {
      check(name, options);
      if (!files.delete(name)) throw missing();
      client.deletes.push({ name, headers: options?.headers });
    },
    edit(name, value, sameTime = false) {
      const content = typeof value === 'string' ? value : JSON.stringify(value);
      const time = sameTime && files.has(name) ? files.get(name).time : (clock += 1000);
      files.set(name, { content, time, etag: `"${hash(content)}"` });
    },
  };
  return client;
}

function davFixture(t) {
  const root = scratch(t), client = fakeDav();
  const sessions = path.join(root, 'sessions');
  fs.mkdirSync(sessions);
  const file = path.join(sessions, 'sess_fixture.json');
  const remote = '/iExA/sessions/sess_fixture.json';
  const settings = path.join(root, 'settings.json'), index = path.join(root, 'sessions-store.json');
  const store = {
    loadProtectedSettings: (file, defaults) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : defaults(),
    saveProtectedSettings: (file, value) => write(file, value),
  };
  const cfg = { url: 'https://fixture.invalid/', username: 'fixture', password: '', enabled: true, autoSync: false, lastSync: 0 };
  const deps = { clientFactory: () => client, settingsStore: store };
  sync.setConfigFile('');
  return { root, client, cfg, deps, sessions, settings, index, file, remote,
    local: () => JSON.parse(fs.readFileSync(file, 'utf8'))[0].content,
    distant: () => JSON.parse(client.files.get(remote).content)[0].content,
    state: () => JSON.parse(fs.readFileSync(path.join(root, '.iexa-webdav-sync-state.json'), 'utf8')).files['session:sess_fixture.json'],
    run: () => sync.syncAll(cfg, root, sessions, settings, index, deps) };
}

async function successfulSync(f) {
  const result = await f.run();
  assert.equal(result.ok, true, result.error);
  return result;
}

async function conflictFixture(t) {
  const f = davFixture(t);
  write(f.file, messages('base'), 1700000000000);
  await successfulSync(f);
  write(f.file, messages('local B'), 1700000010000);
  f.client.edit(f.remote, messages('remote B'));
  const result = await successfulSync(f);
  assert.equal(result.conflicts.length, 1);
  return { ...f, conflict: result.conflicts[0] };
}

test('INT-DAV-01: a save during upload stays dirty and a remote edit cannot overwrite it', async t => {
  for (const remoteEdit of [false, true]) await t.test(remoteEdit ? 'both sides change' : 'only local changes', async t => {
    const f = davFixture(t);
    write(f.file, messages('version A'), 1700000000000);
    f.client.onPut = async name => {
      if (name === f.remote) write(f.file, messages('version B'), 1700000010000);
    };
    await successfulSync(f);
    f.client.onPut = null;
    assert.equal(f.local(), 'version B');
    assert.equal(f.distant(), 'version A');
    if (remoteEdit) f.client.edit(f.remote, messages('version C'));
    const result = await successfulSync(f);
    assert.equal(f.local(), 'version B');
    if (remoteEdit) {
      assert.equal(result.conflicts.length, 1);
      assert.equal(result.downloaded, 0);
      assert.equal(f.distant(), 'version C');
    } else {
      assert.equal(result.uploaded, 1);
      assert.equal(f.distant(), 'version B');
      assert.equal(result.conflicts.length, 0);
    }
    t.diagnostic(JSON.stringify({ result, local: f.local(), remote: f.distant() }));
  });
});

test('INT-DAV-02: adopting a saved conflict copy does not confirm a later remote version', async t => {
  const f = await conflictFixture(t);
  f.client.edit(f.remote, messages('remote C'));
  const result = await sync.resolveSyncConflict(f.cfg, f.root, f.conflict.id, 'remote', undefined, f.deps);
  assert.equal(result.status, 'resolved');
  assert.equal(f.local(), 'remote B');
  const next = await successfulSync(f);
  assert.equal(next.downloaded, 1);
  assert.equal(next.conflicts.length, 0);
  assert.equal(f.local(), 'remote C');
  assert.equal(f.distant(), 'remote C');
  t.diagnostic(JSON.stringify({ selectedSavedCopy: 'remote B', next, converged: f.local() }));
});

test('INT-DAV-03: unchanged conflicts retain one pending ID and one saved copy', async t => {
  const f = await conflictFixture(t);
  const repeats = [await successfulSync(f), await successfulSync(f)];
  assert.deepEqual(repeats.map(result => result.conflicts.map(item => item.id)), [[f.conflict.id], [f.conflict.id]]);
  assert.equal(sync.listSyncConflicts(f.root).length, 1);
  assert.equal(fs.readdirSync(path.join(f.root, '.iexa-sync-conflicts')).filter(name => name.includes('.remote.') && !name.endsWith('.bak')).length, 1);
  write(f.file, messages('local C'), 1700000020000);
  const changed = await successfulSync(f);
  assert.notEqual(changed.conflicts[0].id, f.conflict.id, 'a different pair of contents remains a distinct conflict');
  t.diagnostic(JSON.stringify({ repeatIds: repeats.map(result => result.conflicts[0].id), pendingAfterNewVersion: sync.listSyncConflicts(f.root).length }));
});

test('INT-DAV-04: deleting a synchronized conversation removes its remote bytes and index entry', async t => {
  const f = davFixture(t);
  const session = { id: 'sess_fixture', title: 'fixture', created: 1, updated: 1, messageCount: 1 };
  write(f.file, messages('deleted conversation'), 1700000000000);
  write(f.index, { sessions: [session], activeSessionId: session.id }, 1700000000000);
  await successfulSync(f);
  fs.unlinkSync(f.file);
  write(f.index, { sessions: [], activeSessionId: '' }, 1700000010000);
  const result = await successfulSync(f);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(f.client.files.has(f.remote), false);
  assert.equal(f.client.deletes.length, 1);
  assert.deepEqual(JSON.parse(f.client.files.get('/iExA/sessions-store.json').content).sessions, []);
  const settled = await successfulSync(f);
  assert.equal(settled.uploaded + settled.downloaded + settled.conflicts.length, 0);
  t.diagnostic(JSON.stringify({ result, deletionRetained: true, settled }));
});

async function routeFixture(body, configured) {
  const observed = [];
  const req = Readable.from([JSON.stringify(body)]);
  req.method = 'POST';
  const res = { writeHead(status) { this.status = status; }, end(value) { this.body = JSON.parse(value); } };
  assert.equal(await handleWebDAVRoute(req, res, new URL('http://127.0.0.1/api/webdav/test'), {
    loadConfig: () => ({ ...configured }), maskPassword: () => 'masked-fixture',
    testConnection: async config => { observed.push(config); return { ok: true }; },
  }), true);
  return { ...res, observed };
}

test('INT-DAV-05: connection tests resolve unchanged mask and blank password from saved credentials', async t => {
  const configured = { url: 'https://fixture.invalid/', username: 'fixture', password: 'synthetic-saved-password' };
  for (const password of ['masked-fixture', '', undefined]) {
    const result = await routeFixture({ ...configured, password }, configured);
    assert.equal(result.status, 200);
    assert.equal(result.observed[0].password, configured.password);
    assert.equal(JSON.stringify(result.body).includes(configured.password), false);
  }
  for (const patch of [{ url: 'https://other.invalid/' }, { username: 'other' }]) {
    const result = await routeFixture({ ...configured, ...patch, password: 'masked-fixture' }, configured);
    assert.equal(result.status, 400);
    assert.equal(result.observed.length, 0, 'saved secret stays bound to its endpoint and account');
  }
  const changed = await routeFixture({ ...configured, url: 'https://other.invalid/', password: 'synthetic-replacement' }, configured);
  assert.equal(changed.status, 200);
  assert.equal(changed.observed[0].password, 'synthetic-replacement');
  t.diagnostic('unchanged mask/empty/omitted: saved credential; edited destination without password: no transport call');
});

function schedulerFixture(t, gate) {
  const root = scratch(t), sent = [], file = path.join(root, 'tasks.json');
  let now = at(8, 59);
  const options = { file, now: () => now, log: () => {}, host: {
    createSession: async input => input.title,
    bindSession: () => {},
    sendPrompt: async (id, prompt) => { sent.push({ id, prompt }); if (id === 'blocker' && gate) await gate.promise; },
  } };
  const scheduler = new TaskScheduler(options);
  t.after(() => scheduler.stop());
  const input = title => ({ title, prompt: title, profileId: 'fixture', schedule: { frequency: 'daily', time: '09:00' } });
  return { scheduler, file, sent, options, input, setNow: value => { now = value; } };
}

test('INT-SCH-01: deleted, disabled or rescheduled queued occurrences do not execute', async t => {
  for (const action of ['delete', 'disable', 'reschedule']) await t.test(action, async t => {
    const gate = deferred(), f = schedulerFixture(t, gate);
    const victim = f.scheduler.create(f.input('victim'));
    f.scheduler.create(f.input('blocker'));
    f.setNow(at(9));
    const ticking = f.scheduler.tick();
    t.after(async () => { gate.resolve(); await ticking; });
    await flush();
    assert.deepEqual(f.sent.map(item => item.id), ['blocker']);
    if (action === 'delete') f.scheduler.remove(victim.id);
    else f.scheduler.update(victim.id, action === 'disable' ? { enabled: false } : { schedule: { frequency: 'daily', time: '18:00' } });
    gate.resolve();
    await ticking;
    assert.deepEqual(f.sent.map(item => item.id), ['blocker']);
    const disk = JSON.parse(fs.readFileSync(f.file, 'utf8')).tasks;
    assert.equal(disk.find(item => item.id === victim.id)?.runCount || 0, 0);
    if (action === 'reschedule') {
      assert.equal(f.scheduler.find(victim.id).nextRunAt, at(18));
      f.setNow(at(18));
      await f.scheduler.tick();
      assert.deepEqual(f.sent.map(item => item.id), ['blocker', 'victim']);
    }
    t.diagnostic(JSON.stringify({ action, sent: f.sent.map(item => item.id) }));
  });
});

test('INT-SCH-02: launching five minutes after an offline slot records missed without replay', async t => {
  const f = schedulerFixture(t);
  f.scheduler.create(f.input('offline'));
  f.setNow(at(9, 5));
  const restarted = new TaskScheduler(f.options);
  t.after(() => restarted.stop());
  restarted.start();
  await flush();
  restarted.stop();
  assert.equal(f.sent.length, 0);
  assert.equal(restarted.list()[0].lastStatus, 'missed');
  assert.equal(restarted.list()[0].nextRunAt, at(9, 0, 8));
  t.diagnostic(JSON.stringify({ sendCount: f.sent.length, lastStatus: restarted.list()[0].lastStatus, nextRunAt: restarted.list()[0].nextRunAt }));
});

test('INT-SCH-03: startup recovery immediately persists and publishes missed status', async t => {
  const f = schedulerFixture(t);
  f.scheduler.create(f.input('offline'));
  f.setNow(at(10));
  const restarted = new TaskScheduler(f.options), events = [];
  t.after(() => restarted.stop());
  restarted.onChange(task => events.push(task));
  restarted.start();
  const disk = JSON.parse(fs.readFileSync(f.file, 'utf8')).tasks[0];
  assert.equal(disk.lastStatus, 'missed');
  assert.equal(disk.nextRunAt, at(9, 0, 8));
  assert.deepEqual(events.map(task => task.lastStatus), ['missed']);
  restarted.stop();
  const again = new TaskScheduler(f.options);
  t.after(() => again.stop());
  assert.equal(again.list()[0].lastStatus, disk.lastStatus);
  assert.equal(again.list()[0].nextRunAt, disk.nextRunAt);
  assert.equal(f.sent.length, 0);
  t.diagnostic(JSON.stringify({ diskStatus: disk.lastStatus, restartNext: again.list()[0].nextRunAt, events: events.length }));
});

test('INT-EXT-01: native API rejects failed and unknown terminals without retrying chat', async t => {
  const cases = [
    ...['maxTokens', 'refusal', 'toolUse', 'error', 'cancelled', 'canceled'].map(stopReason => ({ terminal: { stopReason }, code: 'TURN_FAILED', stopReason })),
    ...[{}, null, [], { stopReason: 1 }, { stopReason: 'futureUnknown' }].map(terminal => ({ terminal, code: 'DELIVERY_UNKNOWN' })),
    ...['endTurn', 'end_turn'].map(stopReason => ({ terminal: { stopReason }, success: true })),
  ];
  for (const item of cases) await t.test(JSON.stringify(item.terminal), async t => {
    let posts = 0;
    const api = new IexaNativeApi({ token: 'synthetic_fixture_token_12345', request: async (_url, options) => {
      if (options.method !== 'POST') return Response.json({ session: { id: 'sess_fixture' }, messages: [] });
      posts++;
      return new Response(`event: done\ndata: ${JSON.stringify(item.terminal)}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
    } });
    const sending = api.send({ sessionId: 'sess_fixture', messageId: 'fixture_id', message: 'isolated fixture', mode: 'chat' });
    if (item.success) {
      const result = await sending;
      assert.equal(result.status, 'turn_completed');
      assert.equal(result.acknowledged, false);
    } else await assert.rejects(sending, error => error.code === item.code && error.messageId === 'fixture_id' &&
      (item.stopReason === undefined || error.stopReason === item.stopReason));
    assert.equal(posts, 1);
    t.diagnostic(JSON.stringify({ terminal: item.terminal, outcome: item.success ? 'turn_completed' : item.code, posts }));
  });
});

async function mcpFixture(t, respond) {
  const observed = [], sockets = new Set();
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = JSON.parse(Buffer.concat(chunks));
      observed.push({ payload, headers: req.headers });
      if (payload.method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
      const values = {
        initialize: { protocolVersion: '2025-03-26', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'fixture', version: '1' } },
        'tools/list': { tools: [{ name: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } }] },
        'resources/list': { resources: [{ uri: 'fixture://note', name: 'note' }] },
        'tools/call': { content: [{ type: 'text', text: payload.params?.arguments?.text || '' }] },
        'resources/read': { contents: [{ uri: 'fixture://note', text: 'fixture resource' }] },
      };
      await respond({ req, res, payload, result: values[payload.method], response: { jsonrpc: '2.0', id: payload.id, result: values[payload.method] } });
    } catch (error) { res.destroy(error); }
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const manager = new McpManager(path.join(scratch(t), 'mcp.json'));
  const added = manager.add({ name: 'fixture', transport: 'http', enabled: true, url: `http://127.0.0.1:${server.address().port}` });
  t.after(async () => {
    manager.disconnect(added.id);
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  return { manager, id: added.id, observed };
}

test('INT-MCP-01: HTTP SSE initializes, discovers tools and resources, calls and reads', { timeout: 5000 }, async t => {
  const f = await mcpFixture(t, async ({ res, response }) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
  });
  assert.equal((await f.manager.connect(f.id)).status, 'connected');
  assert.equal((await f.manager.callTool(f.id, 'echo', { text: 'fixture answer' })).content[0].text, 'fixture answer');
  assert.equal((await f.manager.readResource(f.id, 'fixture://note')).contents[0].text, 'fixture resource');
  await assert.rejects(f.manager.callTool(f.id, 'echo', { text: 1 }), /invalid type/);
  assert.equal(f.observed.filter(item => item.payload.method === 'tools/call').length, 1);
  assert.match(f.observed[0].headers.accept, /text\/event-stream/);
  t.diagnostic(JSON.stringify({ methods: f.observed.map(item => item.payload.method), status: f.manager.list()[0].status }));
});

test('CONTROL-DAV: a local save while reading a download creates a conflict', async t => {
  const f = davFixture(t);
  write(f.file, messages('base'), 1700000000000);
  await successfulSync(f);
  f.client.edit(f.remote, messages('remote change'));
  f.client.onRead = async name => { if (name === f.remote) write(f.file, messages('saved during download'), 1700000010000); };
  const result = await successfulSync(f);
  assert.equal(result.downloaded, 0);
  assert.equal(result.conflicts.length, 1);
  assert.equal(f.local(), 'saved during download');
  assert.equal(JSON.parse(fs.readFileSync(result.conflicts[0].remoteCopyPath, 'utf8'))[0].content, 'remote change');
});

test('CONTROL-DAV: unchanged mtimes cannot hide content edits and failed conditional writes stay failed', async t => {
  const f = davFixture(t);
  write(f.file, messages('base'), 1700000000000);
  await successfulSync(f);
  const original = f.state();
  write(f.file, messages('local same time'), 1700000000000);
  f.client.edit(f.remote, messages('remote same time'), true);
  assert.equal((await successfulSync(f)).conflicts.length, 1);
  assert.deepEqual(f.state(), original);
  const g = davFixture(t);
  write(g.file, messages('base'), 1700000000000);
  await successfulSync(g);
  write(g.file, messages('local change'), 1700000010000);
  g.client.beforePut = async name => { g.client.edit(name, messages('raced remote')); };
  const result = await g.run();
  assert.equal(result.ok, false);
  assert.equal(g.local(), 'local change');
  assert.equal(g.distant(), 'raced remote');
  g.client.beforePut = null;
  assert.equal((await successfulSync(g)).conflicts.length, 1);
});

test('CONTROL-DAV: delete versus remote modification remains a conflict and preserves the remote index', async t => {
  const f = davFixture(t);
  const index = { sessions: [{ id: 'sess_fixture', title: 'fixture', created: 1, updated: 1, messageCount: 1 }], activeSessionId: 'sess_fixture' };
  write(f.file, messages('base'), 1700000000000);
  write(f.index, index, 1700000000000);
  await successfulSync(f);
  fs.unlinkSync(f.file);
  write(f.index, { sessions: [], activeSessionId: '' }, 1700000010000);
  f.client.edit(f.remote, messages('remote B'));
  const result = await successfulSync(f);
  assert.equal(result.conflicts.length, 1);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(f.distant(), 'remote B');
  assert.equal(JSON.parse(f.client.files.get('/iExA/sessions-store.json').content).sessions.length, 1);
  await sync.resolveSyncConflict(f.cfg, f.root, result.conflicts[0].id, 'local', undefined, f.deps);
  await successfulSync(f);
  assert.equal(f.client.files.has(f.remote), false);
  assert.equal(JSON.parse(f.client.files.get('/iExA/sessions-store.json').content).sessions.length, 0);
});

test('CONTROL-DAV: remote deletion removes unchanged local bytes and backup; concurrent local edit is preserved', async t => {
  for (const edit of [false, true]) {
    const f = davFixture(t);
    write(f.file, messages('base'), 1700000000000);
    await successfulSync(f);
    write(f.file + '.bak', messages('backup'));
    if (edit) write(f.file, messages('local B'), 1700000010000);
    f.client.files.delete(f.remote);
    const result = await successfulSync(f);
    if (edit) {
      assert.equal(result.conflicts.length, 1);
      assert.equal(f.local(), 'local B');
      assert.equal(sync.previewSyncConflict(f.root, result.conflicts[0].id).mergeable, false);
      await sync.resolveSyncConflict(f.cfg, f.root, result.conflicts[0].id, 'remote', undefined, f.deps);
    } else assert.equal(result.downloaded, 1);
    assert.equal(fs.existsSync(f.file), false);
    assert.equal(fs.existsSync(f.file + '.bak'), false);
    assert.equal((await successfulSync(f)).conflicts.length, 0);
  }
});

test('CONTROL-DAV: local and manual merge choices converge, while newer remote versions block stale uploads', async t => {
  for (const resolution of ['local', 'merge']) {
    const f = await conflictFixture(t);
    const content = resolution === 'merge' ? JSON.stringify(messages('merged')) : undefined;
    await sync.resolveSyncConflict(f.cfg, f.root, f.conflict.id, resolution, content, f.deps);
    assert.equal(f.local(), resolution === 'merge' ? 'merged' : 'local B');
    assert.equal(f.local(), f.distant());
    const result = await successfulSync(f);
    assert.equal(result.uploaded + result.downloaded + result.conflicts.length, 0);
    assert.equal(sync.listSyncConflicts(f.root).length, 0);
    const g = await conflictFixture(t);
    g.client.edit(g.remote, messages('remote C'));
    await assert.rejects(sync.resolveSyncConflict(g.cfg, g.root, g.conflict.id, resolution, content, g.deps));
    assert.equal(g.distant(), 'remote C');
    assert.equal(sync.listSyncConflicts(g.root).length, 1);
  }
});

test('CONTROL-DAV: a save during a manual merge upload stays dirty', async t => {
  const f = await conflictFixture(t);
  f.client.onPut = async () => write(f.file, messages('saved during merge'), 1700000020000);
  await sync.resolveSyncConflict(f.cfg, f.root, f.conflict.id, 'merge', JSON.stringify(messages('merged')), f.deps);
  f.client.onPut = null;
  assert.equal(f.local(), 'saved during merge');
  assert.equal(f.distant(), 'merged');
  assert.equal((await successfulSync(f)).uploaded, 1);
  assert.equal(f.distant(), 'saved during merge');
});

test('CONTROL-DAV: settings preferences sync without importing profiles, credentials or policy', async t => {
  const f = davFixture(t);
  const local = { thinkingLevel: 'low', profiles: [{ id: 'fixture-local', apiKey: 'synthetic-only-key' }], permissionMode: 'readOnly', activeProfileId: 'fixture-local' };
  write(f.settings, local, 1700000000000);
  await successfulSync(f);
  const exported = JSON.parse(f.client.files.get('/iExA/settings.json').content);
  assert.deepEqual(exported, { kind: 'iexa-settings', version: 1, preferences: { thinkingLevel: 'low' } });
  f.client.edit('/iExA/settings.json', { thinkingLevel: 'high', profiles: [{ id: 'foreign', apiKey: 'synthetic-foreign-key' }], permissionMode: 'full' });
  await successfulSync(f);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.settings, 'utf8')), { ...local, thinkingLevel: 'high' });
});

test('CONTROL-SCH: online grace still runs due work and an in-flight reschedule survives completion', async t => {
  const gate = deferred(), f = schedulerFixture(t, gate);
  const task = f.scheduler.create(f.input('blocker'));
  f.setNow(at(9, 5));
  const ticking = f.scheduler.tick();
  t.after(async () => { gate.resolve(); await ticking; });
  await flush();
  assert.equal(f.sent.length, 1);
  f.scheduler.update(task.id, { schedule: { frequency: 'daily', time: '18:00' } });
  gate.resolve();
  await ticking;
  assert.equal(f.scheduler.find(task.id).nextRunAt, at(18));
  assert.equal(f.scheduler.find(task.id).lastStatus, 'ok');
  assert.equal(f.scheduler.find(task.id).runCount, 1);
});

test('CONTROL-MCP: fragmented multiline SSE handles UTF-8, CRLF, notifications and IDs without waiting for EOF', { timeout: 5000 }, async t => {
  const f = await mcpFixture(t, async ({ res, response, payload }) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Mcp-Session-Id': 'fixture-session' });
    const wrong = { jsonrpc: '2.0', id: response.id + 100, result: {} };
    const text = payload.method === 'tools/call' ? { ...response, result: { content: [{ type: 'text', text: 'fragmented \u4e2d\u6587' }] } } : response;
    const json = JSON.stringify(text);
    const comma = json.indexOf(',');
    const bytes = Buffer.from(`: keepalive\r\nevent: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\r\n\r\ndata: ${JSON.stringify(wrong)}\r\n\r\ndata: ${json.slice(0, comma + 1)}\r\ndata: ${json.slice(comma + 1)}\r\n\r\n`);
    for (let i = 0; i < bytes.length && !res.destroyed; i += 3) { res.write(bytes.subarray(i, i + 3)); await flush(); }
  });
  assert.equal((await f.manager.connect(f.id)).status, 'connected');
  assert.equal((await f.manager.callTool(f.id, 'echo', { text: 'fixture' })).content[0].text, 'fragmented \u4e2d\u6587');
  for (const item of f.observed.slice(1)) {
    assert.equal(item.headers['mcp-session-id'], 'fixture-session');
    assert.equal(item.headers['mcp-protocol-version'], '2025-03-26');
  }
});

test('CONTROL-MCP: JSON transport and reconnect remain usable', { timeout: 5000 }, async t => {
  const f = await mcpFixture(t, async ({ res, response }) => {
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(response));
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await f.manager.connect(f.id)).status, 'connected');
    assert.equal((await f.manager.callTool(f.id, 'echo', { text: 'json answer' })).content[0].text, 'json answer');
    assert.equal(f.manager.disconnect(f.id).status, 'disconnected');
  }
});

test('CONTROL-MCP: wrong IDs, missing result, premature EOF and oversized SSE fail explicitly', { timeout: 5000 }, async t => {
  for (const failure of ['wrong-id', 'missing-result', 'eof', 'oversize']) {
    const f = await mcpFixture(t, async ({ res, response }) => {
      res.writeHead(200, { 'Content-Type': failure === 'wrong-id' || failure === 'missing-result' ? 'application/json' : 'text/event-stream' });
      if (failure === 'wrong-id') res.end(JSON.stringify({ ...response, id: response.id + 1 }));
      else if (failure === 'missing-result') res.end(JSON.stringify({ jsonrpc: '2.0', id: response.id }));
      else if (failure === 'eof') res.end('data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n');
      else res.end(':' + 'x'.repeat(8 * 1024 * 1024 + 1));
    });
    const result = await f.manager.connect(f.id);
    assert.equal(result.status, 'error');
    assert.match(result.error, failure === 'wrong-id' ? /ID/ : failure === 'missing-result' ? /result/ : failure === 'eof' ? /matching result/ : /8 MB/);
  }
});

test('CONTROL-MCP: abort and disconnect close outstanding HTTP streams without replay', { timeout: 5000 }, async t => {
  for (const action of ['abort', 'disconnect']) {
    const started = deferred(), closed = deferred();
    const f = await mcpFixture(t, async ({ res, payload, response }) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (payload.method !== 'tools/call') { res.end(`data: ${JSON.stringify(response)}\n\n`); return; }
      res.write(': waiting\n\n');
      res.on('close', closed.resolve);
      started.resolve();
    });
    assert.equal((await f.manager.connect(f.id)).status, 'connected');
    const controller = new AbortController();
    const pending = f.manager.callTool(f.id, 'echo', { text: 'fixture' }, controller.signal);
    const rejected = assert.rejects(pending, /fixture abort|\u65ad\u5f00/);
    await started.promise;
    if (action === 'abort') controller.abort(new Error('fixture abort'));
    else f.manager.disconnect(f.id);
    await rejected;
    await closed.promise;
    assert.equal(f.observed.filter(item => item.payload.method === 'tools/call').length, 1);
  }
});

test('CONTROL-MCP: stdio initialize and tool calls retain the existing transport behavior', { timeout: 5000 }, async t => {
  const manager = new McpManager(path.join(scratch(t), 'mcp.json'));
  const script = `
    const lines = require('node:readline').createInterface({ input: process.stdin });
    lines.on('line', line => {
      const p = JSON.parse(line);
      if (p.id === undefined) return;
      const values = { initialize: { serverInfo: { name: 'fixture' } },
        'tools/list': { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] },
        'resources/list': { resources: [] }, 'tools/call': { content: [{ type: 'text', text: p.params?.arguments?.text }] } };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: p.id, result: values[p.method] }) + '\\n');
    });`;
  const added = manager.add({ name: 'fixture', transport: 'stdio', command: process.execPath, args: ['-e', script], enabled: true });
  t.after(() => manager.disconnect(added.id));
  assert.equal((await manager.connect(added.id)).status, 'connected');
  assert.equal((await manager.callTool(added.id, 'echo', { text: 'stdio answer' })).content[0].text, 'stdio answer');
});
