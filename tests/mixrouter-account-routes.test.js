'use strict';
// End-to-end local API test: no production configs, keys or upstreams are used.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-account-routes-'));
process.env.IEXA_WORKSPACE = path.join(root, 'workspace');
process.env.IEXA_MIXROUTER_PROVIDERS_FILE = path.join(root, 'providers.json');
delete process.env.IEXA_MIXROUTER_URL;
const restoreSecrets = require('./helpers/protected-settings.cjs')(root);
const backend = require('../dist/main/server');
const keyA = 'fixture-account-aaaaaaaa-1111';
const keyB = 'fixture-account-bbbbbbbb-2222';
let server, upstream, endpoint, token, baseURL, source;
const receipts = [];

async function api(route, method = 'GET', body, auth = true) {
  const response = await fetch(endpoint + route, {
    method, headers: { ...(auth ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15000),
  });
  return { status: response.status, body: await response.json() };
}
function ok(result) { assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body; }
function writeSource(value = source) { fs.writeFileSync(process.env.IEXA_MIXROUTER_PROVIDERS_FILE, JSON.stringify(value)); }
async function createSession(profileId) {
  const { session } = ok(await api('/api/sessions', 'POST', { profileId }));
  ok(await api('/api/sessions/' + session.id, 'PUT', { title: 'Manual key fixture' }));
  return session;
}
async function chat(session, profileId, marker) {
  const response = await fetch(endpoint + '/api/chat', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: session.id, expectedProfileId: profileId, message: marker }),
    signal: AbortSignal.timeout(15000),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.match(text, /event: done\r?\n/);
  assert.doesNotMatch(text, /event: error\r?\n/);
  return receipts.at(-1);
}

test.before(async () => {
  upstream = http.createServer((req, res) => {
    const authorization = req.headers.authorization;
    if (req.url === '/status') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ accounts: [{ credits: authorization === 'Bearer ' + keyB ? 200 : 100, credits_total: 1000 }] }));
      return;
    }
    if (req.method !== 'POST') { res.writeHead(404); res.end('{}'); return; }
    let body = '';
    req.on('data', value => { body += value; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      receipts.push({ authorization, body: parsed });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (req.url === '/v1/responses') {
        res.end('data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: 'ACCOUNT_OK' }) + '\n\ndata: ' + JSON.stringify({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 10, output_tokens: 2 } } }) + '\n\n');
        return;
      }
      res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'ACCOUNT_OK' }, finish_reason: null }] }) + '\n\ndata: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }) + '\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  baseURL = 'http://127.0.0.1:' + upstream.address().port + '/v1';
  source = { version: 1, claude: [], codex: [{
    id: 'fixture-channel', name: 'Fixture channel', base_url: baseURL, wire_api: 'chat', enabled: true,
    api_key: keyA, active_key: 'account-a',
    keys: [{ id: 'account-a', label: '主号', key: keyA, enabled: true }, { id: 'account-b', label: '备用号', key: keyB, enabled: true }],
    models: ['fixture-model-one', 'fixture-model-two'],
  }] };
  writeSource();
  server = await backend.startServer(0, false);
  endpoint = 'http://127.0.0.1:' + server.address().port;
  token = backend.getServerCredentials(server).token;
  ok(await api('/api/proactive-mode', 'POST', { proactive: false }));
  ok(await api('/api/appearance', 'PUT', { noticeEnabled: false }));
  for (const model of source.codex[0].models) {
    ok(await api('/api/profiles', 'POST', { id: 'codex-fixture-channel-' + model, name: 'Fixture channel / ' + model,
      providerName: 'Fixture channel', provider: 'custom', model, apiKey: keyA, baseURL, apiMode: 'chat_completions',
      contextWindow: 128000, maxOutputTokens: 512,
    }));
  }
});
test.after(async () => {
  // A completed SSE turn still has a 150ms audit-save debounce to flush.
  await new Promise(resolve => setTimeout(resolve, 300));
  for (const target of [server, upstream]) if (target) {
    target.closeAllConnections(); await new Promise(resolve => target.close(resolve));
  }
  restoreSecrets();
  fs.rmSync(root, { recursive: true, force: true });
});

test('sync authenticates, encrypts, is idempotent and does not change source, global choice or sessions', async () => {
  const original = ok(await api('/api/profiles'));
  const session = await createSession(original.profiles[0].id);
  const sourceBytes = fs.readFileSync(process.env.IEXA_MIXROUTER_PROVIDERS_FILE);
  assert.equal((await api('/api/profiles/sync-mixrouter-codex', 'POST', {}, false)).status, 401);
  const summary = ok(await api('/api/profiles/sync-mixrouter-codex', 'POST', {}));
  assert.equal(summary.added, 2);
  assert.equal(summary.accounts, 2);
  assert.equal(summary.providers, 1);
  assert.ok(!JSON.stringify(summary).includes(keyA));
  assert.ok(!JSON.stringify(summary).includes(keyB));
  assert.deepEqual(fs.readFileSync(process.env.IEXA_MIXROUTER_PROVIDERS_FILE), sourceBytes);
  const listed = ok(await api('/api/profiles'));
  assert.equal(listed.profiles.length, 4);
  assert.equal(listed.activeProfileId, original.activeProfileId);
  assert.equal(ok(await api('/api/sessions/' + session.id)).session.modelBinding.profileId, original.profiles[0].id);
  const repeated = ok(await api('/api/profiles/sync-mixrouter-codex', 'POST', {}));
  assert.equal(repeated.added, 0);
  assert.equal(repeated.updated, 0);
  assert.deepEqual(repeated.changedProfileIds, []);
  for (const suffix of ['', '.bak', '.vault']) {
    const file = path.join(process.env.IEXA_WORKSPACE, '.iexa-settings.json' + suffix);
    if (!fs.existsSync(file)) continue;
    const data = fs.readFileSync(file, 'utf8');
    assert.ok(!data.includes(keyA)); assert.ok(!data.includes(keyB));
  }
});

