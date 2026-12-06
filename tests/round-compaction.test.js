'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { ContextCompactor, estimateMessageTokens } = require('../dist/main/agent/ContextCompactor');
const { AgentLoop } = require('../dist/main/agent/AgentLoop');
const { OpenAIProvider } = require('../dist/main/providers/OpenAIProvider');

const WINDOW = 1_000_000;
const ROUND_LIMIT = 99;
const SUMMARY_SYSTEM = 'You are a precise context-compaction engine.';
const LATEST_REQUEST = 'LATEST_REQUEST: fix src/round.ts; preserve exact constraints and attached pixels.';
const noop = () => {};
const text = (role, value) => ({ role, parts: [{ type: 'text', text: value }] });
const allText = messages => messages.flatMap(message => message.parts)
  .filter(part => part.type === 'text').map(part => part.text).join('\n');
const assistants = messages => messages.filter(message => message.role === 'assistant');
const bytes = messages => Buffer.byteLength(JSON.stringify(messages));
const occurrences = (source, value) => source.split(value).length - 1;

function toolRound(id, size = 160, calls = 1, splitResults = false) {
  const ids = Array.from({ length: calls }, (_, index) => `${id}-${index}`);
  const results = ids.map(callId => ({
    type: 'toolResult', id: callId, name: 'fixture', content: `${callId}: verified\n${'e'.repeat(size)}`,
  }));
  return [
    { role: 'assistant', parts: [
      { type: 'text', text: `Evidence from ${id}.` },
      ...ids.map(callId => ({ type: 'toolUse', id: callId, name: 'fixture', input: { step: callId } })),
    ] },
    ...(splitResults ? results.map(part => ({ role: 'user', parts: [part] })) : [{ role: 'user', parts: results }]),
  ];
}

function history(count, size = 160, prefix = 'old') {
  return [text('user', LATEST_REQUEST),
    ...Array.from({ length: count }, (_, index) => toolRound(`${prefix}-${index}`, size)).flat()];
}

function paired(messages) {
  const pending = new Set();
  const seen = new Set();
  for (const message of messages) for (const part of message.parts) {
    if (part.type === 'toolUse') {
      assert.ok(!seen.has(part.id), `duplicate call ${part.id}`);
      seen.add(part.id);
      pending.add(part.id);
    }
    if (part.type === 'toolResult') assert.ok(pending.delete(part.id), `orphan result ${part.id}`);
  }
  assert.equal(pending.size, 0, 'all retained calls have their results');
}

function assertCompacted(before, after) {
  assert.notEqual(after, before, 'replace history, not just its display or accounting');
  const retained = assistants(after);
  assert.ok(retained.length > 0 && retained.length <= 16, `retained ${retained.length} assistant rounds`);
  assert.deepEqual(retained, assistants(before).slice(-retained.length), 'retain a real recent suffix');
  assert.ok(estimateMessageTokens(after) < estimateMessageTokens(before), 'actual message tokens shrink');
  assert.ok(bytes(after) < bytes(before), 'serialized history shrinks');
  assert.equal(occurrences(allText(after), '<context-summary>'), 1);
  assert.equal(occurrences(allText(after), '</context-summary>'), 1);
  paired(after);
}

function providerWith(impl) {
  const requests = [];
  const provider = {
    name: 'fixture', model: 'fixture-model', defaultMaxTokens: 512,
    historyRoundLimit: ROUND_LIMIT,
    async *streamMessage(messages, system, tools, maxTokens, signal, turnContext) {
      const request = { messages: messages.slice(), system, tools, maxTokens, signal, turnContext };
      requests.push(request);
      if (impl) yield* impl(request, requests.length);
      else {
        yield { type: 'textDelta', text: `ROUND_CHECKPOINT_${requests.length}: old evidence verified; continue latest request.` };
        yield { type: 'done', stopReason: 'endTurn' };
      }
    },
  };
  return { provider, requests };
}

function compactor(impl, options = {}) {
  const f = providerWith(impl);
  return { ...f, compactor: new ContextCompactor(f.provider, WINDOW, [], '', 512,
    { historyRoundLimit: ROUND_LIMIT, ...options }) };
}

