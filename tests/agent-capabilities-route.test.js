'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-capabilities-'));
const workspace = path.join(directory, 'workspace');
process.env.IEXA_WORKSPACE = workspace;
const backend = require('../dist/main/server');
const requests = [];
let server, upstream, endpoint, token, batches = [];
const frame = (value) => `data: ${JSON.stringify(value)}\n\n`;

test.before(async () => {
  upstream = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body || '{}');
    if (!request.stream) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: 'fixture' } }] }));
      return;
    }
    requests.push(request);
    const calls = batches.shift();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (req.url === '/v1/responses') {
      res.write(frame({ type: 'response.output_text.delta', delta: 'verified' }));
      res.end(frame({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 20000, output_tokens: 1 } } }));
      return;
    }
    res.write(frame({ choices: [{ delta: calls
      ? { tool_calls: calls.map((call, index) => ({
        index, id: call.id, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      })) }
      : { content: 'verified' }, finish_reason: null }] }));
    res.end(frame({ choices: [{ delta: {}, finish_reason: calls ? 'tool_calls' : 'stop' }] }) + 'data: [DONE]\n\n');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  server = await backend.startServer(0, false);
  endpoint = `http://127.0.0.1:${server.address().port}`;
  token = backend.getServerCredentials(server).token;
  await api('/api/profiles', 'POST', {
    id: 'fixture', provider: 'custom', model: 'private-alias', apiKey: 'CAPABILITY-FIXTURE-SECRET',
    baseURL: `http://127.0.0.1:${upstream.address().port}`, maxOutputTokens: 512, visionCapability: 'native',
  });
  await api('/api/permissions/mode', 'PUT', { mode: 'full' });
  await api('/api/proactive-mode', 'POST', { proactive: false });
});

test.after(async () => {
  for (const target of [server, upstream]) if (target) {
    target.closeAllConnections();
    await new Promise(resolve => target.close(resolve));
  }
  fs.rmSync(directory, { recursive: true, force: true });
});

async function api(route, method = 'GET', data) {
  const response = await fetch(endpoint + route, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

async function turn(sessionId, calls = []) {
  batches = calls.map(call => [call]);
  const response = await fetch(endpoint + '/api/chat', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, message: 'Exercise the requested tools and verify their results.' }),
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  assert.match(body, /event: done/);
  assert.doesNotMatch(body, /event: error/);
  assert.equal(batches.length, 0);
  return [...body.matchAll(/event: ([^\n]+)\ndata: ([^\n]+)/g)]
    .map(match => ({ type: match[1], data: JSON.parse(match[2]) }));
}

const call = (id, name, args) => ({ id, name, args: { tool_title: id, ...args } });
const contextFile = id => path.join(workspace, '.iexa-session-context', id + '.json');
const withoutDescriptions = value => Array.isArray(value)
  ? value.map(withoutDescriptions)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'description')
      .map(([key, entry]) => [key, withoutDescriptions(entry)]))
    : value;

test('both user conversation modes receive and execute the full tool surface without a project', async () => {
  let standardContract;
  for (const natural of [false, true]) {
    const { session } = await api('/api/sessions', 'POST', { natural, profileId: 'fixture' });
    const destination = path.join(directory, natural ? 'natural.txt' : 'standard.txt');
    const image = path.join(directory, 'fixture.png');
    fs.writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64'));
    const from = requests.length;
    const events = await turn(session.id, [
      call('write', 'file_write', { path: destination, content: 'outside-workspace-evidence' }),
      call('read', 'file_read', { path: destination }),
      call('shell', 'shell_execute', { command: process.platform === 'win32' ? 'ver' : 'uname -s' }),
      call('image', 'read_image', { path: image }),
      call('remember', 'memory_write', { content: natural ? 'NATURAL_MEMORY_FIXTURE_ONLY' : 'STANDARD_MEMORY_FIXTURE_ONLY' }),
      call('recall', 'memory_get', { keywords: 'MEMORY_FIXTURE_ONLY', limit: 10 }),
      call('settings', 'app_settings', { action: 'get' }),
    ]);
    assert.equal(fs.readFileSync(destination, 'utf8'), 'outside-workspace-evidence');
    const results = events.filter(event => event.type === 'tool_result');
    assert.equal(results.length, 7);
    for (const result of results) assert.equal(result.data.success, true, JSON.stringify(result.data));
    const memory = results.find(result => result.data.id === 'recall');
    assert.ok(memory, 'the memory retrieval result is present');
    assert.match(memory.data.output, natural ? /NATURAL_MEMORY_FIXTURE_ONLY/ : /STANDARD_MEMORY_FIXTURE_ONLY/);
    assert.doesNotMatch(memory.data.output, natural ? /STANDARD_MEMORY_FIXTURE_ONLY/ : /NATURAL_MEMORY_FIXTURE_ONLY/);
    const toolRequests = requests.slice(from).filter(request => Array.isArray(request.tools));
    assert.ok(toolRequests.length >= 8);
    for (const request of toolRequests) {
      const names = new Set(request.tools.map(tool => tool.function.name));
      assert.equal(names.size, request.tools.length, 'tool names are unique');
      const contract = withoutDescriptions(request.tools);
      if (!standardContract) standardContract = contract;
      else assert.deepEqual(contract, standardContract, 'both modes expose the same tool parameter contracts');
      for (const name of ['file_read', 'file_write', 'file_edit', 'shell_execute', 'shell_session',
        'web_search', 'browser_fetch', 'read_image', 'app_settings', 'memory_get', 'memory_write',
        'spawn_agent', 'wait_agent', 'bot_create', 'schedule_create']) assert.ok(names.has(name), name);
    }
    const settings = JSON.parse(results.at(-1).data.output);
    assert.equal(settings.permissionMode, 'full');
    assert.equal(settings.effectiveContextWindow, 128000);
    assert.ok(!JSON.stringify(settings).includes('CAPABILITY-FIXTURE-SECRET'));
  }
});

