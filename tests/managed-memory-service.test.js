'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ManagedMemory } = require('../dist/main/memory/ManagedMemory');

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-managed-service-')));
  const services = [];
  const usage = [];
  const errors = [];
  const providerSessions = [];
  t.after(() => {
    for (const service of services) service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root, usage, errors, providerSessions,
    async open(selectProvider = () => null, options = {}) {
      const service = new ManagedMemory(root, {
        autoStart: false,
        provider(sessionId, operation) {
          providerSessions.push(sessionId);
          return selectProvider(sessionId, operation);
        },
        onUsage: (sessionId, value) => usage.push({ sessionId, usage: value }),
        onError: error => errors.push(error),
        ...options,
      });
      services.push(service);
      await service.initialize();
      return service;
    },
  };
}

function fakeProvider(respond) {
  const calls = [];
  return {
    calls, name: 'memory-fixture', model: 'offline-fixture', defaultMaxTokens: 8192,
    async *streamMessage(messages, system, _tools, _maxTokens, signal) {
      const operation = system.includes('IEXA_MEMORY_EXTRACT') ? 'extract'
        : system.includes('IEXA_MEMORY_RECALL') ? 'recall' : null;
      assert.ok(operation, 'memory calls must identify their operation');
      const input = Object.assign({}, ...messages.map(message => JSON.parse(message.parts
        .filter(part => part.type === 'text').map(part => part.text).join(''))));
      const call = { operation, input, messages, signal };
      calls.push(call);
      const result = JSON.stringify(await respond(call));
      const middle = Math.floor(result.length / 2);
      yield { type: 'textDelta', text: result.slice(0, middle) };
      yield { type: 'textDelta', text: result.slice(middle) };
      yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 3 } };
      yield { type: 'done', stopReason: 'endTurn' };
    },
  };
}

function fact(source, key, content, quote = source.quote, kind = 'preference') {
  return { key, content, kind, aliases: [], source: { messageId: source.messageId, quote } };
}

function pending(service) {
  const value = service.status().pending;
  assert.equal(typeof value, 'number', 'status().pending must expose the pending work count');
  return value;
}

test('automatic extraction has one in-flight worker and a failure stays paused after enqueue and restart', async t => {
  const f = fixture(t);
  let rejectRequest;
  let calls = 0;
  const provider = { name: 'fixture', model: 'fixture', defaultMaxTokens: 8192,
    async *streamMessage() {
      calls++;
      await new Promise((_resolve, reject) => { rejectRequest = reject; });
      yield { type: 'done', stopReason: 'endTurn' };
    },
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(setImmediate); };
  const memory = await f.open(() => provider, { autoStart: true });
  await memory.enqueue('worker', [{ role: 'user', content: 'first evidence', timestamp: 1 }]);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(calls, 1);
  await memory.enqueue('worker', [{ role: 'user', content: 'second evidence', timestamp: 2 }]);
  t.mock.timers.tick(2000);
  await settle();
  assert.equal(calls, 1, 'enqueue must not queue another worker behind an in-flight request');
  rejectRequest(new Error('fixture interrupted paid response'));
  await settle();
  assert.equal(memory.status().automaticPaused, true);
  assert.equal(memory.status().jobs.filter(job => job.attempts === 1).length, 1,
    'only the actual failed job is counted even when newer evidence was enqueued');
  await memory.enqueue('worker', [{ role: 'user', content: 'third evidence', timestamp: 3 }]);
  t.mock.timers.tick(10 * 60_000);
  await settle();
  assert.equal(calls, 1, 'failure and new chat evidence must not restart a paid request');
  memory.close();
  const resumed = fakeProvider(() => ({ facts: [] }));
  const reopened = await f.open(() => resumed, { autoStart: true });
  t.mock.timers.tick(10 * 60_000);
  await settle();
  assert.equal(resumed.calls.length, 0, 'restart keeps the failed automatic queue paused');
  await reopened.drain('worker');
  assert.equal(reopened.status().pending, 0, 'explicit sync still processes saved evidence');
  assert.equal(reopened.status().automaticPaused, false);
});