test('only the actual restricted hostname or its subdomains opt into the 99-round limit', () => {
  const config = { type: 'custom', model: 'fixture', apiKey: 'fixture', thinkingLevel: 'off' };
  for (const baseURL of [
    'https://chatflowsai.com', 'https://api.chatflowsai.com/v1',
    'https://edge.api.chatflowsai.com:8443/v1', 'https://OMNIAI.CC/v1',
    'http://worker.omniai.cc/v1',
  ]) {
    const provider = new OpenAIProvider({ ...config, name: 'unrelated display name', baseURL });
    assert.equal(provider.historyRoundLimit, ROUND_LIMIT, baseURL);
  }
  for (const baseURL of [
    undefined, 'https://api.openai.com/v1', 'http://127.0.0.1:8080/v1',
    'https://evilchatflowsai.com/v1', 'https://notomniai.cc/v1',
    'https://chatflowsai.com.example.org/v1', 'https://omniai.cc.example.org/v1',
    'https://example.org/chatflowsai.com/v1?provider=omniai.cc',
    'https://chatflowsai.com@example.org/v1',
  ]) {
    const provider = new OpenAIProvider({ ...config, name: 'chatflowsai.com / omniai.cc', baseURL });
    assert.equal(provider.historyRoundLimit, undefined, String(baseURL));
  }
});

for (const count of [97, 98, 99, 100, 101, 201]) {
  test(`${count} completed assistant rounds respect the next-response boundary below token pressure`, async () => {
    const f = compactor();
    const messages = history(count);
    const original = JSON.stringify(messages);
    assert.ok(f.compactor.status(messages).usedTokens < f.compactor.status(messages).compactThreshold);
    const result = await f.compactor.compactIfNeeded(messages, noop);
    assert.equal(JSON.stringify(messages), original, 'caller-owned history remains unchanged');
    if (count === 97) {
      assert.equal(result, messages, '97 historical replies plus the next reply remain below 99');
      assert.equal(f.requests.length, 0);
      return;
    }
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].system, SUMMARY_SYSTEM);
    assert.deepEqual(f.requests[0].tools, []);
    assertCompacted(messages, result);
    assert.deepEqual(result.slice(-2), messages.slice(-2));
    assert.equal(occurrences(allText(result), LATEST_REQUEST), 1);
    assert.match(allText(result), /ROUND_CHECKPOINT_1/);
    assert.equal(await f.compactor.compactIfNeeded(result, noop), result);
    assert.equal(f.requests.length, 1, 'a successful compaction does not immediately repeat');
  });
}

test('one user request can run hundreds of tools while retaining its image and latest transaction', async () => {
  const f = compactor();
  const messages = history(201);
  const image = { type: 'imageData', mimeType: 'image/png', data: Buffer.from('LATEST_IMAGE_PIXELS') };
  messages[0].parts.push(image);
  assert.equal(messages.filter(message => message.role === 'user'
    && !message.parts.some(part => part.type === 'toolResult')).length, 1);
  const result = await f.compactor.compactIfNeeded(messages, noop);
  assertCompacted(messages, result);
  assert.deepEqual(result[0].parts.slice(1), messages[0].parts);
  assert.deepEqual(result.slice(-2), messages.slice(-2));
  assert.equal(occurrences(allText(result), LATEST_REQUEST), 1);
  assert.ok(!allText(f.requests[0].messages).includes('LATEST_IMAGE_PIXELS'));
});

test('parallel calls and split results count as one assistant round, not calls or messages', async () => {
  const f = compactor();
  const batch = toolRound('parallel', 160, 12, true);
  batch[1].parts.push({ type: 'text', text: 'result metadata, not a new user request' });
  const messages = [...history(96), ...batch];
  assert.equal(assistants(messages).length, 97);
  assert.ok(messages.length > ROUND_LIMIT);
  assert.equal(await f.compactor.compactIfNeeded(messages, noop), messages);
  assert.equal(f.requests.length, 0);
  const next = [...messages, ...toolRound('crossing', 160, 3, true)];
  const result = await f.compactor.compactIfNeeded(next, noop);
  assertCompacted(next, result);
  assert.deepEqual(result.slice(-batch.length - 4), next.slice(-batch.length - 4));
  assert.equal(occurrences(allText(result), LATEST_REQUEST), 1);
});