test('imported same-model keys route independently and balance follows the selected key', async () => {
  const profiles = ok(await api('/api/profiles')).profiles;
  const a = profiles.find(p => p.model === 'fixture-model-one' && p.accountName === '主号');
  const b = profiles.find(p => p.model === a.model && p.accountName === '备用号');
  assert.ok(a && b);
  const first = await createSession(a.id), peer = await createSession(a.id);
  const original = await chat(first, a.id, 'FIRST_ACCOUNT_MARKER');
  assert.equal(original.authorization, 'Bearer ' + keyA);
  ok(await api('/api/sessions/' + first.id + '/model', 'PUT', { profileId: b.id }));
  const changed = await chat(first, b.id, 'SECOND_ACCOUNT_MARKER');
  assert.equal(changed.authorization, 'Bearer ' + keyB);
  assert.equal(changed.body.model, original.body.model);
  assert.match(JSON.stringify(changed.body.messages), /FIRST_ACCOUNT_MARKER/);
  assert.equal((await chat(peer, a.id, 'PEER_ACCOUNT_MARKER')).authorization, 'Bearer ' + keyA);
  assert.equal(ok(await api('/api/profiles/' + a.id + '/balance')).remaining, 100);
  assert.equal(ok(await api('/api/profiles/' + b.id + '/balance')).remaining, 200);
});

test('Responses keeps Fast, effort and history after switching to an imported account', async () => {
  const profiles = ok(await api('/api/profiles')).profiles.filter(p => p.model === 'fixture-model-two');
  for (const profile of profiles) {
    ok(await api('/api/profiles', 'POST', { ...profile, apiKey: '', apiMode: 'responses',
      fastModeSupported: true, fastModeDefault: true, reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] }));
  }
  ok(await api('/api/thinking-level', 'PUT', { thinkingLevel: 'max' }));
  const a = profiles.find(p => p.accountName === '主号'), b = profiles.find(p => p.accountName === '备用号');
  const session = await createSession(a.id);
  assert.equal(session.fastModeEnabled, true);
  await chat(session, a.id, 'RESPONSES_ACCOUNT_FIRST');
  const switched = ok(await api('/api/sessions/' + session.id + '/model', 'PUT', { profileId: b.id }));
  assert.equal(switched.session.fastModeEnabled, true);
  const receipt = await chat(session, b.id, 'RESPONSES_ACCOUNT_SECOND');
  assert.equal(receipt.authorization, 'Bearer ' + keyB);
  assert.equal(receipt.body.model, a.model);
  assert.equal(receipt.body.service_tier, 'priority');
  assert.equal(receipt.body.reasoning.effort, 'max');
  assert.equal(receipt.body.previous_response_id, undefined);
  assert.match(JSON.stringify(receipt.body.input), /RESPONSES_ACCOUNT_FIRST/);
});

test('legacy account identities distinguish keys even when their visible masks collide', async () => {
  const firstKey = 'shared00-secret-first-TAIL', secondKey = 'shared00-secret-other-TAIL';
  for (const [id, model, apiKey] of [
    ['legacy-mask-a1', 'legacy-one', firstKey],
    ['legacy-mask-a2', 'legacy-two', firstKey],
    ['legacy-mask-b1', 'legacy-one', secondKey],
  ]) {
    ok(await api('/api/profiles', 'POST', { id, provider: 'custom', providerName: 'Legacy', model, apiKey, baseURL }));
  }
  const profiles = ok(await api('/api/profiles')).profiles;
  const a1 = profiles.find(p => p.id === 'legacy-mask-a1'), a2 = profiles.find(p => p.id === 'legacy-mask-a2');
  const b1 = profiles.find(p => p.id === 'legacy-mask-b1');
  assert.equal(a1.apiKey, b1.apiKey, 'the masks intentionally collide');
  assert.equal(a1.accountId, a2.accountId, 'same credential groups across models');
  assert.notEqual(a1.accountId, b1.accountId, 'different credentials never merge by their mask');
});

test('malformed local source fails without leaking credentials or changing settings', async () => {
  const file = path.join(process.env.IEXA_WORKSPACE, '.iexa-settings.json');
  const before = fs.readFileSync(file);
  fs.writeFileSync(process.env.IEXA_MIXROUTER_PROVIDERS_FILE, '{bad:' + keyB);
  const failed = await api('/api/profiles/sync-mixrouter-codex', 'POST', { path: '/not-used' });
  assert.equal(failed.status, 400);
  assert.ok(!JSON.stringify(failed).includes(keyB));
  assert.deepEqual(fs.readFileSync(file), before);
  writeSource();
});
