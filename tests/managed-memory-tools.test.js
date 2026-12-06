'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MemoryTools } = require('../dist/main/tools/ToolExecutors');
const { ManagedMemoryStore } = require('../dist/main/memory/ManagedMemoryStore');
const { ToolRuntime } = require('../dist/main/runtime/ToolRuntime');
const { makeAgentTools } = require('../dist/main/tools/ToolDefinitions');

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-managed-memory-tools-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const memoryDir = path.join(root, 'memory');
  return { root, memoryDir, tools: new MemoryTools(memoryDir) };
}

function facts(result) {
  assert.equal(result.success, true, result.output);
  assert.ok(Array.isArray(result.metadata?.facts), 'recall exposes current facts and source pointers');
  return result.metadata.facts;
}

function savedFact(result) {
  assert.equal(result.success, true, result.output);
  assert.equal(result.metadata.id, result.metadata.fact.id);
  assert.equal(result.metadata.revision, result.metadata.fact.revision);
  assert.ok(result.metadata.id);
  assert.ok(Number.isSafeInteger(result.metadata.revision));
  assert.match(result.output, new RegExp(result.metadata.id));
  assert.match(result.output, new RegExp(`revision: ${result.metadata.revision}`));
  return result.metadata.fact;
}

function runtimeAt(root, memoryDir) {
  const runtime = new ToolRuntime({ workspaceDir: root, memoryDir, permissionMode: 'full' });
  runtime.registerDefaults();
  runtime.beginRun();
  let counter = 0;
  return (name, args, sessionId = 'memory-session') => runtime.execute(name, args, {
    signal: new AbortController().signal,
    workspaceDir: root,
    sessionId,
    toolCallId: `memory-call-${++counter}`,
  });
}

test('saved facts and their source pointers survive a fresh MemoryTools instance', async t => {
  const { memoryDir, tools } = fixture(t);
  const fact = savedFact(await tools.writeMemory('memorypersistence481 prefers jasmine tea', {
    key: 'preference.drink', kind: 'preference', aliases: ['teachoice481'],
    sessionId: 'original-session', messageId: 'original-call', sourceQuote: 'I prefer jasmine tea.',
  }));
  const recalled = await new MemoryTools(memoryDir).getMemory('teachoice481');
  const current = facts(recalled);
  assert.equal(current.length, 1);
  assert.equal(current[0].id, fact.id);
  assert.equal(current[0].revision, fact.revision);
  assert.equal(current[0].content, fact.content);
  assert.equal(current[0].kind, 'preference');
  assert.deepEqual(current[0].aliases, ['teachoice481']);
  assert.equal(current[0].sources[0].role, 'manual');
  assert.equal(current[0].sources[0].sessionId, 'original-session');
  assert.equal(current[0].sources[0].messageId, 'original-call');
  assert.equal(current[0].sources[0].quote, 'I prefer jasmine tea.');
  assert.match(recalled.output, /original-session/);
  assert.match(recalled.output, /original-call/);
  assert.match(recalled.output, /manual/);
});

test('direct writes without options use nonempty manual pointers and numeric source timestamps', async t => {
  const { memoryDir, tools } = fixture(t);
  const before = Date.now();
  const fact = savedFact(await tools.writeMemory('directmanualsentinel481'));
  assert.equal(fact.sources.length, 1);
  const source = fact.sources[0];
  assert.equal(source.role, 'manual');
  assert.ok(source.sessionId.trim());
  assert.ok(source.messageId.trim());
  assert.equal(source.quote, fact.content);
  assert.equal(typeof source.createdAt, 'number');
  assert.ok(source.createdAt >= before && source.createdAt <= Date.now());
  const recalled = facts(await new MemoryTools(memoryDir).getMemory('directmanualsentinel481'));
  assert.equal(recalled.length, 1);
  assert.deepEqual(recalled[0].sources, fact.sources);
});

