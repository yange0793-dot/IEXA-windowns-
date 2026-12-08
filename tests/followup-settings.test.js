'use strict';

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const ts = require('typescript');

// Load the affected source and its runtime dependencies without a shared dist build.
const previousTsLoader = require.extensions['.ts'];
require.extensions['.ts'] = (module, filename) => {
  const result = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    reportDiagnostics: true,
  });
  const errors = (result.diagnostics || []).filter(item => item.category === ts.DiagnosticCategory.Error);
  assert.equal(errors.length, 0, ts.formatDiagnosticsWithColorAndContext(errors, {
    getCanonicalFileName: file => file, getCurrentDirectory: () => process.cwd(), getNewLine: () => '\n',
  }));
  module._compile(result.outputText, filename);
};

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-followup-settings-'));
process.env.IEXA_WORKSPACE = path.join(directory, 'workspace');
const secretStore = require('../src/main/security/SecretStore.ts');
const fixtureStore = secretStore.createProtectedSettingsStore({
  id: 'followup-settings-fixture',
  encrypt: value => Buffer.from(value), decrypt: value => Buffer.from(value),
});
mock.method(secretStore, 'loadProtectedSettings', fixtureStore.loadProtectedSettings);
mock.method(secretStore, 'saveProtectedSettings', fixtureStore.saveProtectedSettings);
const runtimeModule = require('../src/main/runtime/AgentRuntime.ts');
const OriginalRuntime = runtimeModule.AgentRuntime;
const configs = new Map();
runtimeModule.AgentRuntime = class extends OriginalRuntime {
  constructor(config) { super(config); configs.set(config.sessionId, config); }
};
const backend = require('../src/main/server.ts');
const settingsFile = path.join(process.env.IEXA_WORKSPACE, '.iexa-settings.json');
const requests = [];
let server, upstream, endpoint, token, baseURL;
const defaults = { fastModeDefault: true, imageCompressionEnabled: true, imageHistoryUserTurns: 1, subAgentProfileId: '' };
const profiles = [
  { id: 'followup-main', name: 'Main', model: 'fixture-main', apiMode: 'chat_completions', maxOutputTokens: 2048, contextWindow: 200000, visionCapability: 'native' },
  { id: 'followup-child', name: 'Child', model: 'gpt-fixture-child', apiMode: 'responses', fastModeSupported: true, maxOutputTokens: 512, contextWindow: 128000, visionCapability: 'text', userAgent: 'ChildFixture/1.0' },
  { id: 'followup-no-fast', name: 'No Fast', model: 'gpt-fixture-standard', apiMode: 'responses', maxOutputTokens: 512 },
  { id: 'followup-chat-fast', name: 'Chat Fast', model: 'gpt-fixture-chat', apiMode: 'chat_completions', fastModeSupported: true, maxOutputTokens: 512 },
];

async function request(route, method = 'GET', data) {
  return fetch(endpoint + route, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }), signal: AbortSignal.timeout(20000),
  });
}

async function api(route, method = 'GET', data, status = 200) {
  const response = await request(route, method, data);
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  return result;
}

function settingsFrom(result) {
  return Object.fromEntries(Object.keys(defaults).map(field => [field, result[field]]));
}

async function saveProfile(profile) {
  return api('/api/profiles', 'POST', {
    ...profile, provider: 'custom', apiKey: 'FOLLOWUP-FIXTURE-' + profile.id, baseURL,
  });
}

async function createSession(data = {}) {
  const { session } = await api('/api/sessions', 'POST', data);
  await api('/api/sessions/' + session.id, 'PUT', { title: 'Followup fixture ' + session.id });
  return session;
}

async function chat(session) {
  const response = await request('/api/chat', 'POST', { sessionId: session.id, message: 'FOLLOWUP_FIXTURE' });
  const stream = await response.text();
  assert.equal(response.status, 200, stream);
  assert.match(stream, /event: done\r?\n/);
  assert.doesNotMatch(stream, /event: (?:error|cancelled)\r?\n/);
  return configs.get(session.id);
}

function respond(res, route, body) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  if (route.endsWith('/responses')) {
    res.end('data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: 'FOLLOWUP_OK' }) + '\n\n'
      + 'data: ' + JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 12, output_tokens: 4 } } }) + '\n\n');
  } else {
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'FOLLOWUP_OK' }, finish_reason: null }] }) + '\n\n'
      + 'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 4 } }) + '\n\ndata: [DONE]\n\n');
  }
}