test('a newer image-only user request survives round compaction with its complete live tool batch', { timeout: 5000 }, async t => {
  const f = compactor();
  const latest = { role: 'user', parts: [
    { type: 'imageData', mimeType: 'image/png', data: Buffer.from('NEWEST_IMAGE_ONLY_REQUEST') },
  ] };
  const batch = toolRound('latest-batch', 160, 3, true);
  const messages = [...history(100), latest, ...batch];
  const result = await f.compactor.compactIfNeeded(messages, noop);
  assertCompacted(messages, result);
  assert.deepEqual(result.filter(message => message.role === 'user')
    .flatMap(message => message.parts).filter(part => part.type === 'imageData'), latest.parts,
  'the exact latest image remains model-visible once, regardless of checkpoint placement');
  assert.deepEqual(result.slice(-batch.length), batch);

  const wire = await relay(t, () => ({ body: answer('image received') }));
  const provider = new OpenAIProvider({ model: 'fixture', apiKey: 'fixture', thinkingLevel: 'off',
    apiMode: 'responses', baseURL: 'https://api.chatflowsai.com/v1' });
  const events = [];
  for await (const event of provider.streamMessage(result, '', [], 512)) events.push(event);
  assert.equal(events.at(-1).type, 'done');
  assert.equal(wire.requests.length, 1);
  const { input } = wire.requests[0].body;
  assert.deepEqual(input.filter(item => item.role === 'user').flatMap(item => item.content || [])
    .filter(part => part.type === 'input_image'),
  [{ type: 'input_image', image_url: `data:image/png;base64,${latest.parts[0].data.toString('base64')}` }]);
  pairedResponses(input);
  assert.deepEqual(input.filter(item => item.type === 'function_call_output').slice(-3),
    batch.slice(1).map(message => ({ type: 'function_call_output', call_id: message.parts[0].id,
      output: message.parts[0].content })));
});

for (const reason of ['provider token receipt', 'provider overflow']) {
  test(`configured round limit also bounds the tail after ${reason} below the round boundary`, async () => {
    const f = compactor();
    const messages = history(40);
    assert.ok(assistants(messages).length + 1 < ROUND_LIMIT);
    if (reason === 'provider token receipt') f.compactor.recordProviderUsage(WINDOW * 0.8, messages);
    else assert.equal(await f.compactor.compactIfNeeded(messages, noop), messages);
    const result = reason === 'provider overflow'
      ? await f.compactor.compactForOverflow(messages, noop)
      : await f.compactor.compactIfNeeded(messages, noop);
    assertCompacted(messages, result);
    assert.equal(f.requests.length, 1);
  });
}

test('unrestricted providers do not compact 201 small rounds and retain token-only compaction behavior', async () => {
  const messages = history(201);
  for (const options of [{}, { historyRoundLimit: undefined }]) {
    const f = providerWith();
    delete f.provider.historyRoundLimit;
    const c = new ContextCompactor(f.provider, WINDOW, [], '', 512, options);
    assert.equal(await c.compactIfNeeded(messages, noop), messages);
    assert.equal(f.requests.length, 0);
    c.recordProviderUsage(WINDOW * 0.8, messages);
    const result = await c.compactIfNeeded(messages, noop);
    assert.notEqual(result, messages, 'token pressure still compacts without a round option');
    assert.ok(assistants(result).length > 16, 'the existing unrestricted retention policy is not capped');
    assert.ok(estimateMessageTokens(result) < estimateMessageTokens(messages));
    paired(result);
  }
});

