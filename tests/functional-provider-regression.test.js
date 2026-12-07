'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ProviderFactory } = require('../dist/main/providers/ProviderFactory');
const { maxThinkingLevel } = require('../dist/main/providers/ModelCapabilities');
const { fetchWithRetry, STREAM_RETRY_DELAYS_MS } = require('../dist/main/providers/stream-utils');

const base = { type: 'custom', name: 'fixture', model: 'gpt-5.2', apiKey: 'PROVIDER-FIXTURE',
  baseURL: 'https://fixture.invalid/tenant/v1', thinkingLevel: 'off' };
const user = { role: 'user', parts: [{ type: 'text', text: 'fixture request' }] };
const tool = { name: 'lookup', description: 'Fixture lookup', parameters: { key: { type: 'string', description: 'key' } }, required: ['key'] };
const chatDone = { choices: [{ delta: {}, finish_reason: 'stop' }] };
const responseDone = { type: 'response.completed', response: { status: 'completed' } };
const geminiDone = { candidates: [{ content: { parts: [{ text: 'answer' }] }, finishReason: 'STOP' }] };
const sse = frames => new Response(frames.map(frame => 'data: ' +
  (typeof frame === 'string' ? frame : JSON.stringify(frame)) + '\n\n').join(''),
{ headers: { 'content-type': 'text/event-stream' } });
const text = events => events.filter(event => event.type === 'textDelta').map(event => event.text).join('');

async function collect(provider, messages = [user], tools = [], signal) {
  const events = [];
  for await (const event of provider.streamMessage(messages, '', tools, 20000, signal)) events.push(event);
  return events;
}

async function run(config, frames, messages = [user], tools = []) {
  const original = global.fetch;
  const requests = [];
  global.fetch = async (input, init) => {
    requests.push({ url: String(input), body: JSON.parse(init.body), headers: new Headers(init.headers) });
    return sse(frames);
  };
  try {
    const events = await collect(ProviderFactory.create({ ...base, ...config }), messages, tools);
    return { requests, events };
  } finally { global.fetch = original; }
}

test('PRV02: Gemini signed text, thoughts and parallel calls replay in original order after tool results', async () => {
  const parts = [
    { thought: true, text: 'summary', thoughtSignature: 'SIGNED-THOUGHT' },
    { text: 'Looking up.', thoughtSignature: 'SIGNED-TEXT', extraProtocolField: { preserve: true } },
    { functionCall: { id: 'native-a', name: 'lookup', args: { key: 'a' } }, thoughtSignature: 'SIGNED-CALL' },
    { functionCall: { id: 'native-b', name: 'lookup', args: { key: 'b' } } },
    { text: '', thoughtSignature: 'SIGNED-EMPTY' },
  ];
  const first = await run({ type: 'gemini', model: 'gemini-3-pro' }, [{
    candidates: [{ content: { parts }, finishReason: 'STOP' }],
  }], [user], [tool]);
  const raw = first.events.filter(event => event.type === 'geminiPart').map(event => event.part);
  const calls = first.events.filter(event => event.type === 'toolCallComplete');
  assert.deepEqual(raw, parts);
  assert.equal(calls.length, 2);
  assert.equal(first.events.at(-1).stopReason, 'toolUse');
  assert.equal(text(first.events), 'Looking up.');

  // This is the AgentLoop metadata handoff documented in provider-integration.md.
  const assistant = { role: 'assistant', parts: [
    { type: 'text', text: text(first.events) },
    ...calls.map(call => ({ type: 'toolUse', id: call.id, name: call.name, input: call.args })),
  ], geminiParts: raw };
  const results = { role: 'user', parts: calls.map(call => ({
    type: 'toolResult', id: call.id, name: call.name, content: 'fixture result', isError: false,
  })) };
  const history = [user, assistant, results];
  const before = JSON.stringify(history);
  const second = await run({ type: 'gemini', model: 'gemini-3-pro' }, [geminiDone], history, [tool]);
  assert.deepEqual(second.requests[0].body.contents[1], { role: 'model', parts });
  assert.deepEqual(second.requests[0].body.contents[2].parts.map(part => part.functionResponse.id), ['native-a', 'native-b']);
  assert.equal(JSON.stringify(history), before, 'serialization must not rewrite history');
});