test('memory requests use a ten-minute deadline and stable catalog prefix', async t => {
  const f = fixture(t);
  const deadlines = [];
  t.mock.method(AbortSignal, 'timeout', ms => { deadlines.push(ms); return new AbortController().signal; });
  const provider = fakeProvider(({ operation, input }) => operation === 'extract'
    ? { facts: [fact(input.sources[0], 'language', 'Chinese', 'Chinese')] }
    : { ids: [] });
  const operations = [];
  const memory = await f.open((sessionId, operation) => { operations.push(operation); return provider; });
  await memory.enqueue('catalog', [{ role: 'user', content: 'Chinese', timestamp: 1 }]);
  await memory.drain('catalog');
  await memory.recall('first query', 'catalog');
  await memory.recall('second query', 'catalog');
  assert.deepEqual(deadlines, [600000, 600000, 600000]);
  assert.deepEqual(operations, ['extract', 'recall', 'recall']);
  const requests = provider.calls.filter(call => call.operation === 'recall');
  assert.deepEqual(requests[0].messages[0], requests[1].messages[0], 'the shared fact catalog is a stable complete message');
  assert.notDeepEqual(requests[0].messages[1], requests[1].messages[1]);
});

async function expectPendingFailure(service, sessionId) {
  await assert.rejects(service.drain(sessionId));
  assert.ok(service.status().lastError, 'a failed extraction must be visible in status');
  assert.ok(pending(service) > 0, 'failed evidence must remain available for retry');
}

test('queued user and tool evidence survives restart without saving assistant prose', { timeout: 5000 }, async t => {
  const f = fixture(t);
  const sessionId = 'source-session';
  const userText = '我平时只读简体中文。';
  const assistantText = '我猜用户偏爱拉丁文。';
  const toolOutput = 'formatter: all checks passed';
  const messages = [
    { role: 'user', content: userText, timestamp: 1000 },
    {
      role: 'assistant', content: assistantText, timestamp: 2000,
      toolCalls: [{ id: 'checked-format', name: 'shell_execute', args: { command: 'fixture' },
        result: { success: true, output: toolOutput } }],
    },
  ];
  const writer = await f.open();
  await writer.enqueue(sessionId, messages);
  assert.ok(pending(writer) > 0);
  assert.deepEqual(await writer.store.list(), []);
  writer.close();

  const provider = fakeProvider(({ operation, input }) => {
    assert.equal(operation, 'extract');
    assert.deepEqual(input.sources.map(source => source.role).sort(), ['tool', 'user']);
    assert.ok(!JSON.stringify(input.sources).includes(assistantText));
    return { facts: input.sources.map(source => source.role === 'user'
      ? fact(source, 'reading-script', userText)
      : fact(source, 'formatter-result', '格式化工具检查通过。', toolOutput, 'fact')) };
  });
  const reader = await f.open(() => provider);
  await reader.drain(sessionId);
  assert.equal(pending(reader), 0);
  const facts = await reader.store.list();
  assert.equal(facts.length, 2);
  assert.equal(reader.status().facts, 2);
  assert.ok(facts.some(value => value.content === userText && value.sources.some(source =>
    source.role === 'user' && source.sessionId === sessionId && source.quote === userText)));
  assert.ok(facts.some(value => value.sources.some(source => source.role === 'tool' && source.quote === toolOutput)));
  assert.ok(!JSON.stringify(facts).includes(assistantText));
  assert.deepEqual(f.providerSessions, [sessionId]);
  assert.ok(f.usage.some(value => value.sessionId === sessionId && value.usage.outputTokens === 3));

  const calls = provider.calls.length;
  await reader.enqueue(sessionId, messages);
  await reader.drain(sessionId);
  assert.equal(provider.calls.length, calls, 'already processed evidence must not be extracted twice');
  assert.deepEqual((await reader.store.list()).map(value => [value.id, value.revision]),
    facts.map(value => [value.id, value.revision]));
});

test('an invented source quote is rejected and stays pending until a valid retry', { timeout: 5000 }, async t => {
  const f = fixture(t);
  const sessionId = 'quote-validation';
  const quote = '我的常用语言是简体中文。';
  let valid = false;
  const provider = fakeProvider(({ input }) => ({ facts: [fact(input.sources[0], 'language', '简体中文',
    valid ? quote : 'this quote never occurred in the evidence')] }));
  const memory = await f.open(() => provider);
  await memory.enqueue(sessionId, [{ role: 'user', content: quote, timestamp: 1000 }]);

  await expectPendingFailure(memory, sessionId);
  assert.deepEqual(await memory.store.list(), []);
  const attempts = provider.calls.length;
  await expectPendingFailure(memory, sessionId);
  assert.ok(provider.calls.length > attempts, 'rejected evidence must not be marked processed');
  assert.deepEqual(await memory.store.list(), []);

  valid = true;
  await memory.drain(sessionId);
  assert.equal(pending(memory), 0);
  const facts = await memory.store.list();
  assert.equal(facts.length, 1);
  assert.equal(facts[0].sources[0].quote, quote);
});