test('repeated compactions and a fresh compactor restore one checkpoint without nesting it', async () => {
  const f = compactor();
  f.compactor.setSummary('RESTORED_DURABLE_CONSTRAINT');
  let result = await f.compactor.compactIfNeeded(history(100), noop);
  assert.equal(occurrences(allText(f.requests[0].messages), 'RESTORED_DURABLE_CONSTRAINT'), 1);
  for (let iteration = 2; iteration <= 3; iteration++) {
    const previous = f.compactor.getSummary();
    const next = [...result, ...Array.from({ length: 98 - assistants(result).length },
      (_, index) => toolRound(`growth-${iteration}-${index}`)).flat()];
    result = await f.compactor.compactIfNeeded(next, noop);
    assertCompacted(next, result);
    assert.equal(occurrences(allText(f.requests.at(-1).messages), previous), 1);
    assert.equal(occurrences(allText(result), LATEST_REQUEST), 1);
    assert.ok(!allText(result).includes(previous));
  }
  const fresh = compactor();
  const next = [...result, ...history(98, 160, 'reopened').slice(1)];
  const recovered = await fresh.compactor.compactIfNeeded(next, noop);
  assert.equal(occurrences(allText(fresh.requests[0].messages), f.compactor.getSummary()), 1);
  assertCompacted(next, recovered);
  assert.equal(occurrences(allText(recovered), LATEST_REQUEST), 1);
  assert.equal(await fresh.compactor.compactIfNeeded(recovered, noop), recovered);
});

for (const mode of ['empty', 'throw', 'partial-error', 'oversized', 'truncated', 'tool-call', 'timeout']) {
  test(`round-triggered summary ${mode} keeps the existing bounded fallback contract`, { timeout: 2000 }, async () => {
    const f = compactor(async function* () {
      if (mode === 'empty') return;
      if (mode === 'throw') throw new Error('summary gateway unavailable');
      if (mode === 'partial-error') {
        yield { type: 'textDelta', text: 'UNCOMMITTED_PARTIAL' };
        throw new Error('summary interrupted');
      }
      if (mode === 'oversized') yield { type: 'textDelta', text: 'x'.repeat(50000) };
      if (mode === 'truncated') {
        yield { type: 'textDelta', text: 'UNCOMMITTED_PARTIAL' };
        yield { type: 'done', stopReason: 'maxTokens' };
      }
      if (mode === 'tool-call') yield { type: 'toolCallComplete', id: 'invalid-summary-tool', name: 'fixture', args: {} };
      if (mode === 'timeout') await new Promise(() => {});
    }, { summaryTimeoutMs: 15 });
    const messages = history(98, 400);
    const original = JSON.stringify(messages);
    const states = [];
    const result = await f.compactor.compactIfNeeded(messages, status => states.push(status));
    assertCompacted(messages, result);
    assert.equal(JSON.stringify(messages), original);
    assert.equal(f.requests.length, 1);
    assert.match(f.compactor.getSummary(), /Extractive checkpoint/);
    assert.ok(!f.compactor.getSummary().includes('UNCOMMITTED_PARTIAL'));
    assert.deepEqual(result.slice(-2), messages.slice(-2));
    assert.equal(states.at(-1).state, 'compacted');
    assert.ok(states.at(-1).usedTokens < states.at(-1).compactThreshold);
    assert.ok(f.requests[0].signal.aborted);
  });
}

test('round-triggered cancellation rejects promptly without committing partial or fallback state', { timeout: 2000 }, async () => {
  for (const partial of [false, true]) {
    const controller = new AbortController();
    const f = compactor(async function* () {
      if (partial) yield { type: 'textDelta', text: 'UNCOMMITTED_PARTIAL' };
      setImmediate(() => controller.abort(new Error('fixture cancelled')));
      await new Promise(() => {});
    });
    f.compactor.setSummary('PERSISTED_CHECKPOINT');
    const messages = history(98);
    const original = JSON.stringify(messages);
    const states = [];
    await assert.rejects(f.compactor.compactIfNeeded(messages, s => states.push(s.state), controller.signal), /fixture cancelled/);
    assert.equal(f.compactor.getSummary(), 'PERSISTED_CHECKPOINT');
    assert.equal(JSON.stringify(messages), original);
    assert.ok(!states.includes('compacted'));
    assert.equal(f.requests.length, 1);
    assert.ok(f.requests[0].signal.aborted);
  }
});