test('PRV02: repeated Gemini relay calls execute once and retain a late thought signature', async () => {
  const functionCall = { name: 'lookup', args: { key: 'a' } };
  const result = await run({ type: 'gemini', model: 'gemini-3-pro' }, [
    { candidates: [{ content: { parts: [{ functionCall }] } }] },
    { candidates: [{ content: { parts: [{ functionCall, thoughtSignature: 'LATE-SIGNATURE' }] }, finishReason: 'STOP' }] },
  ]);
  assert.equal(result.events.filter(event => event.type === 'toolCallComplete').length, 1);
  assert.deepEqual(result.events.filter(event => event.type === 'geminiPart').map(event => event.part),
    [{ functionCall, thoughtSignature: 'LATE-SIGNATURE' }]);
});

test('PRV02: Gemini messages without replay metadata keep the legacy tool serializer', async () => {
  const result = await run({ type: 'gemini', model: 'gemini-3-pro' }, [geminiDone], [user,
    { role: 'assistant', parts: [{ type: 'toolUse', id: 'legacy', name: 'lookup', input: { key: 'a' } }] },
    { role: 'user', parts: [{ type: 'toolResult', id: 'legacy', name: 'lookup', content: 'ok', isError: false }] },
  ]);
  assert.deepEqual(result.requests[0].body.contents[1].parts, [{ functionCall: { name: 'lookup', args: { key: 'a' } } }]);
  assert.deepEqual(result.requests[0].body.contents[2].parts, [{ functionResponse: { name: 'lookup', response: { result: 'ok' } } }]);
});

test('PRV03: Chat and Responses send the selected declared reasoning effort without lowering it', async () => {
  for (const [model, selected, expected, reasoningLevels] of [
    ['gpt-5.2', 'xhigh', 'xhigh'],
    ['gpt-5.6', 'max', 'max'],
    ['private-alias', 'ultra', 'ultra', ['high', 'ultra']],
    ['private-alias', 'max', 'high', ['low', 'high']],
  ]) {
    for (const apiMode of ['chat_completions', 'responses']) {
      const result = await run({ model, thinkingLevel: selected, reasoningLevels, apiMode },
        apiMode === 'responses' ? [responseDone] : [chatDone, '[DONE]']);
      const body = result.requests[0].body;
      assert.equal(apiMode === 'responses' ? body.reasoning.effort : body.reasoning_effort, expected, model + ' ' + apiMode);
    }
  }
  const plain = await run({ model: 'gpt-4o', thinkingLevel: 'max', apiMode: 'responses' }, [responseDone]);
  assert.equal(plain.requests[0].body.reasoning, undefined);
});

test('PRV04: standard Claude 4 and 4.5 IDs enable manual thinking, with 4.6 kept adaptive', async () => {
  for (const model of ['claude-sonnet-4-20250514', 'claude-opus-4-20250514', 'claude-opus-4-1-20250805', 'claude-sonnet-4-5-20250929']) {
    assert.notEqual(maxThinkingLevel('anthropic', model), 'off', model);
    const result = await run({ type: 'anthropic', model, thinkingLevel: 'high' }, [{ type: 'message_stop' }]);
    assert.deepEqual(result.requests[0].body.thinking, { type: 'enabled', budget_tokens: 16384 }, model);
    assert.equal(result.requests[0].body.output_config, undefined);
  }
  const adaptive = await run({ type: 'anthropic', model: 'claude-sonnet-4-6', thinkingLevel: 'high' }, [{ type: 'message_stop' }]);
  assert.deepEqual(adaptive.requests[0].body.thinking, { type: 'adaptive' });
  assert.deepEqual(adaptive.requests[0].body.output_config, { effort: 'high' });
  const off = await run({ type: 'anthropic', model: 'claude-sonnet-4-20250514', thinkingLevel: 'off' }, [{ type: 'message_stop' }]);
  assert.equal(off.requests[0].body.thinking, undefined);
});

