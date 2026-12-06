const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { fetchWithRetry, STREAM_RETRY_DELAYS_MS } = require('../dist/main/providers/stream-utils');
const { OpenAIProvider } = require('../dist/main/providers/OpenAIProvider');
const { AnthropicProvider } = require('../dist/main/providers/AnthropicProvider');
const { GeminiProvider } = require('../dist/main/providers/GeminiProvider');

async function relay(t, respond) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const parts = [];
    req.on('data', part => parts.push(part));
    req.on('end', () => {
      calls.push({ url: req.url, headers: req.headers, raw: Buffer.concat(parts).toString() });
      if (respond) return respond(req, res, calls);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"type":"response.completed","response":{"status":"completed"},'
        + '"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}],'
        + '"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]}\n\n'
        + 'data: {"type":"message_stop"}\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const original = process.env.IEXA_MIXROUTER_URL;
  const url = `http://127.0.0.1:${server.address().port}`;
  process.env.IEXA_MIXROUTER_URL = url;
  t.after(async () => {
    if (original === undefined) delete process.env.IEXA_MIXROUTER_URL;
    else process.env.IEXA_MIXROUTER_URL = original;
    await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
  });
  return { url, calls };
}

test('all inference protocols use the relay with client-owned models, credentials and parameters', async t => {
  const fixture = await relay(t);
  const config = { model: 'gpt-6.1-sol', apiKey: 'client-key', thinkingLevel: 'max',
    reasoningLevels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
    fastMode: true, userAgent: 'IexaCustom/1', baseURL: 'https://provider.invalid/v1' };
  const providers = [
    new OpenAIProvider({ ...config, apiMode: 'responses' }),
    new OpenAIProvider({ ...config, apiMode: 'chat_completions' }),
    new AnthropicProvider({ ...config, model: 'claude-opus-4-6' }),
    new GeminiProvider({ ...config, model: 'gemini-2.5-pro' }),
  ];
  for (const provider of providers) {
    const events = [];
    for await (const event of provider.streamMessage([{ role: 'user', parts: [
      { type: 'text', text: 'image stays in client history' },
      { type: 'imageData', mimeType: 'image/png', data: Buffer.from('fixture-image') },
    ] }], 'system', [], 1024)) events.push(event);
    assert.equal(events.at(-1).type, 'done');
  }
  assert.equal(fixture.calls.length, 4);
  for (const call of fixture.calls) {
    assert.equal(call.url, '/v1/passthrough');
    assert.equal(call.headers['x-mixrouter-client'], 'iexa');
    assert.equal(call.headers['user-agent'], 'IexaCustom/1');
  }
  const [responses, chat, anthropic, gemini] = fixture.calls;
  assert.equal(responses.headers['x-mixrouter-upstream'], 'https://provider.invalid/v1/responses');
  assert.equal(chat.headers['x-mixrouter-upstream'], 'https://provider.invalid/v1/chat/completions');
  assert.equal(anthropic.headers['x-mixrouter-upstream'], 'https://provider.invalid/v1/messages');
  assert.equal(gemini.headers['x-mixrouter-upstream'],
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=client-key');
  assert.equal(responses.headers.authorization, 'Bearer client-key');
  assert.equal(anthropic.headers['x-api-key'], 'client-key');
  const body = JSON.parse(responses.raw);
  assert.equal(body.model, config.model);
  assert.equal(body.reasoning.effort, 'max');
  assert.equal(body.service_tier, 'priority');
});

test('Request bodies remain replayable for iExA retries and already-routed profiles are not wrapped', async t => {
  const fixture = await relay(t, (_req, res, calls) => {
    res.writeHead(calls.length === 1 ? 503 : 200);
    res.end('ok');
  });
  const delays = [...STREAM_RETRY_DELAYS_MS];
  STREAM_RETRY_DELAYS_MS.fill(0);
  t.after(() => STREAM_RETRY_DELAYS_MS.splice(0, delays.length, ...delays));
  const raw = '{"model":"owned-model","input":"unchanged"}';
  const response = await fetchWithRetry(new Request('https://provider.invalid/v1/responses?tenant=keep', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer keep' }, body: raw,
  }), {});
  assert.equal(await response.text(), 'ok');
  assert.equal(fixture.calls.length, 2);
  for (const call of fixture.calls) {
    assert.equal(call.raw, raw);
    assert.equal(call.headers.authorization, 'Bearer keep');
  }
  await (await fetchWithRetry(new Request(fixture.url + '/v1/responses', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: raw,
  }), {})).text();
  assert.equal(fixture.calls[2].url, '/v1/responses');
  assert.equal(fixture.calls[2].raw, raw);
  assert.equal(fixture.calls[2].headers['x-mixrouter-upstream'], undefined);
});

test('pre-aborted requests and invalid relay destinations never make a request', async t => {
  const fixture = await relay(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(fetchWithRetry('https://provider.invalid/v1/responses', {
    method: 'POST', body: '{}', signal: controller.signal,
  }), error => error.name === 'AbortError');
  process.env.IEXA_MIXROUTER_URL = 'https://remote.invalid';
  await assert.rejects(fetchWithRetry('https://provider.invalid/v1/responses', {
    method: 'POST', body: '{}',
  }), /loopback HTTP origin/);
  assert.equal(fixture.calls.length, 0);
});