test.before(async () => {
  upstream = http.createServer((req, res) => {
    let data = '';
    req.on('data', chunk => { data += chunk; });
    req.on('end', () => {
      const body = JSON.parse(data || '{}');
      requests.push({ route: req.url, headers: req.headers, body });
      respond(res, req.url, body);
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  baseURL = 'http://127.0.0.1:' + upstream.address().port;
  server = await backend.startServer(0, false);
  endpoint = 'http://127.0.0.1:' + server.address().port;
  token = backend.getServerCredentials(server).token;
  assert.deepEqual(settingsFrom(await api('/api/profiles')), defaults);
  for (const profile of profiles) await saveProfile(profile);
  await api('/api/proactive-mode', 'POST', { proactive: false });
  await api('/api/appearance', 'PUT', { noticeEnabled: false });
  await api('/api/thinking-level', 'PUT', { thinkingLevel: 'max' });
  await api('/api/context-compaction', 'PUT', { contextCompactionLimit: 1000000 });
  await api('/api/permissions/mode', 'PUT', { mode: 'full' });
});

test.beforeEach(async () => {
  await api('/api/profiles', 'PUT', { ...defaults, activeProfileId: profiles[0].id });
});

test.after(async () => {
  try {
    // Job persistence is debounced by 150 ms.
    await new Promise(resolve => setTimeout(resolve, 200));
    for (const target of [server, upstream]) if (target) {
      await new Promise((resolve, reject) => {
        target.close(error => error ? reject(error) : resolve());
        target.closeAllConnections();
      });
    }
  } finally {
    runtimeModule.AgentRuntime = OriginalRuntime;
    mock.restoreAll();
    if (previousTsLoader) require.extensions['.ts'] = previousTsLoader;
    else delete require.extensions['.ts'];
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('profile settings persist partial updates and explicit false/zero without changing existing profiles', async () => {
  const before = await api('/api/profiles');
  const selected = { fastModeDefault: false, imageCompressionEnabled: false, imageHistoryUserTurns: 0, subAgentProfileId: profiles[1].id };
  assert.deepEqual(settingsFrom(await api('/api/profiles', 'PUT', selected)), selected);
  const after = await api('/api/profiles');
  assert.deepEqual(settingsFrom(after), selected);
  assert.deepEqual(after.profiles, before.profiles);
  assert.equal(after.activeProfileId, before.activeProfileId);
  assert.equal(after.thinkingLevel, 'max');
  assert.equal(after.contextCompactionLimit, 1000000);
  const persisted = fixtureStore.loadProtectedSettings(settingsFile, () => ({}));
  assert.deepEqual(settingsFrom(persisted), selected);
  assert.equal(persisted.permissionMode, 'full');
  assert.equal(persisted.profiles.length, profiles.length);
  assert.equal(persisted.profiles[1].apiKey, 'FOLLOWUP-FIXTURE-' + profiles[1].id);
  await api('/api/profiles', 'PUT', { activeProfileId: profiles[2].id });
  assert.deepEqual(settingsFrom(await api('/api/profiles')), selected);
  await api('/api/profiles', 'PUT', { imageHistoryUserTurns: 3, subAgentProfileId: '  ' + profiles[0].id + '  ' });
  assert.deepEqual(settingsFrom(await api('/api/profiles')), { ...selected, imageHistoryUserTurns: 3, subAgentProfileId: profiles[0].id });
});

test('invalid setting types, counts and missing profiles reject the entire update', async () => {
  const before = await api('/api/profiles');
  const invalid = [
    null, [], 'settings',
    { fastModeDefault: 'false' }, { fastModeDefault: 0 }, { fastModeDefault: null },
    { imageCompressionEnabled: 'true' }, { imageCompressionEnabled: null },
    ...[-1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1].map(imageHistoryUserTurns => ({ imageHistoryUserTurns })),
    { subAgentProfileId: null }, { subAgentProfileId: 3 }, { subAgentProfileId: 'missing' },
    { activeProfileId: 3 },
  ];
  for (const body of invalid) {
    await api('/api/profiles', 'PUT', body && !Array.isArray(body) && typeof body === 'object'
      ? { imageCompressionEnabled: false, ...body } : body, 400);
    assert.deepEqual(await api('/api/profiles'), before, JSON.stringify(body));
  }
  await api('/api/profiles', 'PUT', { imageCompressionEnabled: false, activeProfileId: 'missing' }, 404);
  assert.deepEqual(await api('/api/profiles'), before);
});

test('new sessions default Fast only for opted-in endpoints and retain an explicit false', async () => {
  const eligible = await createSession({ profileId: profiles[1].id });
  assert.equal(eligible.fastModeEnabled, true);
  await chat(eligible);
  assert.equal(requests.at(-1).body.service_tier, 'priority');
  for (const profile of [profiles[0], profiles[2], profiles[3]]) {
    assert.equal((await createSession({ profileId: profile.id })).fastModeEnabled, false);
  }
  const disabled = await createSession({ profileId: profiles[1].id, fastModeEnabled: false });
  assert.equal(disabled.fastModeEnabled, false);
  await chat(disabled);
  assert.equal(requests.at(-1).body.service_tier, undefined);
  await api('/api/profiles', 'PUT', { fastModeDefault: false });
  assert.equal((await createSession({ profileId: profiles[1].id })).fastModeEnabled, false);
  assert.equal((await api('/api/sessions/' + eligible.id)).session.fastModeEnabled, true);
  assert.equal((await api('/api/sessions/' + disabled.id)).session.fastModeEnabled, false);
  await api('/api/sessions', 'POST', { profileId: profiles[0].id, fastModeEnabled: true }, 400);
  await api('/api/sessions', 'POST', { profileId: profiles[1].id, fastModeEnabled: 'false' }, 400);
});

test('the first explicit model selection applies the Fast default without overwriting false', async () => {
  const unselected = await createSession();
  assert.equal(unselected.fastModeEnabled, undefined);
  const bound = await api('/api/sessions/' + unselected.id + '/model', 'PUT', { profileId: profiles[1].id });
  assert.equal(bound.session.fastModeEnabled, true);
  const disabled = await createSession({ fastModeEnabled: false });
  const selected = await api('/api/sessions/' + disabled.id + '/model', 'PUT', { profileId: profiles[1].id });
  assert.equal(selected.session.fastModeEnabled, false);
  await api('/api/sessions/' + selected.session.id + '/model', 'PUT', { profileId: profiles[0].id });
  assert.equal((await api('/api/sessions/' + selected.session.id)).session.fastModeEnabled, false);
});

test('an independent child uses its selected provider, limits, vision, Fast and usage profile', async () => {
  await api('/api/profiles', 'PUT', { subAgentProfileId: profiles[1].id, imageHistoryUserTurns: 2 });
  const session = await createSession({ profileId: profiles[0].id });
  const config = await chat(session);
  assert.equal(config.profileId, profiles[0].id);
  assert.equal(config.profileName, profiles[0].name);
  assert.equal(config.imageHistoryUserTurns, 2);
  assert.equal(config.subAgentProfileId, profiles[1].id);
  assert.equal(config.subAgentProfileName, profiles[1].name);
  assert.equal(config.subAgentMaxTokens, 512);
  assert.equal(config.subAgentContextWindow, 128000);
  assert.equal(config.subAgentDesktopCaptureFrames, false);
  assert.equal(config.desktopCaptureFrames, true);
  assert.notEqual(config.subAgentProvider, config.provider);
  const mainCall = requests.at(-1);
  assert.equal(mainCall.body.model, profiles[0].model);
  assert.equal(mainCall.body.service_tier, undefined);
  let usage;
  for await (const event of config.subAgentProvider.streamMessage([
    { role: 'user', parts: [{ type: 'text', text: 'CHILD_FIXTURE' }] },
  ], '', [], config.subAgentMaxTokens)) if (event.type === 'usage') usage = event.usage;
  const childCall = requests.at(-1);
  assert.equal(childCall.route, '/v1/responses');
  assert.equal(childCall.body.model, profiles[1].model);
  assert.equal(childCall.headers.authorization, 'Bearer FOLLOWUP-FIXTURE-' + profiles[1].id);
  assert.equal(childCall.headers['user-agent'], profiles[1].userAgent);
  assert.equal(childCall.body.service_tier, 'priority');
  assert.equal(childCall.body.max_output_tokens, 512);
  assert.ok(usage);
  config.onSubAgentUsage(usage, { profileId: profiles[1].id, model: profiles[1].model });
  config.onSubAgentUsage({ inputTokens: 7, outputTokens: 2 }, { profileId: profiles[2].id, model: profiles[2].model });
  const records = (await api('/api/token-usage')).records;
  assert.equal(records.find(record => record.profileId === profiles[1].id).model, profiles[1].model);
  assert.equal(records.find(record => record.profileId === profiles[2].id).inputTokens, 7);
  assert.equal(records.find(record => record.profileId === profiles[2].id).outputTokens, 2);
});

test('clearing a child selection inherits the main provider and preserves disabled Fast', async () => {
  const session = await createSession({ profileId: profiles[1].id, fastModeEnabled: false });
  const inherited = await chat(session);
  assert.equal(inherited.subAgentProfileId, profiles[1].id);
  assert.equal(inherited.subAgentProvider, inherited.provider);
  await api('/api/profiles', 'PUT', { subAgentProfileId: profiles[1].id });
  const independent = await chat(session);
  assert.notEqual(independent, inherited);
  assert.notEqual(independent.subAgentProvider, independent.provider);
  await api('/api/profiles', 'PUT', { subAgentProfileId: '' });
  const cleared = await chat(session);
  assert.equal(cleared.subAgentProvider, cleared.provider);
  assert.equal(cleared.subAgentProfileId, profiles[1].id);
  assert.equal(requests.at(-1).body.service_tier, undefined);
  assert.equal((await api('/api/sessions/' + session.id)).session.fastModeEnabled, false);
});

test('saved child and image settings refresh cached agents and deleted child choices are cleared', async () => {
  const session = await createSession({ profileId: profiles[0].id });
  const initial = await chat(session);
  assert.equal(initial.imageHistoryUserTurns, 1);
  await api('/api/profiles', 'PUT', { imageHistoryUserTurns: 0, subAgentProfileId: profiles[1].id });
  const selected = await chat(session);
  assert.notEqual(selected, initial);
  assert.equal(selected.imageHistoryUserTurns, 0);
  assert.equal(selected.subAgentProvider.model, profiles[1].model);
  await saveProfile({ ...profiles[1], model: 'gpt-fixture-updated-child', maxOutputTokens: 768 });
  const edited = await chat(session);
  assert.notEqual(edited, selected);
  assert.equal(edited.subAgentProvider.model, 'gpt-fixture-updated-child');
  assert.equal(edited.subAgentMaxTokens, 768);
  await api('/api/profiles/' + profiles[1].id, 'DELETE');
  assert.equal((await api('/api/profiles')).subAgentProfileId, '');
  const inherited = await chat(session);
  assert.equal(inherited.subAgentProvider, inherited.provider);
  assert.equal(inherited.subAgentProfileId, profiles[0].id);
  await saveProfile(profiles[1]);
});

test('missing explicitly configured child profiles fail visibly without an upstream call', async () => {
  const saved = fixtureStore.loadProtectedSettings(settingsFile, () => ({}));
  fixtureStore.saveProtectedSettings(settingsFile, { ...saved, subAgentProfileId: 'removed-child' });
  try {
    const session = await createSession({ profileId: profiles[0].id });
    const before = requests.length;
    await api('/api/chat', 'POST', { sessionId: session.id, message: 'MISSING_CHILD' }, 409);
    assert.equal(requests.length, before);
  } finally { fixtureStore.saveProtectedSettings(settingsFile, saved); }
});

test('legacy settings migration retains explicit false/zero and the child selection', async () => {
  const saved = fixtureStore.loadProtectedSettings(settingsFile, () => ({}));
  const chosen = { fastModeDefault: false, imageCompressionEnabled: false, imageHistoryUserTurns: 0, subAgentProfileId: '' };
  try {
    fixtureStore.saveProtectedSettings(settingsFile, { provider: 'custom', model: 'legacy-fixture', apiKey: '', ...chosen });
    const migrated = await api('/api/profiles');
    assert.deepEqual(settingsFrom(migrated), chosen);
    assert.equal(migrated.profiles.length, 1);
    assert.equal(migrated.profiles[0].id, 'default');
  } finally { fixtureStore.saveProtectedSettings(settingsFile, saved); }
});