test('pre-cancelled or status-callback-cancelled round pressure never starts a summary', async () => {
  for (const beforehand of [false, true]) {
    const f = compactor();
    const controller = new AbortController();
    if (beforehand) controller.abort();
    await assert.rejects(f.compactor.compactIfNeeded(history(98), () => controller.abort(), controller.signal));
    assert.equal(f.requests.length, 0);
    assert.equal(f.compactor.getSummary(), '');
  }
});

test('unshrinkable live input still reports exhaustion without requesting or committing a summary', async () => {
  for (const tail of [[text('user', 'u'.repeat(50000))], toolRound('unshrinkable-live', 50000)]) {
    const f = providerWith();
    const c = new ContextCompactor(f.provider, 4000, [], '', 512, { historyRoundLimit: ROUND_LIMIT });
    c.setSummary('PERSISTED_CHECKPOINT');
    const messages = [...history(98), ...tail];
    const original = JSON.stringify(messages);
    const states = [];
    await assert.rejects(c.compactIfNeeded(messages, s => states.push(s.state)), /Context exhausted/);
    assert.equal(states.at(-1), 'exhausted');
    assert.equal(JSON.stringify(messages), original);
    assert.equal(c.getSummary(), 'PERSISTED_CHECKPOINT');
    assert.equal(f.requests.length, 0);
  }
});

function loopFixture(provider, maxTurns = 5) {
  const controller = new AbortController();
  const events = { errors: [], done: 0, cancelled: 0, states: [], compactions: [], retries: [], turns: 0, tools: [], text: '' };
  const runtime = {
    initialize: async () => {}, beginTurn: () => events.turns++, getBudget: () => ({ maxTurns }),
    recordInputTokens: noop, isParallelSafe: () => true,
    async execute(name, args) { events.tools.push({ name, args }); return { success: true, output: `tool verified: ${args.step}` }; },
  };
  const loop = new AgentLoop({
    sessionId: 'round-compaction-regression', workspaceDir: process.cwd(), memoryDir: process.cwd(), memoryEnabled: false,
    provider, toolRuntime: runtime, contextWindow: WINDOW, maxTokens: 512, getAbortSignal: () => controller.signal,
  });
  const callbacks = {
    onTextDelta: (_, full) => { events.text = full; }, onThinkingDelta: noop, onToolCallStart: noop,
    onToolInputDelta: noop, onToolCallComplete: noop, onToolResult: noop, onUsage: noop,
    onContext: status => events.states.push(status), onCompacted: event => events.compactions.push(event),
    onError: error => events.errors.push(error), onDone: () => events.done++, onCancelled: () => events.cancelled++,
    onRetry: (...args) => events.retries.push(args),
  };
  return { loop, events, callbacks, controller };
}

test('AgentLoop does not infer a round limit from the provider display name', async () => {
  const f = providerWith(async function* (request) {
    assert.notEqual(request.system, SUMMARY_SYSTEM);
    assert.equal(assistants(request.messages).length, 201);
    yield { type: 'textDelta', text: 'unrestricted answer' };
    yield { type: 'done', stopReason: 'endTurn' };
  });
  delete f.provider.historyRoundLimit;
  f.provider.name = 'chatflowsai.com / omniai.cc';
  const l = loopFixture(f.provider);
  l.loop.agentHistory = history(201);
  await l.loop.run('continue without token pressure', [], l.callbacks);
  assert.equal(l.events.done, 1);
  assert.deepEqual(l.events.errors, []);
  assert.equal(l.events.compactions.length, 0);
  assert.equal(f.requests.length, 1);
});

for (const how of ['cancel', 'external']) {
  test(`AgentLoop ${how} during round compaction has one terminal cancellation`, { timeout: 2000 }, async () => {
    const f = providerWith(async function* (request) {
      assert.equal(request.system, SUMMARY_SYSTEM, 'no agent request after cancellation');
      yield { type: 'textDelta', text: 'UNCOMMITTED_PARTIAL' };
      setImmediate(() => how === 'cancel' ? l.loop.cancel() : l.controller.abort());
      await new Promise(() => {});
    });
    const l = loopFixture(f.provider);
    l.loop.setCompactorSummary('PERSISTED_CHECKPOINT');
    l.loop.agentHistory = history(98);
    await l.loop.run('continue the latest request', [], l.callbacks);
    assert.equal(l.events.cancelled, 1);
    assert.equal(l.events.done, 0);
    assert.deepEqual(l.events.errors, []);
    assert.equal(l.events.compactions.length, 0);
    assert.equal(l.loop.getCompactorSummary(), 'PERSISTED_CHECKPOINT');
    assert.equal(f.requests.length, 1);
  });
}