test('PRV05: built-in provider routes respect the saved origin and tenant prefix', async () => {
  for (const type of ['anthropic', 'openai', 'gemini', 'openrouter', 'xai', 'deepseek', 'custom']) {
    const frames = type === 'anthropic' ? [{ type: 'message_stop' }] : type === 'gemini' ? [geminiDone] : [chatDone, '[DONE]'];
    const result = await run({ type, model: 'fixture', baseURL: 'https://gateway.invalid/tenant/' }, frames);
    const actual = new URL(result.requests[0].url);
    assert.equal(actual.origin, 'https://gateway.invalid', type);
    assert.equal(actual.pathname, type === 'gemini' ? '/tenant/v1beta/models/fixture:streamGenerateContent'
      : type === 'anthropic' ? '/tenant/v1/messages' : '/tenant/v1/chat/completions', type);
  }
  const gemini = await run({ type: 'gemini', model: 'gemini-3-pro', apiKey: 'key+&?fixture', baseURL: 'https://gateway.invalid/tenant/v1beta/' }, [geminiDone]);
  const url = new URL(gemini.requests[0].url);
  assert.equal(url.pathname, '/tenant/v1beta/models/gemini-3-pro:streamGenerateContent');
  assert.equal(url.searchParams.get('key'), 'key+&?fixture');
  assert.equal(url.searchParams.get('alt'), 'sse');
});

test('PRV05: empty saved routes retain provider defaults', async () => {
  const origins = { openrouter: 'https://openrouter.ai', xai: 'https://api.x.ai', deepseek: 'https://api.deepseek.com', gemini: 'https://generativelanguage.googleapis.com' };
  for (const [type, expected] of Object.entries(origins)) {
    const result = await run({ type, baseURL: undefined, model: 'fixture' }, type === 'gemini' ? [geminiDone] : [chatDone, '[DONE]']);
    assert.equal(new URL(result.requests[0].url).origin, expected);
  }
});

test('PRV05: saved Gemini and built-in routes survive the shared MixRouter passthrough', async t => {
  const original = global.fetch;
  const previousRelay = process.env.IEXA_MIXROUTER_URL;
  process.env.IEXA_MIXROUTER_URL = 'http://127.0.0.1:43210';
  t.after(() => {
    global.fetch = original;
    if (previousRelay === undefined) delete process.env.IEXA_MIXROUTER_URL;
    else process.env.IEXA_MIXROUTER_URL = previousRelay;
  });
  for (const type of ['gemini', 'openrouter', 'xai', 'deepseek']) {
    const requests = [];
    global.fetch = async (input, init) => {
      const request = new Request(input, init);
      requests.push({ url: request.url, headers: request.headers, body: JSON.parse(await request.text()) });
      return sse(type === 'gemini' ? [geminiDone] : [chatDone, '[DONE]']);
    };
    await collect(ProviderFactory.create({ ...base, type, model: 'fixture', baseURL: 'https://gateway.invalid/tenant/v1' }));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'http://127.0.0.1:43210/v1/passthrough');
    assert.equal(requests[0].headers.get('x-mixrouter-client'), 'iexa');
    const upstream = new URL(requests[0].headers.get('x-mixrouter-upstream'));
    assert.equal(upstream.origin, 'https://gateway.invalid');
    assert.equal(upstream.pathname, type === 'gemini' ? '/tenant/v1/models/fixture:streamGenerateContent' : '/tenant/v1/chat/completions');
    if (type === 'gemini') {
      assert.equal(upstream.searchParams.get('key'), base.apiKey);
      assert.equal(requests[0].body.contents[0].parts[0].text, user.parts[0].text);
    } else {
      assert.equal(requests[0].headers.get('authorization'), 'Bearer ' + base.apiKey);
      assert.equal(requests[0].body.model, 'fixture');
    }
  }
});

test('PRV06: Responses refusal deltas, done and completed snapshots produce one text and a refusal', async () => {
  const content = [{ type: 'refusal', refusal: 'Cannot answer fixture.' }];
  const item = { id: 'message-a', type: 'message', role: 'assistant', content };
  const result = await run({ apiMode: 'responses' }, [
    { type: 'response.refusal.delta', item_id: 'message-a', content_index: 0, delta: 'Cannot answer ' },
    { type: 'response.refusal.delta', item_id: 'message-a', content_index: 0, delta: 'fixture.' },
    { type: 'response.refusal.done', item_id: 'message-a', content_index: 0, refusal: content[0].refusal },
    { type: 'response.content_part.done', item_id: 'message-a', content_index: 0, part: content[0] },
    { type: 'response.output_item.done', item },
    { type: 'response.completed', response: { status: 'completed', output: [item] } },
  ]);
  assert.equal(text(result.events), 'Cannot answer fixture.');
  assert.equal(result.events.at(-1).stopReason, 'refusal');
});