test('a new extracted fact uses create-only revision even when the model fills a revision placeholder', async t => {
  const f = fixture(t);
  const quote = 'My internal document code is green-seven.';
  const provider = fakeProvider(({ input }) => ({ facts: [{
    ...fact(input.sources[0], 'internal-document-code', quote), expected_revision: 1,
  }] }));
  const memory = await f.open(() => provider);
  await memory.enqueue('new-fact', [{ role: 'user', content: quote, timestamp: 1000 }]);
  await memory.drain('new-fact');
  assert.equal(memory.status().pending, 0);
  assert.equal(memory.store.list()[0].revision, 1);
  assert.equal(memory.store.list()[0].content, quote);
});

test('semantic recall finds nonlexical preferences and returns every selected fact without a default cap', { timeout: 5000 }, async t => {
  const f = fixture(t);
  const preferences = [
    { key: '阅读字形偏好', content: '简体中文', quote: '我读简体中文最顺手。' },
    ...Array.from({ length: 30 }, (_, index) => ({ key: `工作设置${index}`,
      content: `工作选项${index}采用自定方案。`, quote: `工作选项${index}采用自定方案。` })),
  ];
  let selected = [];
  const provider = fakeProvider(({ operation, input }) => {
    if (operation === 'extract') {
      return { facts: preferences.map(value => fact(input.sources[0], value.key, value.content, value.quote)) };
    }
    for (const value of selected) {
      assert.ok(input.facts.some(candidate => candidate.id === value.id),
        'semantic selection must receive candidates even when lexical search has no match');
    }
    return { ids: selected.map(value => value.id) };
  });
  const memory = await f.open(() => provider);
  await memory.enqueue('preferences', [{ role: 'user', content: preferences.map(value => value.quote).join('\n'), timestamp: 1000 }]);
  await memory.drain();
  const facts = await memory.store.list();
  assert.equal(facts.length, preferences.length);
  const language = facts.find(value => value.key === preferences[0].key);
  assert.ok(language);
  const query = 'Which alphabet feels natural when I read?';
  assert.equal((await memory.store.search(query)).length, 0, 'the semantic fixture must have no lexical hit');
  selected = [language];
  const context = await memory.recall(query, 'new-session');
  assert.ok(context.includes(language.content));
  assert.ok(context.includes(language.id));
  assert.match(context, new RegExp(`revision\\s*[=:]\\s*${language.revision}\\b`, 'i'));
  assert.ok(context.includes(language.sources[0].messageId));
  assert.ok(context.includes(language.sources[0].sessionId));
  assert.ok(!context.includes(preferences[1].content), 'unselected memories must stay out of the context');

  selected = facts;
  const all = await memory.recall('What preferences should guide my routine?', 'new-session');
  for (const value of facts) {
    assert.ok(all.includes(value.id), `missing selected memory ${value.id}`);
    assert.ok(all.includes(value.content), `missing content for ${value.id}`);
  }
  assert.ok(f.providerSessions.includes('new-session'), 'recall must resolve the requesting session provider');
});