test('corrections use the returned revision and never recall the obsolete value', async t => {
  const { memoryDir, tools } = fixture(t);
  const old = savedFact(await tools.writeMemory('staleespresso481', { key: 'preference.drink' }));
  const corrected = savedFact(await tools.writeMemory('currentoolong672', {
    factId: old.id, expectedRevision: old.revision,
  }));
  assert.equal(corrected.id, old.id);
  assert.ok(corrected.revision > old.revision);
  const fresh = new MemoryTools(memoryDir);
  assert.deepEqual(facts(await fresh.getMemory('staleespresso481')), []);
  const current = facts(await fresh.getMemory('currentoolong672'));
  assert.equal(current.length, 1);
  assert.equal(current[0].id, old.id);
  assert.equal(current[0].revision, corrected.revision);
  assert.equal(current[0].content, 'currentoolong672');
  assert.doesNotMatch((await fresh.getMemory()).output, /staleespresso481/);
  const stale = await tools.writeMemory('rejectedcorrection983', { factId: old.id, expectedRevision: old.revision });
  assert.equal(stale.success, false);
  assert.match(stale.output, /revision|conflict/i);
  assert.deepEqual(facts(await fresh.getMemory('rejectedcorrection983')), []);
});

test('managed Markdown logs do not split a fact or replay its old paragraphs', async t => {
  const { memoryDir, tools } = fixture(t);
  const original = '## Profile\nmultilineobsolete481\n\n- storedprocedure672';
  const old = savedFact(await tools.writeMemory(original, { key: 'profile.multiline' }));
  const firstRead = facts(await new MemoryTools(memoryDir).getMemory());
  assert.equal(firstRead.length, 1);
  assert.equal(firstRead[0].content, original);
  const updated = savedFact(await tools.writeMemory('multilinereplacement983', {
    factId: old.id, expectedRevision: old.revision,
  }));
  const recalled = facts(await new MemoryTools(memoryDir).getMemory());
  assert.equal(recalled.length, 1);
  assert.equal(recalled[0].id, updated.id);
  assert.equal(recalled[0].content, updated.content);
  assert.deepEqual(facts(await new MemoryTools(memoryDir).getMemory('multilineobsolete481')), []);
});

test('forget writes a persistent tombstone and old daily logs do not resurrect it', async t => {
  const { memoryDir, tools } = fixture(t);
  const old = savedFact(await tools.writeMemory('forgettingsentinel481', { key: 'private.note' }));
  const forgotten = savedFact(await tools.writeMemory(undefined, {
    operation: 'forget', factId: old.id, expectedRevision: old.revision,
  }));
  assert.equal(forgotten.id, old.id);
  assert.equal(forgotten.status, 'forgotten');
  assert.ok(forgotten.revision > old.revision);
  const fresh = new MemoryTools(memoryDir);
  await fresh.initialize();
  assert.deepEqual(facts(await fresh.getMemory('forgettingsentinel481')), []);
  assert.deepEqual(facts(await fresh.getMemory()), []);
  const store = new ManagedMemoryStore(memoryDir);
  await store.initialize();
  await store.importLegacy();
  assert.equal((await store.get(old.id)).status, 'forgotten');
  assert.equal((await store.list()).length, 0);
  assert.equal((await store.list(true)).length, 1);
});

test('legacy Markdown imports once, excludes SOUL and stays forgotten after a file changes', async t => {
  const { memoryDir } = fixture(t);
  fs.mkdirSync(memoryDir);
  const legacy = path.join(memoryDir, '2026-12-01.md');
  fs.writeFileSync(legacy, '# Memory Log - 2026-12-01\n\n### 2026-12-01 09:00:00\nlegacysentinel481\n');
  fs.writeFileSync(path.join(memoryDir, 'SOUL.md'), '# Personality\nsoulonlysentinel672\n');
  const tools = new MemoryTools(memoryDir);
  const imported = facts(await tools.getMemory('legacysentinel481'));
  assert.equal(imported.length, 1);
  assert.equal(imported[0].sources[0].role, 'legacy');
  assert.deepEqual(facts(await tools.getMemory('soulonlysentinel672')), []);
  savedFact(await tools.writeMemory('', {
    operation: 'forget', factId: imported[0].id, expectedRevision: imported[0].revision,
  }));
  fs.appendFileSync(legacy, '\n### 2026-12-01 10:00:00\nlegacynewfact983\n');
  const fresh = new MemoryTools(memoryDir);
  assert.deepEqual(facts(await fresh.getMemory('legacysentinel481')), []);
  assert.equal(facts(await fresh.getMemory('legacynewfact983')).length, 1);
  assert.deepEqual(facts(await fresh.getMemory('soulonlysentinel672')), []);
});