const frame = payload => `data: ${JSON.stringify(payload)}\n\n`;
const completed = () => frame({ type: 'response.completed', response: {
  status: 'completed', usage: { input_tokens: 1000, output_tokens: 4, input_tokens_details: { cached_tokens: 800 } },
} });
const answer = value => frame({ type: 'response.output_text.delta', delta: value }) + completed();
function toolResponse(ids) {
  return frame({ type: 'response.output_text.delta', delta: 'Inspecting tool evidence.\n' })
    + ids.map(id => frame({ type: 'response.output_item.done', item: {
      type: 'function_call', id: `item-${id}`, call_id: id, name: 'fixture', arguments: JSON.stringify({ step: id }),
    } })).join('') + completed();
}

async function relay(t, respond) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const request = { path: req.url, headers: req.headers, raw, body: JSON.parse(raw) };
    requests.push(request);
    const response = respond(request);
    res.writeHead(response.status || 200, { 'content-type': response.status ? 'application/json' : 'text/event-stream', ...response.headers });
    res.end(response.body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const previous = process.env.IEXA_MIXROUTER_URL;
  process.env.IEXA_MIXROUTER_URL = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    if (previous === undefined) delete process.env.IEXA_MIXROUTER_URL;
    else process.env.IEXA_MIXROUTER_URL = previous;
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  });
  return { requests };
}

function pairedResponses(input) {
  const pending = new Set();
  for (const item of input) {
    if (item.type === 'function_call') {
      assert.ok(!pending.has(item.call_id), `duplicate wire call ${item.call_id}`);
      pending.add(item.call_id);
    }
    if (item.type === 'function_call_output') assert.ok(pending.delete(item.call_id), `orphan wire output ${item.call_id}`);
  }
  assert.equal(pending.size, 0, 'wire history contains complete tool pairs');
}