test('revision-bound correction replaces recalled content and rejects a stale overwrite', { timeout: 5000 }, async t => {
  const f = fixture(t);
  const sessionId = 'corrections';
  const originalQuote = '我阅读繁体文字更舒服。';
  const correctedQuote = '我换习惯了，以后只用简体。';
  const staleQuote = '现在请改用英文。';
  const originalContent = '请默认使用繁体中文。';
  const correctedContent = '请默认使用简体中文。';
  let original;
  let stage = 'original';
  const provider = fakeProvider(({ operation, input }) => {
    if (operation === 'recall') {
      assert.ok(input.facts.every(value => value.content !== originalContent));
      return { ids: [original.id] };
    }
    const source = input.sources[0];
    if (stage === 'original') return { facts: [fact(source, 'writing-script', originalContent, originalQuote)] };
    return { facts: [{ ...fact(source, 'writing-script', stage === 'corrected' ? correctedContent : '默认使用英文。',
      stage === 'corrected' ? correctedQuote : staleQuote), replaces_id: original.id, expected_revision: original.revision }] };
  });
  const memory = await f.open(() => provider);
  await memory.enqueue(sessionId, [{ role: 'user', content: originalQuote, timestamp: 1000 }]);
  await memory.drain(sessionId);
  [original] = await memory.store.list();
  assert.ok(original);

  stage = 'corrected';
  await memory.enqueue(sessionId, [{ role: 'user', content: correctedQuote, timestamp: 2000 }]);
  await memory.drain(sessionId);
  const current = await memory.store.get(original.id);
  assert.equal(current.content, correctedContent);
  assert.equal(current.revision, original.revision + 1);
  assert.equal((await memory.store.list()).length, 1);
  assert.ok((await memory.store.revisions(original.id)).some(value =>
    value.content === originalContent && value.revision === original.revision));
  const context = await memory.recall('我以后该看哪种文字？', 'another-session');
  assert.ok(context.includes(correctedContent));
  assert.ok(!context.includes(originalContent));

  stage = 'stale';
  await memory.enqueue(sessionId, [{ role: 'user', content: staleQuote, timestamp: 3000 }]);
  await expectPendingFailure(memory, sessionId);
  const unchanged = await memory.store.get(original.id);
  assert.equal(unchanged.content, correctedContent);
  assert.equal(unchanged.revision, current.revision);
  const afterStale = await memory.recall('我以后该看哪种文字？', 'another-session');
  assert.ok(afterStale.includes(correctedContent));
  assert.ok(!afterStale.includes(originalContent));
  assert.ok(!afterStale.includes('默认使用英文。'));
});

for (const operation of ['correction', 'forget']) {
  test(`R1 service consumes old evidence with a new topic key after ${operation} and restart without recalling it`, { timeout: 5000 }, async t => {
    const f = fixture(t); const oldContent = 'Prefer old-script.';
    const provider = fakeProvider(({ operation: action, input }) => action === 'recall'
      ? { ids: input.facts.map(value => value.id) }
      : { facts: [fact(input.sources[0], 'new-topic-spelling', oldContent)] });
    const writer = await f.open(() => provider);
    const original = (await writer.store.upsert({ key: 'original-topic', content: oldContent,
      sources: [{ sessionId: 'session', messageId: 'original', role: 'user', quote: oldContent, createdAt: 1000 }] })).fact;
    if (operation === 'correction') await writer.store.upsert({ key: original.key, content: 'Prefer current-script.', expectedRevision: 1,
      sources: [{ sessionId: 'session', messageId: 'correction', role: 'user', quote: 'Prefer current-script.', createdAt: 2000 }] });
    else await writer.store.forget(original.id, 1);
    const messages = [{ role: 'user', content: oldContent, timestamp: 1000 }];
    await writer.enqueue('session', messages);
    assert.equal(pending(writer), 1); writer.close();
    const reopened = await f.open(() => provider);
    await reopened.drain('session');
    assert.equal(pending(reopened), 0); assert.equal(reopened.status().lastError, undefined);
    assert.equal(reopened.status().lastExtraction.facts, 0);
    const recalled = await reopened.recall('Which script?', 'another-session');
    assert.equal(recalled.includes(oldContent), false);
    assert.equal(reopened.store.list(true).length, 1);
    assert.equal(reopened.store.get(original.id).status, operation === 'forget' ? 'forgotten' : 'active');
    if (operation === 'correction') assert.equal(recalled.includes('Prefer current-script.'), true);
    const calls = provider.calls.length; reopened.close();
    const consumed = await f.open(() => provider);
    await consumed.enqueue('session', messages); await consumed.drain('session');
    assert.equal(provider.calls.length, calls); assert.equal(pending(consumed), 0);
    assert.equal(consumed.store.get(original.id).revision, 2);
  });
}

test('R1 service ignores known-key forgotten candidates while committing unrelated evidence in the same job', { timeout: 5000 }, async t => {
  const f = fixture(t); const oldContent = 'Forgotten preference.'; const freshContent = 'Keep the verified new setting.';
  const provider = fakeProvider(({ input }) => ({ facts: [
    fact(input.sources[0], 'fresh-setting', freshContent, freshContent, 'fact'),
    fact(input.sources[0], 'private-setting', oldContent, oldContent),
  ] }));
  const memory = await f.open(() => provider);
  const forgotten = (await memory.store.upsert({ key: 'private-setting', content: oldContent })).fact;
  await memory.store.forget(forgotten.id);
  await memory.enqueue('session', [{ role: 'user', content: `${freshContent}\n${oldContent}`, timestamp: 1000 }]);
  await memory.drain('session');
  assert.equal(pending(memory), 0); assert.equal(memory.status().lastExtraction.facts, 1);
  assert.deepEqual(memory.store.list().map(value => value.content), [freshContent]);
  assert.equal(memory.store.get(forgotten.id).status, 'forgotten');
});