test('PRV06: Responses refusal-only snapshots and content filters settle without retryable EOF', async () => {
  for (const frames of [
    [{ type: 'response.refusal.done', item_id: 'm', content_index: 0, refusal: 'Refused.' }, responseDone],
    [{ type: 'response.output_item.done', item: { id: 'm', type: 'message', content: [{ type: 'refusal', refusal: 'Refused.' }] } }, responseDone],
    [{ type: 'response.completed', response: { status: 'completed', output: [{ id: 'm', type: 'message', content: [{ type: 'refusal', refusal: 'Refused.' }] }] } }],
    [{ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'content_filter' } } }],
  ]) {
    const result = await run({ apiMode: 'responses' }, frames);
    assert.equal(result.events.at(-1).stopReason, 'refusal');
    assert.ok(text(result.events));
  }
});

test('PRV06: Chat refusal text and content_filter propagate refusal status', async () => {
  for (const [frames, expected] of [
    [[{ choices: [{ delta: { refusal: 'Cannot answer fixture.' }, finish_reason: 'stop' }] }, '[DONE]'], 'Cannot answer fixture.'],
    [[{ choices: [{ delta: { refusal: 'Refused.' }, finish_reason: 'content_filter' }] }, '[DONE]'], 'Refused.'],
    [[{ choices: [{ delta: {}, finish_reason: 'content_filter' }] }, '[DONE]'], null],
  ]) {
    const result = await run({}, frames);
    assert.equal(result.events.at(-1).stopReason, 'refusal');
    if (expected) assert.equal(text(result.events), expected);
    else assert.match(text(result.events), /content_filter/);
  }
});

test('PRV06: Gemini safety finish and promptFeedback-only blocks are readable refusal terminals', async () => {
  for (const frames of [
    [{ candidates: [{ finishReason: 'SAFETY', finishMessage: 'Fixture safety block.' }] }],
    [{ promptFeedback: { blockReason: 'SAFETY', blockReasonMessage: 'Fixture safety block.' } }],
  ]) {
    const result = await run({ type: 'gemini', model: 'gemini-2.5-flash' }, frames);
    assert.equal(result.requests.length, 1);
    assert.equal(text(result.events), 'Fixture safety block.');
    assert.equal(result.events.at(-1).stopReason, 'refusal');
  }
});

test('PRV07: Gemini thought parts remain out of answers and off suppresses thinking display', async () => {
  const frames = [{ candidates: [{ content: { parts: [{ thought: true, text: 'SUMMARY' }, { text: 'FINAL' }] }, finishReason: 'STOP' }] }];
  for (const level of ['off', 'high']) {
    const result = await run({ type: 'gemini', model: 'gemini-2.5-flash', thinkingLevel: level }, frames);
    assert.equal(text(result.events), 'FINAL');
    assert.equal(result.events.filter(event => event.type === 'thinkingDelta').map(event => event.text).join(''), level === 'off' ? '' : 'SUMMARY');
    assert.equal(result.events.filter(event => event.type === 'geminiPart').length, 2);
  }
});

test('PRV08: Gemini usage includes thought tokens and counts cumulative/tail snapshots exactly once', async () => {
  const usageMetadata = { promptTokenCount: 100, candidatesTokenCount: 12, thoughtsTokenCount: 50, totalTokenCount: 162, cachedContentTokenCount: 20 };
  for (const frames of [
    [{ ...geminiDone, usageMetadata }],
    [geminiDone, { usageMetadata }],
    [{ usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 1, thoughtsTokenCount: 10 } },
      { ...geminiDone, usageMetadata }, { usageMetadata }],
  ]) {
    const result = await run({ type: 'gemini', model: 'gemini-2.5-flash', thinkingLevel: 'high' }, frames);
    const usage = result.events.filter(event => event.type === 'usage');
    assert.equal(usage.length, 1);
    assert.deepEqual(usage[0].usage, { inputTokens: 100, outputTokens: 62, cacheReadInputTokens: 20 });
    assert.equal(result.events.at(-1).type, 'done');
  }
});

test('PRV08: Gemini max-token stop retains its final usage and clamps the cached span', async () => {
  const result = await run({ type: 'gemini', model: 'gemini-2.5-flash' }, [
    { candidates: [{ finishReason: 'MAX_TOKENS' }] },
    { usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, thoughtsTokenCount: 3, cachedContentTokenCount: 20 } },
  ]);
  assert.deepEqual(result.events.find(event => event.type === 'usage').usage, { inputTokens: 5, outputTokens: 5, cacheReadInputTokens: 5 });
  assert.equal(result.events.at(-1).stopReason, 'maxTokens');
});