// The production loopback relay keeps the provider's real hostname intact;
// no model endpoint, global fetch mock, or writable provider internals are used.
for (const mode of ['round pressure', 'provider overflow']) {
  test(`real OpenAIProvider ${mode} replaces history and resets only turn routing state`, { timeout: 5000 }, async t => {
    let normal = 0;
    const summary = 'WIRE_CHECKPOINT: historical commands verified; continue with the latest exact request.';
    const f = await relay(t, request => {
      if (request.body.instructions === SUMMARY_SYSTEM) {
        return { body: answer(summary), headers: { 'x-codex-turn-state': 'summary-must-not-leak' } };
      }
      normal++;
      const headers = { 'x-codex-turn-state': `route-${normal}` };
      if (normal === 1) return { body: toolResponse(['before-a', 'before-b']), headers };
      if (normal === 2 && mode === 'provider overflow') {
        return { status: 400, headers, body: JSON.stringify({ error: { message: 'context window exceeded' } }) };
      }
      if (normal === 2) return { body: toolResponse(['crossing']), headers };
      if (normal === 3) return { body: toolResponse(['after']), headers };
      return { body: answer('Finished after round compaction.'), headers };
    });
    const config = {
      type: 'custom', name: 'unrelated profile display', model: 'gpt-6.1-sol', apiKey: 'fixture-key',
      baseURL: mode === 'round pressure' ? 'https://api.chatflowsai.com/v1' : 'https://edge.omniai.cc/v1',
      apiMode: 'responses', thinkingLevel: 'max', reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      userAgent: 'RoundGuardFixture/1.0', fastMode: true, promptCacheKey: 'iexa:round-compaction-stable-session',
    };
    const provider = new OpenAIProvider(config);
    assert.equal(provider.historyRoundLimit, ROUND_LIMIT);
    const l = loopFixture(provider, 4);
    l.loop.agentHistory = history(mode === 'round pressure' ? 96 : 40);
    const image = Buffer.from('WIRE_LATEST_IMAGE');
    const tools = [{ name: 'fixture', description: 'Inspect one local fixture.',
      parameters: { step: { type: 'string', description: 'Evidence ID.' } }, required: ['step'] }];
    await l.loop.run('WIRE_LATEST_EXACT_REQUEST', tools, l.callbacks,
      [{ name: 'latest.png', mime: 'image/png', kind: 'image', data: image }]);

    assert.deepEqual(l.events.errors, []);
    assert.equal(l.events.cancelled, 0);
    assert.equal(l.events.done, 1);
    assert.equal(normal, 4);
    assert.equal(l.events.tools.length, mode === 'round pressure' ? 4 : 3);
    assert.equal(l.events.turns, mode === 'round pressure' ? 4 : 3, 'overflow retry does not spend a tool turn');
    assert.equal(l.events.retries.length, mode === 'round pressure' ? 0 : 1);
    assert.equal(l.events.compactions.length, 1);
    assert.ok(l.events.compactions[0].after < l.events.compactions[0].before);
    assert.ok(l.events.text.endsWith('Finished after round compaction.'));
    assert.equal(l.loop.getCompactorSummary(), summary);

    const summaries = f.requests.filter(request => request.body.instructions === SUMMARY_SYSTEM);
    const agent = f.requests.filter(request => request.body.instructions !== SUMMARY_SYSTEM);
    assert.equal(summaries.length, 1);
    assert.equal(f.requests.length, 5);
    assert.deepEqual(f.requests.map(request => request.headers['x-codex-turn-state']),
      [undefined, 'route-1', undefined, undefined, 'route-3'],
      'ordinary tools reuse state; summary and replaced history omit it; later tools reuse the new state');
    assert.deepEqual(agent.slice(0, 2).map(request => request.body.input.filter(item => item.role === 'assistant').length),
      mode === 'round pressure' ? [96, 97] : [40, 41]);
    assert.ok(agent[2].body.input.filter(item => item.role === 'assistant').length <= 16);
    assert.ok(bytes(agent[2].body) < bytes(agent[1].body), 'actual serialized inference body shrinks');
    assert.ok(!agent[0].raw.includes('<context-summary>'));
    assert.equal(occurrences(agent[2].raw, '<context-summary>'), 1);
    assert.equal(occurrences(agent[3].raw, '<context-summary>'), 1);
    assert.ok(agent[3].body.input.some(item => item.type === 'function_call_output'
      && item.call_id === 'after' && item.output === 'tool verified: after'));
    for (const request of agent) {
      pairedResponses(request.body.input);
      assert.equal(request.body.instructions, agent[0].body.instructions, 'core system prompt stays unchanged');
      assert.deepEqual(request.body.tools, agent[0].body.tools);
      assert.equal(request.body.max_output_tokens, 512);
      assert.ok(request.raw.includes('WIRE_LATEST_EXACT_REQUEST'));
      assert.ok(request.body.input.some(item => item.role === 'user'
        && item.content?.some(part => part.type === 'input_image' && part.image_url === `data:image/png;base64,${image.toString('base64')}`)));
      assert.ok(request.body.input.filter(item => item.role === 'assistant').length + 1 < ROUND_LIMIT);
    }
    assert.equal('tools' in summaries[0].body, false);
    assert.ok(!summaries[0].raw.includes(image.toString('base64')));
    for (const request of f.requests) {
      assert.equal(request.path, '/v1/passthrough');
      assert.equal(request.headers['x-mixrouter-upstream'], `${config.baseURL}/responses`);
      assert.equal(request.headers.authorization, `Bearer ${config.apiKey}`);
      assert.equal(request.headers['user-agent'], config.userAgent);
      assert.equal(request.headers['session-id'], config.promptCacheKey);
      assert.equal(request.body.prompt_cache_key, config.promptCacheKey);
      assert.equal(request.body.model, config.model);
      assert.deepEqual(request.body.reasoning, { effort: 'max', summary: 'auto' });
      assert.equal(request.body.service_tier, 'priority');
    }
  });
}