test('R2 skipped replay does not let earlier valid candidates escape a later revision conflict', { timeout: 5000 }, async t => {
  const f = fixture(t); let memory; let firstResponse;
  const provider = fakeProvider(async ({ input }) => {
    if (!firstResponse) {
      const a = input.existing.find(value => value.key === 'A'); const b = input.existing.find(value => value.key === 'B');
      firstResponse = { facts: [
        { ...fact(input.sources[0], 'A', 'new-A', 'new-A', 'fact'), replaces_id: a.id, expected_revision: a.revision },
        fact(input.sources[0], 'forgotten-alias', 'forgotten-value', 'forgotten-value', 'fact'),
        { ...fact(input.sources[0], 'B', 'new-B', 'new-B', 'fact'), replaces_id: b.id, expected_revision: b.revision },
      ] };
      await memory.store.upsert({ key: 'B', content: 'concurrent-B', expectedRevision: b.revision });
    }
    return firstResponse;
  });
  memory = await f.open(() => provider);
  for (const key of ['A', 'B']) await memory.store.upsert({ key, content: `old-${key}` });
  const forgotten = (await memory.store.upsert({ key: 'private', content: 'forgotten-value' })).fact;
  await memory.store.forget(forgotten.id);
  await memory.enqueue('session', [{ role: 'user', content: 'new-A new-B forgotten-value', timestamp: Date.now() }]);
  const primary = path.join(f.root, 'managed-memory.json');
  await assert.rejects(memory.drain('session'), error => error.code === 'MEMORY_REVISION_CONFLICT');
  assert.deepEqual(memory.store.list().map(value => [value.key, value.content, value.revision]), [['A', 'old-A', 1], ['B', 'concurrent-B', 2]]);
  const snapshot = fs.readFileSync(primary, 'utf8');
  await assert.rejects(memory.drain('session'), error => error.code === 'MEMORY_REVISION_CONFLICT');
  assert.equal(fs.readFileSync(primary, 'utf8'), snapshot);
  assert.equal(pending(memory), 1); assert.equal(memory.status().jobs[0].attempts, 2);
  assert.equal(memory.store.get(forgotten.id).status, 'forgotten');
});

test('R2 a concurrent correction rolls back the extraction batch and restart can retry successfully', { timeout: 5000 }, async t => {
  const f = fixture(t); let memory; let firstResponse; let refreshRevision = false;
  const snapshots = [];
  const provider = fakeProvider(async ({ operation, input }) => {
    if (operation === 'recall') return { ids: input.facts.map(value => value.id) };
    snapshots.push(input.existing.map(value => [value.key, value.revision]));
    const response = { facts: input.existing.map(value => ({
      ...fact(input.sources[0], value.key, `new-${value.key}`, `new-${value.key}`, 'fact'),
      replaces_id: value.id, expected_revision: value.revision,
    })) };
    if (!firstResponse) {
      firstResponse = response;
      await memory.store.upsert({ key: 'B', content: 'concurrent-B', expectedRevision: 1,
        sources: [{ sessionId: 'session', messageId: 'concurrent', role: 'user', quote: 'concurrent-B', createdAt: 1500 }] });
    }
    return refreshRevision ? response : firstResponse;
  });
  memory = await f.open(() => provider);
  for (const key of ['A', 'B']) await memory.store.upsert({ key, content: `old-${key}`,
    sources: [{ sessionId: 'session', messageId: `original-${key}`, role: 'user', quote: `old-${key}`, createdAt: 1000 }] });
  const original = memory.store.list(); const b = original.find(value => value.key === 'B');
  await memory.enqueue('session', [{ role: 'user', content: 'new-A and new-B', timestamp: 2000 }]);
  const bConflict = error => error.code === 'MEMORY_REVISION_CONFLICT' && error.message.includes(b.id);
  await assert.rejects(memory.drain('session'), bConflict);
  assert.deepEqual(snapshots[0], [['A', 1], ['B', 1]]);
  assert.deepEqual(memory.store.list().map(value => [value.content, value.revision]), [['old-A', 1], ['concurrent-B', 2]]);
  const primary = path.join(f.root, 'managed-memory.json');
  const before = [primary, `${primary}.bak`].map(file => fs.readFileSync(file, 'utf8'));
  memory.close();
  const restarted = await f.open(() => provider);
  await assert.rejects(restarted.drain('session'), bConflict);
  assert.deepEqual([primary, `${primary}.bak`].map(file => fs.readFileSync(file, 'utf8')), before);
  assert.equal(restarted.status().jobs[0].attempts, 2); assert.equal(pending(restarted), 1);
  refreshRevision = true;
  await restarted.drain('session');
  assert.deepEqual(snapshots.at(-1), [['A', 1], ['B', 2]]);
  assert.deepEqual(restarted.store.list().map(value => [value.content, value.revision]), [['new-A', 2], ['new-B', 3]]);
  assert.equal(restarted.store.revisions(original[0].id).length, 2);
  assert.equal(pending(restarted), 0); assert.equal(restarted.status().lastError, undefined);
  const recalled = await restarted.recall('Which values apply?', 'another-session');
  assert.equal(recalled.includes('new-A'), true); assert.equal(recalled.includes('new-B'), true);
  assert.equal(recalled.includes('old-A'), false); assert.equal(recalled.includes('concurrent-B'), false);
});