test('recall has no implicit 20 or 50 limit and respects only an explicit limit', async t => {
  const { root, memoryDir, tools } = fixture(t);
  for (let index = 0; index < 60; index++) {
    savedFact(await tools.writeMemory(`recallcatalog481 item ${index}`, { key: `catalog.${index}` }));
  }
  const fresh = new MemoryTools(memoryDir);
  assert.equal(facts(await fresh.getMemory()).length, 60);
  assert.equal(facts(await fresh.getMemory('recallcatalog481')).length, 60);
  assert.equal(facts(await fresh.getMemory('recallcatalog481', 55)).length, 55);
  assert.equal(facts(await fresh.getMemory('recallcatalog481', 3)).length, 3);
  const run = runtimeAt(root, memoryDir);
  assert.equal(facts(await run('memory_get', { keywords: 'recallcatalog481' })).length, 60);
  assert.equal(facts(await run('memory_get', { keywords: 'recallcatalog481', limit: 55 })).length, 55);
});

test('runtime records the real tool pointer and keeps model-supplied source quotes manual', async t => {
  const { root, memoryDir } = fixture(t);
  const run = runtimeAt(root, memoryDir);
  const quote = 'A model-supplied note with no verified user message.';
  const fact = savedFact(await run('memory_write', {
    content: 'runtimememory481', key: 'runtime.note', kind: 'lesson', aliases: ['runtimealias672'], source_quote: quote,
  }, 'actual-session'));
  assert.equal(fact.kind, 'lesson');
  assert.deepEqual(fact.aliases, ['runtimealias672']);
  assert.equal(fact.sources.length, 1);
  assert.equal(fact.sources[0].sessionId, 'actual-session');
  assert.equal(fact.sources[0].messageId, 'memory-call-1');
  assert.equal(fact.sources[0].role, 'manual');
  assert.equal(fact.sources[0].quote, quote);
  assert.ok(Number.isFinite(fact.sources[0].createdAt));
  const corrected = savedFact(await run('memory_write', {
    content: 'runtimecorrected983', fact_id: fact.id, expected_revision: fact.revision,
  }));
  assert.equal(corrected.id, fact.id);
  const forgotten = savedFact(await run('memory_write', {
    operation: 'forget', fact_id: corrected.id, expected_revision: corrected.revision,
  }));
  assert.equal(forgotten.status, 'forgotten');
  assert.deepEqual(facts(await run('memory_get', { keywords: 'runtimecorrected983' })), []);
});

test('empty saves, missing revision pairs and forget without an ID fail without writing', async t => {
  const { root, memoryDir, tools } = fixture(t);
  for (const content of ['', ' \n\t ', undefined, null]) {
    const result = await tools.writeMemory(content);
    assert.equal(result.success, false);
    assert.match(result.output, /content.*empty/i);
  }
  for (const options of [
    { factId: 'missing' }, { expectedRevision: 1 }, { operation: 'forget' },
    { operation: 'forget', factId: 'missing' },
    { factId: 'missing', expectedRevision: 0 },
  ]) {
    assert.equal((await tools.writeMemory('notpersisted481', options)).success, false);
  }
  assert.equal(fs.existsSync(memoryDir), false);
  const run = runtimeAt(root, memoryDir);
  for (const args of [
    {}, { content: ' \n ' }, { operation: 'forget' },
    { content: 'notpersisted481', fact_id: 'missing' },
    { content: 'notpersisted481', expected_revision: 1 },
    { content: 'notpersisted481', fact_id: 'missing', expected_revision: 0 },
  ]) {
    assert.equal((await run('memory_write', args)).success, false);
  }
  assert.equal(fs.existsSync(memoryDir), false);
});

test('memory schemas allow content-free forgetting and unbounded explicit recall', () => {
  const definitions = makeAgentTools(true);
  const write = definitions.find(definition => definition.name === 'memory_write');
  const read = definitions.find(definition => definition.name === 'memory_get');
  assert.deepEqual(write.required, ['tool_title']);
  assert.equal(write.parameters.content.type, 'string');
  assert.deepEqual(write.parameters.operation.enumValues, ['save', 'forget']);
  assert.deepEqual(write.parameters.kind.enumValues, ['fact', 'preference', 'procedure', 'lesson']);
  assert.equal(write.parameters.fact_id.type, 'string');
  assert.equal(write.parameters.expected_revision.type, 'integer');
  assert.equal(write.parameters.source_quote.type, 'string');
  assert.equal(read.parameters.limit.maximum, undefined);
});
