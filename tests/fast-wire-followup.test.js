'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { OpenAIProvider } = require('../dist/main/providers/OpenAIProvider');
const { ProviderError } = require('../dist/main/providers/ProviderError');

const config = {
  type: 'openai',
  name: 'worker-02-fixture',
  model: 'relay/gpt-5.6-codex',
  apiKey: 'worker-02-fixture-key',
  userAgent: 'Worker02Wire/1.0',
  thinkingLevel: 'max',
};
const messages = [{ role: 'user', parts: [{ type: 'text', text: 'wire fixture' }] }];
const protocols = [
  { apiMode: 'responses', path: '/v1/responses', reasoningField: 'reasoning', effort: 'high' },
  { apiMode: 'chat_completions', path: '/v1/chat/completions', reasoningField: 'reasoning_effort', effort: 'max' },
];
const frame = (payload) => `data: ${JSON.stringify(payload)}\n\n`;

async function captureServer(t, rejectRequest = () => undefined) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let source = '';
    for await (const chunk of req) source += chunk;
    const request = { method: req.method, path: req.url, headers: req.headers, body: JSON.parse(source) };
    requests.push(request);
    const rejection = rejectRequest(request);
    if (rejection) {
      res.writeHead(rejection.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', ...rejection.error } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(req.url === '/v1/responses'
      ? frame({ type: 'response.output_text.delta', delta: 'wire-ok' })
        + frame({ type: 'response.completed', response: { status: 'completed' } })
      : frame({ choices: [{ delta: { content: 'wire-ok' }, finish_reason: 'stop' }] })
        + 'data: [DONE]\n\n');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  t.after(() => {
    for (const request of requests) {
      t.diagnostic(JSON.stringify({
        method: request.method,
        path: request.path,
        headers: {
          'content-type': request.headers['content-type'],
          'user-agent': request.headers['user-agent'],
          authorizationPreserved: request.headers.authorization === `Bearer ${config.apiKey}`,
        },
        body: request.body,
      }));
    }
  });
  return { baseURL: `http://127.0.0.1:${server.address().port}/v1/`, requests };
}

async function collect(provider) {
  const events = [];
  for await (const event of provider.streamMessage(messages, 'wire-system', [], 2048)) events.push(event);
  return events;
}

function assertWire(request, protocol) {
  assert.equal(request.method, 'POST');
  assert.equal(request.path, protocol.path);
  assert.equal(request.body.model, config.model);
  assert.equal(request.body.stream, true);
  assert.equal(request.headers.authorization, `Bearer ${config.apiKey}`);
  assert.equal(request.headers['content-type'], 'application/json');
  assert.equal(request.headers['user-agent'], config.userAgent);
  if (protocol.apiMode === 'responses') {
    assert.deepEqual(request.body.reasoning, { effort: protocol.effort, summary: 'auto' });
  } else {
    assert.equal(request.body.reasoning_effort, protocol.effort);
  }
}

for (const protocol of protocols) {
  test(`${protocol.apiMode}: Fast adds priority while preserving the complete request and headers`, async (t) => {
    const capture = await captureServer(t);
    for (const fastSetting of [{}, { fastMode: false }, { fastMode: true }]) {
      const provider = new OpenAIProvider({ ...config, ...fastSetting, baseURL: capture.baseURL, apiMode: protocol.apiMode });
      const events = await collect(provider);
      assert.equal(events.filter((event) => event.type === 'textDelta').map((event) => event.text).join(''), 'wire-ok');
      assert.deepEqual(events.at(-1), { type: 'done', stopReason: 'endTurn' });
    }
    assert.equal(capture.requests.length, 3);
    for (const request of capture.requests) assertWire(request, protocol);
    const [unset, normal, fast] = capture.requests;
    assert.equal(Object.hasOwn(unset.body, 'service_tier'), false);
    assert.equal(Object.hasOwn(normal.body, 'service_tier'), false);
    assert.deepEqual(unset.body, normal.body);
    assert.equal(fast.body.service_tier, 'priority');
    const { service_tier, ...fastEnvelope } = fast.body;
    assert.deepEqual(fastEnvelope, normal.body, 'enabling Fast must only add the requested service tier');
  });

  for (const field of ['service_tier', protocol.reasoningField]) {
    for (const status of [400, 422]) {
      test(`${protocol.apiMode}: HTTP ${status} rejecting ${field} cannot silently downgrade Fast or effort`, async (t) => {
        // Accept a downgraded request so any hidden fallback would falsely complete.
        const capture = await captureServer(t, ({ body }) => Object.hasOwn(body, field)
          ? { status, error: { param: field, message: `Unsupported parameter: ${field}` } }
          : undefined);
        const provider = new OpenAIProvider({ ...config, fastMode: true, baseURL: capture.baseURL, apiMode: protocol.apiMode });
        for (let attempt = 0; attempt < 2; attempt++) {
          await assert.rejects(collect(provider), (error) => {
            assert.ok(error instanceof ProviderError);
            assert.equal(error.status, status);
            assert.equal(error.code, `HTTP_${status}`);
            assert.equal(error.retryable, false);
            assert.ok(error.message.includes(`Unsupported parameter: ${field}`));
            if (field === 'service_tier') assert.match(error.message, /Fast.*service_tier: priority/);
            return true;
          });
          assert.equal(capture.requests.length, attempt + 1, 'each explicit call must send exactly one unchanged request');
        }
        for (const request of capture.requests) {
          assertWire(request, protocol);
          assert.equal(request.body.service_tier, 'priority');
        }
        assert.deepEqual(capture.requests[1].body, capture.requests[0].body, 'a refusal must not lower later requests');
      });
    }
  }
}