test('tool updates rebase old bindings and usage, including the turn making the update', async () => {
  const { session } = await api('/api/sessions', 'POST', { profileId: 'fixture' });
  await turn(session.id);
  const before = JSON.parse(fs.readFileSync(contextFile(session.id), 'utf8'));
  assert.equal(before.usage.contextWindow, 128000);
  const events = await turn(session.id, [
    call('update', 'app_settings', { action: 'update', contextCompactionLimit: 1000000, compactionThresholdPercent: 80 }),
    call('confirm', 'app_settings', { action: 'get' }),
  ]);
  const results = events.filter(event => event.type === 'tool_result');
  assert.equal(results.length, 2);
  for (const result of results) {
    assert.equal(result.data.success, true, result.data.output);
    const settings = JSON.parse(result.data.output);
    assert.equal(settings.effectiveContextWindow, 1000000);
    assert.equal(settings.sessionModelBinding.contextWindow, 1000000);
    assert.equal(settings.compactThreshold, 800000);
  }
  const sessions = (await api('/api/sessions')).sessions;
  assert.ok(sessions.every(item => item.modelBinding.contextWindow === 1000000));
  for (const item of sessions) {
    const state = JSON.parse(fs.readFileSync(contextFile(item.id), 'utf8'));
    assert.equal(state.usage.contextWindow, 1000000);
    assert.equal(state.usage.compactThreshold, 800000);
    assert.ok(state.usage.usedTokens > 0, 'usage is retained');
  }
  const next = await turn(session.id);
  assert.equal(next.filter(event => event.type === 'context').at(-1).data.contextWindow, 1000000);
  assert.equal((await api('/api/context-compaction')).contextCompactionLimit, 1000000);
});

test('an explicit provider window remains the ceiling after a global capacity change', async () => {
  await api('/api/profiles', 'POST', {
    id: 'limited', provider: 'custom', model: 'limited-alias', apiKey: 'LIMITED-FIXTURE',
    baseURL: `http://127.0.0.1:${upstream.address().port}`, contextWindow: 200000, maxOutputTokens: 512,
  });
  await api('/api/profiles', 'PUT', { activeProfileId: 'limited' });
  const { session } = await api('/api/sessions', 'POST', { profileId: 'limited' });
  await api('/api/context-compaction', 'PUT', { contextCompactionLimit: 2000000 });
  const events = await turn(session.id, [call('limited', 'app_settings', { action: 'get' })]);
  const settings = JSON.parse(events.find(event => event.type === 'tool_result').data.output);
  assert.equal(settings.contextCompactionLimit, 2000000);
  assert.equal(settings.effectiveContextWindow, 200000);
  assert.equal(settings.providerReportedContextWindow, 200000);
  assert.equal(settings.sessionModelBinding.contextWindow, 200000);
});

test('imported Codex alias preserves max effort and Fast on both conversation modes', async () => {
  const reasoningLevels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const profile = {
    id: 'codex-import', name: 'Codex import', provider: 'openai', model: 'mixr-main',
    apiKey: 'IMPORTED-FIXTURE', baseURL: `http://127.0.0.1:${upstream.address().port}`,
    apiMode: 'responses', contextWindow: 1050000, maxOutputTokens: 128000,
    reasoningLevels, fastModeSupported: true, fastModeDefault: true,
  };
  await api('/api/profiles', 'POST', profile);
  await api('/api/profiles', 'PUT', { activeProfileId: profile.id });
  await api('/api/thinking-level', 'PUT', { thinkingLevel: 'max' });
  await api('/api/context-compaction', 'PUT', { contextCompactionLimit: 1000000 });
  const imported = (await api('/api/profiles')).profiles.find(item => item.id === profile.id);
  assert.deepEqual(imported.reasoningLevels, reasoningLevels);
  assert.equal(imported.maxThinkingLevel, 'ultra');
  assert.equal(imported.thinkingWire, 'levels');
  assert.equal(imported.supportsFastMode, true);
  for (const natural of [false, true]) {
    const { session } = await api('/api/sessions', 'POST', { natural, profileId: profile.id });
    if (session.modelBinding.profileId !== profile.id) {
      await api(`/api/sessions/${session.id}/model`, 'PUT', { profileId: profile.id });
      await api(`/api/sessions/${session.id}/fast`, 'PUT', { enabled: true });
    } else assert.equal(session.fastModeEnabled, true);
    const from = requests.length;
    const events = await turn(session.id);
    const request = requests.slice(from).find(item => Array.isArray(item.tools));
    assert.ok(request, 'capture the Agent request independently of background title generation');
    assert.equal(request.model, 'mixr-main', 'retain the live router alias');
    assert.equal(request.reasoning.effort, 'max', 'do not clamp a declared max effort to off or high');
    assert.equal(request.service_tier, 'priority');
    assert.equal(request.max_output_tokens, 128000);
    assert.ok(request.tools.some(tool => tool.name === 'shell_execute'));
    assert.equal(events.filter(event => event.type === 'context').at(-1).data.contextWindow, 1000000);
  }
  await api('/api/profiles', 'POST', { ...profile, apiKey: '', reasoningLevels: undefined, fastModeDefault: undefined });
  const preserved = (await api('/api/profiles')).profiles.find(item => item.id === profile.id);
  assert.deepEqual(preserved.reasoningLevels, reasoningLevels, 'older editors must preserve the imported contract');
  assert.equal(preserved.fastModeDefault, true);
});
