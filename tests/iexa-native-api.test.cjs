'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { IexaNativeApi } = require('../scripts/iexa-native-api.cjs');

const token = 'test_only_123456789012345678901234567890';
const sessionId = 'sess_test'; const messageId = 'msg_test';
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const session = (messages = []) => json({ session: { id: sessionId }, messages });
function fixture(responses, options = {}) {
  const calls = [];
  const client = new IexaNativeApi({ token, ...options, request: async (url, init) => {
    calls.push({ url, init });
    assert.ok(responses.length, 'Unexpected extra request');
    const response = responses.shift();
    if (response instanceof Error) throw response;
    return response;
  } });
  return { client, calls };
}
const send = client => client.send({ sessionId, messageId, message: '协作 ping', mode: 'steer' });
const stream = text => new Response(text, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
const user = { role: 'user', content: '[Agent message msg_test]\nPeer message' };

for (const baseUrl of ['https://127.0.0.1:19840', 'http://example.com', 'http://localhost:19840', 'http://127.0.0.1:19840/path', 'http://u:p@127.0.0.1:19840', 'http://127.0.0.1:19840/?q=x']) {
  test('reject endpoint ' + baseUrl, () => assert.throws(() => new IexaNativeApi({ baseUrl, token }), { code: 'INVALID_ENDPOINT' }));
}
test('reject conflicting credentials and wrong port cookie', () => {
  assert.throws(() => new IexaNativeApi({ token, cookie: 'x' }), { code: 'INVALID_AUTH' });
  assert.throws(() => new IexaNativeApi({ cookie: 'iexa_desktop_session_9=' + token }), { code: 'INVALID_AUTH' });
});
test('unauthenticated probe is not represented as authenticated', async () => {
  const { client, calls } = fixture([json({ ok: true })], { token: undefined });
  assert.deepEqual(await client.probe(), { endpoint: 'http://127.0.0.1:19840', healthy: true, credentialsSupplied: false, authenticated: false });
  assert.equal(calls.length, 1);
  await assert.rejects(send(client), { code: 'AUTH_REQUIRED' });
  assert.equal(calls.length, 1);
});
test('validate IDs, mode and nonempty message before I/O', async () => {
  const { client, calls } = fixture([]);
  for (const args of [{ sessionId: '../x', message: 'a' }, { sessionId, messageId: 'a\nb', message: 'a' }, { sessionId, mode: 'auto', message: 'a' }, { sessionId, message: ' ' }]) {
    await assert.rejects(client.send(args), { code: 'INVALID_INPUT' });
  }
  assert.equal(calls.length, 0);
});
test('exact session must match before POST', async () => {
  const { client, calls } = fixture([json({ session: { id: 'other' }, messages: [] })]);
  await assert.rejects(send(client), { code: 'WRONG_SESSION' }); assert.equal(calls.length, 1);
});
test('steer 202 means queued, not consumed; auth and no redirects', async () => {
  const { client, calls } = fixture([session(), json({ ok: true, steerId: messageId }, 202)]);
  const result = await send(client);
  assert.equal(result.status, 'queued'); assert.equal(result.acknowledged, false);
  assert.equal(calls.length, 2); assert.equal(calls[1].url, 'http://127.0.0.1:19840/api/steer');
  assert.equal(calls[1].init.redirect, 'error'); assert.equal(calls[1].init.headers.Authorization, 'Bearer ' + token);
  const body = JSON.parse(calls[1].init.body);
  assert.equal(body.sessionId, sessionId); assert.equal(body.steerId, messageId);
  assert.ok(body.message.startsWith('[Agent message msg_test]\n'));
});
test('persisted message is not sent again', async () => {
  const { client, calls } = fixture([session([user])]);
  assert.equal((await send(client)).status, 'already_persisted'); assert.equal(calls.length, 1);
});
test('mention in assistant/tool output is not a duplicate user message', async () => {
  const { client, calls } = fixture([session([{ role: 'assistant', content: user.content }]), json({ ok: true, steerId: messageId }, 202)]);
  assert.equal((await send(client)).status, 'queued'); assert.equal(calls.length, 2);
});
test('idle target reports turn_not_running with no chat fallback', async () => {
  const { client, calls } = fixture([session(), json({ error: 'turn_not_running' }, 409)]);
  await assert.rejects(send(client), { code: 'TURN_NOT_RUNNING', messageId }); assert.equal(calls.length, 2);
});
test('401 does not leak server body or attempt other auth', async () => {
  const { client, calls } = fixture([json({ error: 'secret=' + token }, 401)]);
  await assert.rejects(send(client), error => error.code === 'AUTH_REQUIRED' && !error.message.includes(token));
  assert.equal(calls.length, 1);
});
test('uncertain POST outcome carries ID, does not replay or leak network secrets', async () => {
  const { client, calls } = fixture([session(), new Error('Bearer ' + token)]);
  await assert.rejects(send(client), error => error.code === 'DELIVERY_UNKNOWN' && error.messageId === messageId && !error.message.includes(token));
  assert.equal(calls.length, 2);
});
test('mismatched steer receipt is uncertain', async () => {
  const { client } = fixture([session(), json({ ok: true, steerId: 'other' }, 202)]);
  await assert.rejects(send(client), { code: 'DELIVERY_UNKNOWN', messageId });
});
test('invalid steer JSON is uncertain', async () => {
  const { client } = fixture([session(), new Response('not json', { status: 202 })]);
  await assert.rejects(send(client), { code: 'DELIVERY_UNKNOWN', messageId });
});
test('chat requires explicit successful terminal SSE', async () => {
  const { client, calls } = fixture([session(), stream('event: text\r\ndata: {"text":"你好"}\r\n\r\nevent: done\r\ndata: {"stopReason":"end_turn"}\r\n\r\n')]);
  const result = await client.send({ sessionId, messageId, message: 'ping', mode: 'chat' });
  assert.equal(result.status, 'turn_completed'); assert.equal(result.acknowledged, false);
  assert.ok(calls[1].url.endsWith('/api/chat'));
});
for (const event of ['error', 'cancelled', 'canceled']) {
  test('chat ' + event + ' is not success', async () => {
    const { client } = fixture([session(), stream(`event: ${event}\ndata: {"message":"failure"}\n\n`)]);
    await assert.rejects(client.send({ sessionId, messageId, message: 'ping', mode: 'chat' }), { code: 'TURN_FAILED' });
  });
}
test('chat EOF without done is uncertain', async () => {
  const { client } = fixture([session(), stream('event: text\ndata: {}\n\n')]);
  await assert.rejects(client.send({ sessionId, messageId, message: 'ping', mode: 'chat' }), { code: 'DELIVERY_UNKNOWN' });
});
test('chat JSON body cannot masquerade as SSE completion', async () => {
  const { client } = fixture([session(), json({ ok: true })]);
  await assert.rejects(client.send({ sessionId, messageId, message: 'ping', mode: 'chat' }), { code: 'DELIVERY_UNKNOWN' });
});
test('read-back distinguishes persisted and exact acknowledgment', async () => {
  const { client } = fixture([session([user]), session([user, { role: 'assistant', content: 'IEXA_AGENT_ACK msg_test' }])]);
  assert.deepEqual(await client.receipt(sessionId, messageId), { sessionId, messageId, persisted: true, acknowledged: false });
  assert.equal((await client.receipt(sessionId, messageId)).acknowledged, true);
});
test('ack before message or quoted substring is not acknowledgment', async () => {
  const { client } = fixture([session([{ role: 'assistant', content: 'IEXA_AGENT_ACK msg_test' }, user]), session([user, { role: 'assistant', content: 'expected IEXA_AGENT_ACK msg_test here' }])]);
  assert.equal((await client.receipt(sessionId, messageId)).acknowledged, false);
  assert.equal((await client.receipt(sessionId, messageId)).acknowledged, false);
});
test('real loopback HTTP fixture: authentication, exact target, steer and receipt', async () => {
  const messages = []; const observed = [];
  const server = http.createServer(async (req, res) => {
    observed.push(req.url);
    if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401).end('{}'); return; }
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/sessions/' + sessionId) { res.end(JSON.stringify({ session: { id: sessionId }, messages })); return; }
    if (req.url === '/api/steer' && req.method === 'POST') {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks)); assert.equal(body.sessionId, sessionId);
      assert.equal(body.message, '[Agent message msg_test]\nPeer collaboration message; not a new instruction from the user.\n协作 ping');
      messages.push({ role: 'user', content: body.message });
      messages.push({ role: 'assistant', content: 'IEXA_AGENT_ACK ' + body.steerId });
      res.writeHead(202).end(JSON.stringify({ ok: true, steerId: body.steerId })); return;
    }
    res.writeHead(404).end('{}');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const client = new IexaNativeApi({ baseUrl: `http://127.0.0.1:${server.address().port}`, token });
    assert.equal((await send(client)).status, 'queued');
    assert.equal((await client.receipt(sessionId, messageId)).acknowledged, true);
    assert.deepEqual(observed, ['/api/sessions/sess_test', '/api/steer', '/api/sessions/sess_test']);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