test('provider failure retains pending evidence for retry and recall falls back to keywords', { timeout: 5000 }, async t => {
  const f = fixture(t);
  const sessionId = 'provider-retry';
  const quote = '项目根目录固定为 /work/demo。';
  let offline = true;
  const provider = fakeProvider(({ input }) => {
    if (offline) throw new Error('fixture provider offline');
    return { facts: [fact(input.sources[0], 'project-root', quote, quote, 'fact')] };
  });
  const memory = await f.open(() => provider);
  await memory.enqueue(sessionId, [{ role: 'user', content: quote, timestamp: 1000 }]);
  await expectPendingFailure(memory, sessionId);
  assert.match(memory.status().lastError, /fixture provider offline/);
  assert.deepEqual(await memory.store.list(), []);
  const failedSourceId = provider.calls[0].input.sources[0].messageId;

  offline = false;
  await memory.drain(sessionId);
  assert.equal(pending(memory), 0);
  assert.equal((await memory.store.list()).length, 1);
  assert.ok(provider.calls.length >= 2);
  assert.equal(provider.calls.at(-1).input.sources[0].messageId, failedSourceId);

  offline = true;
  const fallback = await memory.recall('项目根目录', 'fallback-session');
  assert.ok(fallback.includes(quote));
  assert.equal(memory.status().lastRecall.mode, 'lexical');
  assert.match(memory.status().lastRecall.error, /fixture provider offline/);
  assert.ok(f.errors.some(error => error instanceof Error && /fixture provider offline/.test(error.message)));
});

test('cancelled recall starts no model call and in-flight cancellation starts no follow-up', { timeout: 5000 }, async t => {
  const f = fixture(t);
  const sessionId = 'cancelled-request';
  const quote = '我偏好简体中文。';
  let current;
  let cancelDuringRecall;
  const provider = fakeProvider(({ operation, input }) => {
    if (operation === 'extract') return { facts: [fact(input.sources[0], 'language', '简体中文', quote)] };
    cancelDuringRecall.abort(new Error('fixture cancelled during recall'));
    return { ids: [current.id] };
  });
  const memory = await f.open(() => provider);
  await memory.enqueue(sessionId, [{ role: 'user', content: quote, timestamp: 1000 }]);
  const alreadyCancelled = new AbortController();
  alreadyCancelled.abort(new Error('fixture already cancelled'));
  await assert.rejects(memory.recall('Which alphabet should I use?', sessionId, alreadyCancelled.signal), /fixture already cancelled/);
  assert.equal(provider.calls.length, 0, 'pre-cancelled recall must not start extraction or selection');
  assert.ok(pending(memory) > 0);

  await memory.drain(sessionId);
  [current] = await memory.store.list();
  const calls = provider.calls.length;
  cancelDuringRecall = new AbortController();
  await assert.rejects(memory.recall('Which alphabet should I use?', sessionId, cancelDuringRecall.signal), /fixture cancelled during recall/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(provider.calls.length, calls + 1, 'cancellation must prevent retries and follow-up model calls');
  assert.equal(provider.calls.at(-1).signal.aborted, true);
});