test('PRV09: permanent quota envelopes make one HTTP request across all adapters', async t => {
  const original = global.fetch;
  const delays = [...STREAM_RETRY_DELAYS_MS];
  t.after(() => { global.fetch = original; STREAM_RETRY_DELAYS_MS.splice(0, delays.length, ...delays); });
  STREAM_RETRY_DELAYS_MS.fill(0);
  for (const config of [{}, { apiMode: 'responses' }, { type: 'anthropic' }, { type: 'gemini' }]) {
    let attempts = 0;
    global.fetch = async () => {
      attempts++;
      return new Response('{"error":{"code":"insufficient_quota","message":"Fixture exhausted"}}', { status: 429 });
    };
    await assert.rejects(collect(ProviderFactory.create({ ...base, ...config })), error =>
      error.retryable === false && error.status === 429 && error.message === 'Fixture exhausted');
    assert.equal(attempts, 1, JSON.stringify(config));
  }
});

test('PRV09: temporary rate limits still retry and preserve the next terminal response', async t => {
  const original = global.fetch;
  const delays = [...STREAM_RETRY_DELAYS_MS];
  t.after(() => { global.fetch = original; STREAM_RETRY_DELAYS_MS.splice(0, delays.length, ...delays); });
  STREAM_RETRY_DELAYS_MS.fill(0);
  let attempts = 0;
  global.fetch = async () => ++attempts === 1
    ? new Response('{"error":{"code":"rate_limit_exceeded","message":"temporary"}}', { status: 429 })
    : sse([chatDone, '[DONE]']);
  const result = await collect(ProviderFactory.create(base));
  assert.equal(attempts, 2);
  assert.equal(result.at(-1).stopReason, 'endTurn');
});

test('PRV09: retry inspection preserves permanent error bytes and headers', async t => {
  const original = global.fetch;
  const delays = [...STREAM_RETRY_DELAYS_MS];
  t.after(() => { global.fetch = original; STREAM_RETRY_DELAYS_MS.splice(0, delays.length, ...delays); });
  STREAM_RETRY_DELAYS_MS.fill(0);
  const body = '{"error":{"code":"billing_hard_limit_reached","message":"Fixture exhausted"}}';
  let attempts = 0;
  global.fetch = async () => {
    attempts++;
    return new Response(body, { status: 429, headers: { 'content-type': 'application/json', 'x-fixture': 'retained' } });
  };
  const response = await fetchWithRetry('https://fixture.invalid', {});
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('x-fixture'), 'retained');
  assert.equal(await response.text(), body);
  assert.equal(attempts, 1);
});

test('PRV09: oversized retry bodies are cancelled instead of fully buffered', async t => {
  const original = global.fetch;
  const delays = [...STREAM_RETRY_DELAYS_MS];
  t.after(() => { global.fetch = original; STREAM_RETRY_DELAYS_MS.splice(0, delays.length, ...delays); });
  STREAM_RETRY_DELAYS_MS.fill(0);
  let attempts = 0;
  let reads = 0;
  let cancelled = false;
  global.fetch = async () => ++attempts === 1 ? new Response(new ReadableStream({
    pull(controller) { reads++; controller.enqueue(new Uint8Array(16384)); },
    cancel() { cancelled = true; },
  }), { status: 429 }) : new Response('ok');
  const response = await fetchWithRetry('https://fixture.invalid', {});
  assert.equal(await response.text(), 'ok');
  assert.equal(attempts, 2);
  assert.equal(cancelled, true);
  assert.ok(reads <= 6, 'bounded read plus stream prefetch');
});

test('PRV09: cancellation during an error-body read stops further transport attempts', async t => {
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  const controller = new AbortController();
  let attempts = 0;
  let cancelled = false;
  global.fetch = async () => {
    attempts++;
    return new Response(new ReadableStream({
      start() { queueMicrotask(() => controller.abort()); },
      cancel() { cancelled = true; },
    }), { status: 429 });
  };
  await assert.rejects(fetchWithRetry('https://fixture.invalid', { signal: controller.signal }), error => error.name === 'AbortError');
  assert.equal(attempts, 1);
  assert.equal(cancelled, true);
});
