'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ManagedMemoryStore } = require('../dist/main/memory/ManagedMemoryStore');

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-managed-memory-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function source(messageId = 'message-1', quote = 'user supplied evidence', role = 'user') {
  return { sessionId: 'session-1', messageId, role, quote, createdAt: 1730000000000 };
}

function code(expected) { return error => error.code === expected; }

function symlink(t, target, link, directory = false) {
  try { fs.symlinkSync(target, link, directory ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file'); }
  catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') { t.skip('file symlink privilege unavailable'); return false; }
    throw error;
  }
  return true;
}

test('application-owned hidden memory directories remain usable without opening tool access', async t => {
  const workspace = fixture(t);
  for (const name of ['.iexa-memory', '.iexa-nature-memory']) {
    const root = path.join(workspace, name);
    const store = new ManagedMemoryStore(root);
    await store.initialize();
    const { fact } = await store.upsert({ key: 'language', content: 'Use concise Chinese.', sources: [source()] });
    assert.equal((await new ManagedMemoryStore(root).search('Chinese'))[0].fact.id, fact.id);
    const { PathSandbox } = require('../dist/main/security/PathSandbox');
    assert.throws(() => new PathSandbox().resolveSync(path.join(root, 'managed-memory.json'),
      { workspaceDir: workspace, permissionMode: 'risk' }), code('PATH_INTERNAL'));
  }
});

test('facts, aliases, evidence and revision history survive a restart', async t => {
  const root = fixture(t); const store = new ManagedMemoryStore(root);
  await store.initialize();
  const first = await store.upsert({ content: 'Prefer concise Chinese replies.', key: 'reply-language', kind: 'preference', aliases: ['response style'], sources: [source()] });
  assert.equal(first.created, true); assert.equal(first.changed, true);
  const updated = await store.upsert({ content: 'Prefer detailed Chinese replies.', key: first.fact.key, expectedRevision: 1, sources: [source('correction')] });
  const reopened = new ManagedMemoryStore(root); await reopened.initialize();
  assert.deepEqual(reopened.get(first.fact.id), updated.fact);
  assert.deepEqual(reopened.revisions(first.fact.id).map(fact => fact.content), [first.fact.content, updated.fact.content]);
  assert.deepEqual(reopened.list(), [updated.fact]);
  assert.equal(fs.existsSync(path.join(root, 'managed-memory.json')), true);
  assert.deepEqual(fs.readdirSync(root).filter(name => name.endsWith('.md')), []);
});

test('two instances serialize concurrent read/modify/write and readers see disk changes', async t => {
  const root = fixture(t); const first = new ManagedMemoryStore(root);
  const second = new ManagedMemoryStore(path.join(root, 'unused', '..'));
  await Promise.all([first.initialize(), second.initialize()]);
  const saved = await Promise.all(Array.from({ length: 40 }, (_, index) => (index % 2 ? first : second).upsert({ content: `Concurrent note ${index}`, key: `note-${index}` })));
  assert.equal(saved.every(result => result.created), true);
  assert.equal(first.list().length, 40); assert.equal(second.list().length, 40);
  for (const result of saved) assert.deepEqual(first.get(result.fact.id), result.fact);
  const simultaneous = await Promise.all(Array.from({ length: 12 }, (_, index) => (index % 2 ? first : second).upsert({ content: 'One shared fact', sources: [source(`shared-${index}`)] })));
  assert.equal(simultaneous.filter(result => result.created).length, 1);
  assert.equal(first.list().find(fact => fact.content === 'One shared fact').sources.length, 12);
  assert.equal((await second.search('shared')).length, 1);
});

test('canonical roots share the write queue even through a parent directory alias', async t => {
  const base = fixture(t); const parent = path.join(base, 'real'); const alias = path.join(base, 'alias');
  fs.mkdirSync(parent);
  if (!symlink(t, parent, alias, true)) return;
  const first = new ManagedMemoryStore(path.join(parent, 'memory')); const second = new ManagedMemoryStore(path.join(alias, 'memory'));
  await Promise.all(Array.from({ length: 20 }, (_, index) => (index % 2 ? first : second).upsert({ content: `Canonical ${index}` })));
  assert.equal(first.list().length, 20); assert.equal(second.list().length, 20);
});

test('corrections require the current revision and search excludes old versions', async t => {
  const root = fixture(t); const first = new ManagedMemoryStore(root); const second = new ManagedMemoryStore(root);
  const { fact } = await first.upsert({ key: 'drink', content: 'My favorite drink is coffee.' });
  await assert.rejects(first.upsert({ key: 'drink', content: 'My favorite drink is tea.' }), code('MEMORY_REVISION_CONFLICT'));
  await assert.rejects(first.upsert({ replacesId: fact.id, content: fact.content }), code('MEMORY_REVISION_CONFLICT'));
  const outcomes = await Promise.allSettled([
    first.upsert({ key: 'drink', content: 'My favorite drink is tea.', expectedRevision: 1 }),
    second.upsert({ replacesId: fact.id, content: 'My favorite drink is water.', expectedRevision: 1 }),
  ]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(outcomes.find(result => result.status === 'rejected').reason.code, 'MEMORY_REVISION_CONFLICT');
  assert.equal(first.get(fact.id).revision, 2);
  assert.deepEqual(await second.search('coffee'), []);
  assert.equal(first.revisions(fact.id)[0].content, fact.content);
  await assert.rejects(first.upsert({ replacesId: fact.id, content: fact.content, expectedRevision: 1 }), code('MEMORY_REVISION_CONFLICT'));
  assert.equal((await first.upsert({ content: 'My favorite drink is juice.', replacesId: fact.id, expectedRevision: 2 })).fact.revision, 3);
});

test('exact duplicate facts merge sources and aliases without creating another identity', async t => {
  const store = new ManagedMemoryStore(fixture(t)); const evidence = source();
  const first = await store.upsert({ content: 'Use the external drive.', key: 'storage', sources: [evidence] });
  const duplicate = await store.upsert({ content: first.fact.content, key: 'disk-location', aliases: ['workspace location'], sources: [evidence, source('message-2', 'The external drive is preferred.', 'tool')] });
  assert.equal(duplicate.created, false); assert.equal(duplicate.changed, true);
  assert.equal(duplicate.fact.id, first.fact.id); assert.equal(duplicate.fact.sources.length, 2);
  assert.equal(duplicate.fact.aliases.includes('disk-location'), true);
  assert.equal(store.list().length, 1);
  const noop = await store.upsert({ content: first.fact.content, sources: [evidence] });
  assert.equal(noop.changed, false); assert.equal(noop.fact.revision, duplicate.fact.revision);
  assert.equal((await store.search('workspace')).length, 1);
  await store.upsert({ content: 'Use a remote drive.', key: 'remote-drive' });
  await assert.rejects(store.upsert({ content: 'Use a remote drive.', replacesId: first.fact.id, expectedRevision: duplicate.fact.revision }), code('MEMORY_DUPLICATE_CONTENT'));
});

test('older automatic evidence cannot replace a newer correction even with its current revision', async t => {
  const root = fixture(t); const store = new ManagedMemoryStore(root); const reader = new ManagedMemoryStore(root);
  const oldSource = { ...source('old', 'Earlier user statement.'), createdAt: 1000 };
  const newerSource = { ...source('new', 'Corrected user statement.'), createdAt: 2000 };
  const original = await store.upsert({ content: 'Earlier value.', key: 'timeline', automatic: true, sources: [oldSource] });
  const corrected = await store.upsert({ content: 'Corrected value.', key: 'timeline', automatic: true, expectedRevision: original.fact.revision, sources: [newerSource] });
  assert.deepEqual(corrected.fact.sources, [newerSource]);
  await assert.rejects(store.upsert({ content: 'Earlier value.', key: 'timeline', automatic: true, expectedRevision: corrected.fact.revision, sources: [oldSource] }), code('MEMORY_STALE_SOURCE'));
  assert.deepEqual(reader.get(original.fact.id), corrected.fact);
  assert.deepEqual(reader.list(), [corrected.fact]);
  assert.deepEqual(await reader.search('Earlier'), []);
  const latestSource = { ...source('latest', 'Later confirmed statement.'), createdAt: 3000 };
  const latest = await store.upsert({ content: 'Latest value.', replacesId: original.fact.id, automatic: true, expectedRevision: corrected.fact.revision, sources: [latestSource] });
  assert.equal(reader.get(original.fact.id).revision, latest.fact.revision);
  assert.deepEqual(reader.list(), [latest.fact]);
});

for (const operation of ['correction', 'forget']) {
  test(`R1 automatic historical content cannot return under another key after ${operation}`, async t => {
    const root = fixture(t); const store = new ManagedMemoryStore(root);
    const content = 'Obsolete script preference.\n\nRetired formatting detail.';
    const first = await store.upsert({ key: 'original-topic', content, sources: [{ ...source('original', content), createdAt: 1000 }] });
    const current = operation === 'correction'
      ? (await store.upsert({ key: first.fact.key, content: 'Current script preference.', expectedRevision: first.fact.revision,
        sources: [{ ...source('correction', 'Current script preference.'), createdAt: 2000 }] })).fact
      : await store.forget(first.fact.id, first.fact.revision);
    const reopened = new ManagedMemoryStore(root); await reopened.initialize();
    const primary = path.join(root, 'managed-memory.json');
    const before = [primary, `${primary}.bak`].map(file => fs.readFileSync(file, 'utf8'));
    const expectedCode = operation === 'forget' ? 'MEMORY_FORGOTTEN' : 'MEMORY_OBSOLETE';
    for (const replay of [
      { key: 'new-topic-spelling', content },
      { content },
      { key: 'fragment-topic', content: 'Retired formatting detail.' },
      { key: 'explicit-topic', replacesId: first.fact.id, expectedRevision: current.revision, content },
    ]) await assert.rejects(reopened.upsert({ ...replay, automatic: true, sources: [{ ...source('replay', replay.content), createdAt: 3000 }] }), code(expectedCode));
    assert.deepEqual([primary, `${primary}.bak`].map(file => fs.readFileSync(file, 'utf8')), before);
    assert.deepEqual(await reopened.search('Obsolete'), []);
    assert.equal(reopened.get(first.fact.id).revision, current.revision);
    for (const expectedRevision of [undefined, current.revision - 1]) {
      await assert.rejects(reopened.upsert({ content, replacesId: first.fact.id, expectedRevision }), code('MEMORY_REVISION_CONFLICT'));
    }
    const restored = await reopened.upsert({ content, key: 'manually-restored-topic', replacesId: first.fact.id,
      expectedRevision: current.revision, automatic: false, sources: [source('manual-restore', content, 'manual')] });
    assert.equal(restored.fact.id, first.fact.id); assert.equal(restored.fact.revision, current.revision + 1);
    const duplicate = await reopened.upsert({ content, key: 'active-topic-alias', automatic: true, sources: [source('current-evidence', content)] });
    assert.equal(duplicate.created, false); assert.equal(duplicate.fact.id, first.fact.id);
    assert.equal(reopened.list().length, 1);
  });
}

test('R2 a batch revision conflict leaves earlier facts, history and backup unchanged', async t => {
  const root = fixture(t); const store = new ManagedMemoryStore(root); const other = new ManagedMemoryStore(root);
  const a = (await store.upsert({ key: 'a', content: 'old-A' })).fact;
  const b = (await store.upsert({ key: 'b', content: 'old-B' })).fact;
  await other.upsert({ key: b.key, content: 'concurrent-B', expectedRevision: b.revision });
  const primary = path.join(root, 'managed-memory.json');
  const before = [primary, `${primary}.bak`].map(file => fs.readFileSync(file, 'utf8'));
  const inputs = [
    { replacesId: a.id, content: 'new-A', expectedRevision: a.revision },
    { replacesId: b.id, content: 'new-B', expectedRevision: b.revision },
  ];
  for (const writer of [store, new ManagedMemoryStore(root)]) {
    await assert.rejects(writer.upsertBatch(inputs), code('MEMORY_REVISION_CONFLICT'));
    assert.deepEqual([primary, `${primary}.bak`].map(file => fs.readFileSync(file, 'utf8')), before);
    assert.equal(writer.get(a.id).revision, a.revision); assert.deepEqual(writer.revisions(a.id), [a]);
  }
  const committed = await other.upsertBatch([inputs[0], { ...inputs[1], expectedRevision: other.get(b.id).revision }]);
  assert.deepEqual(committed.map(result => [result.fact.content, result.fact.revision]), [['new-A', 2], ['new-B', 3]]);
  assert.equal(store.get(a.id).content, 'new-A'); assert.equal(store.get(b.id).content, 'new-B');
});

test('R2 an invalid or historical later batch item never persists an earlier new fact', async t => {
  const root = fixture(t); const store = new ManagedMemoryStore(root);
  assert.deepEqual(await store.upsertBatch([]), []);
  assert.equal(fs.existsSync(path.join(root, 'managed-memory.json')), false);
  const forgotten = (await store.upsert({ key: 'private', content: 'Forgotten batch value.' })).fact;
  await store.forget(forgotten.id);
  const primary = path.join(root, 'managed-memory.json'); const before = fs.readFileSync(primary, 'utf8');
  for (const [bad, expectedCode] of [
    [{ content: 'No automatic evidence.', automatic: true }, 'MEMORY_SOURCE'],
    [{ content: 'Forgotten batch value.', key: 'replay-under-new-key', automatic: true, sources: [source()] }, 'MEMORY_FORGOTTEN'],
  ]) {
    await assert.rejects(store.upsertBatch([{ content: 'Must not partially persist.' }, bad]), code(expectedCode));
    assert.equal(fs.readFileSync(primary, 'utf8'), before);
    assert.deepEqual(store.list(), []);
  }
});

test('R2 concurrent batches commit one complete revision set without mixing facts', async t => {
  const root = fixture(t); const first = new ManagedMemoryStore(root); const second = new ManagedMemoryStore(root);
  const initial = await first.upsertBatch([{ key: 'a', content: 'initial-A' }, { key: 'b', content: 'initial-B' }]);
  const batch = value => initial.map(result => ({ key: result.fact.key, content: `${value}-${result.fact.key}`, expectedRevision: 1 }));
  const outcomes = await Promise.allSettled([first.upsertBatch(batch('first')), second.upsertBatch(batch('second'))]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(outcomes.find(result => result.status === 'rejected').reason.code, 'MEMORY_REVISION_CONFLICT');
  const winner = outcomes[0].status === 'fulfilled' ? 'first' : 'second';
  assert.deepEqual(first.list().map(fact => [fact.content, fact.revision]), [[`${winner}-a`, 2], [`${winner}-b`, 2]]);
  const backup = JSON.parse(fs.readFileSync(path.join(root, 'managed-memory.json.bak'), 'utf8'));
  assert.deepEqual(backup.entries.map(entry => entry.fact.revision), [1, 1]);
});

test('automatic input requires user/tool evidence and rejects assistant-only input', async t => {
  const store = new ManagedMemoryStore(fixture(t));
  await assert.rejects(store.upsert({ content: 'Unsupported assertion.', automatic: true }), code('MEMORY_SOURCE'));
  for (const role of ['assistant', 'legacy', 'manual']) {
    await assert.rejects(store.upsert({ content: 'Unsupported assertion.', automatic: true, sources: [source('unsupported', 'a claim', role)] }), code('MEMORY_SOURCE'));
  }
  await assert.rejects(store.upsert({ content: 'Empty evidence.', automatic: true, sources: [source('empty', ' ')] }), code('MEMORY_SOURCE'));
  for (const role of ['user', 'tool']) {
    const result = await store.upsert({ content: `Supported ${role} claim.`, automatic: true, sources: [source(role, 'real evidence', role)] });
    assert.equal(result.created, true);
  }
  assert.equal(store.list().length, 2);
});

test('forgetting redacts current/history/backup text, blocks automatic revival and permits explicit manual restoration', async t => {
  const root = fixture(t); const store = new ManagedMemoryStore(root);
  const first = await store.upsert({ key: 'private-setting', content: 'sensitive-old-value', aliases: ['sensitive-alias'], sources: [source('one', 'sensitive-old-quote')] });
  const second = await store.upsert({ key: first.fact.key, content: 'sensitive-new-value', expectedRevision: 1, sources: [source('two', 'sensitive-new-quote')] });
  await assert.rejects(store.forget(first.fact.id, 1), code('MEMORY_REVISION_CONFLICT'));
  const forgotten = await store.forget(first.fact.id, second.fact.revision);
  assert.equal(forgotten.revision, 3); assert.equal(forgotten.content, ''); assert.equal(forgotten.key, first.fact.key);
  assert.deepEqual(store.list(), []); assert.deepEqual(await store.search('sensitive'), []);
  assert.equal(store.list(true).length, 1); assert.equal(store.get(first.fact.id).status, 'forgotten');
  for (const revision of store.revisions(first.fact.id)) {
    assert.equal(revision.content, ''); assert.deepEqual(revision.aliases, []);
    assert.equal(revision.sources.every(item => item.quote === ''), true);
  }
  for (const name of ['managed-memory.json', 'managed-memory.json.bak']) assert.doesNotMatch(fs.readFileSync(path.join(root, name), 'utf8'), /sensitive-/);
  const reopened = new ManagedMemoryStore(root); await reopened.initialize();
  assert.deepEqual(await reopened.forget(first.fact.id), forgotten);
  await assert.rejects(reopened.upsert({ content: 'sensitive-old-value', key: first.fact.key, automatic: true, expectedRevision: 3, sources: [source()] }), code('MEMORY_FORGOTTEN'));
  await assert.rejects(reopened.upsert({ content: 'restored-value', key: first.fact.key }), code('MEMORY_REVISION_CONFLICT'));
  const restored = await reopened.upsert({ content: 'restored-value', key: first.fact.key, expectedRevision: 3, sources: [source('manual', 'explicit restoration', 'manual')] });
  assert.equal(restored.fact.id, first.fact.id); assert.equal(restored.fact.status, 'active'); assert.equal(restored.fact.revision, 4);
  assert.equal((await reopened.search('restored-value')).length, 1);
  assert.equal(reopened.revisions(first.fact.id).slice(0, -1).every(fact => fact.content === ''), true);
});

test('automatic content-derived keys also retain forgetting tombstones', async t => {
  const store = new ManagedMemoryStore(fixture(t)); const input = { content: 'Do not revive this.', automatic: true, sources: [source()] };
  const saved = await store.upsert(input); await store.forget(saved.fact.id);
  await assert.rejects(store.upsert(input), code('MEMORY_FORGOTTEN'));
});

test('natural Chinese questions, English words, aliases and complete paths match without fixed top-k', async t => {
  const store = new ManagedMemoryStore(fixture(t));
  const saved = await store.upsert({ content: '二维图纸文件统一保存在外置硬盘的工作目录。', key: 'cad-storage', aliases: ['项目存放位置', '/Volumes/design/cad-project', 'D:\\work\\cad-project'] });
  await store.upsert({ content: 'Use Playwright for browser acceptance.', key: 'browser-checks' });
  await store.upsert({ content: 'Today the weather is sunny.' });
  const chinese = await store.search('你还记得我之前说的二维图纸应该放在哪个外置硬盘里面吗？');
  assert.equal(chinese[0].fact.id, saved.fact.id);
  assert.equal((await store.search('请问项目存放位置在哪里'))[0].fact.id, saved.fact.id);
  assert.equal((await store.search('PLAYWRIGHT'))[0].fact.key, 'browser-checks');
  for (const query of ['/Volumes/design/cad-project', 'D:\\work\\cad-project']) assert.equal((await store.search(query))[0].fact.id, saved.fact.id);
  assert.deepEqual(await store.search('unmatched-needle-8675309'), []);
  for (let index = 0; index < 65; index++) await store.upsert({ content: `Sharedkeyword result ${index}` });
  assert.equal((await store.search('sharedkeyword')).length, 65);
  assert.equal((await store.search('sharedkeyword', { limit: 2 })).length, 2);
  assert.deepEqual(await store.search('sharedkeyword', { limit: 0 }), []);
  await assert.rejects(store.search('sharedkeyword', { limit: -1 }), code('MEMORY_INPUT'));
});

test('legacy import splits logs, excludes SOUL and nested files, and is hash-idempotent across restarts', async t => {
  const root = fixture(t); const file = path.join(root, '2026.md');
  const markdown = '# Memory Log - 2026\n\n### 2026-01-01 10:00:00\nKeep CAD files on the external drive.\n\n### 2026-02-02 12:00:00\n- Prefer Chinese replies.\n- Verify actual tool results.\n';
  fs.writeFileSync(file, markdown);
  fs.writeFileSync(path.join(root, 'SOUL.md'), '# Personality\nNever treat personality as remembered evidence.');
  fs.writeFileSync(path.join(root, 'soul.MD'), 'Another personality marker.');
  fs.mkdirSync(path.join(root, 'nested')); fs.writeFileSync(path.join(root, 'nested', 'private.md'), 'nested marker');
  const originalMarkdownFiles = fs.readdirSync(root).filter(name => /\.md$/i.test(name)).sort();
  const store = new ManagedMemoryStore(root);
  assert.equal(await store.importLegacy(), 3); assert.equal(store.list().length, 3);
  for (const fact of store.list()) {
    assert.equal(fact.sources.length, 1); assert.equal(fact.sources[0].role, 'legacy');
    assert.match(fact.sources[0].sessionId, /2026\.md/); assert.match(fact.sources[0].messageId, /2026\.md/);
    assert.equal(markdown.includes(fact.sources[0].quote), true);
  }
  const jsonFile = path.join(root, 'managed-memory.json'); const persisted = fs.readFileSync(jsonFile, 'utf8');
  assert.equal(await store.importLegacy(), 0); assert.equal(fs.readFileSync(jsonFile, 'utf8'), persisted);
  const reopened = new ManagedMemoryStore(root); assert.equal(await reopened.importLegacy(), 0);
  assert.deepEqual(await reopened.search('personality'), []); assert.deepEqual(await reopened.search('nested marker'), []);
  assert.equal(fs.readFileSync(file, 'utf8'), markdown);
  assert.deepEqual(fs.readdirSync(root).filter(name => /\.md$/i.test(name)).sort(), originalMarkdownFiles);
  fs.appendFileSync(file, '\n### 2026-03-03 12:00:00\nNewly appended note.\n');
  assert.equal(await reopened.importLegacy(), 1); assert.equal(reopened.list().length, 4);
  fs.writeFileSync(file, markdown);
  assert.equal(await reopened.importLegacy(), 0);
});

test('legacy edits do not replay notes after correction or forgetting', async t => {
  const root = fixture(t); const filename = path.join(root, 'notes.md'); const store = new ManagedMemoryStore(root);
  fs.writeFileSync(filename, '# Notes\n\nOriginal legacy value.\n\nForget this legacy secret.\n');
  assert.equal(await store.importLegacy(), 2);
  const old = store.list().find(fact => fact.content === 'Original legacy value.');
  const forgotten = store.list().find(fact => fact.content === 'Forget this legacy secret.');
  await store.upsert({ content: 'Corrected current value.', replacesId: old.id, expectedRevision: old.revision });
  await store.forget(forgotten.id);
  fs.appendFileSync(filename, '\nA genuinely new entry.\n');
  assert.equal(await store.importLegacy(), 1);
  assert.equal(store.list().length, 2);
  assert.deepEqual(await store.search('Original'), []);
  assert.equal(store.get(forgotten.id).status, 'forgotten');
  assert.equal(await new ManagedMemoryStore(root).importLegacy(), 0);
});

test('daily compatibility exports never change revisions or replay obsolete/forgotten managed content', async t => {
  const root = fixture(t); const store = new ManagedMemoryStore(root);
  const obsolete = 'Obsolete location.\n\n- Old export detail.\n- Another old detail.';
  const secret = 'Forgotten export secret.\n\nA second sensitive paragraph.';
  const saved = await store.upsert({ key: 'exported-location', content: obsolete, sources: [source('manual-save', obsolete, 'manual')] });
  const forgotten = await store.upsert({ key: 'exported-secret', content: secret });
  const filename = path.join(root, '2026-12-06.md');
  fs.writeFileSync(filename, `# Memory Log - 2026-12-06\n\n### 2026-12-06 10:00:00\n${obsolete}\n\n### 2026-12-06 10:01:00\n${secret}\n`);
  assert.equal(await store.importLegacy(), 0);
  assert.equal(store.get(saved.fact.id).revision, saved.fact.revision);
  const corrected = await store.upsert({ key: saved.fact.key, content: 'Current location.', expectedRevision: saved.fact.revision, sources: [source('corrected', 'Current location.', 'manual')] });
  await store.forget(forgotten.fact.id);
  fs.appendFileSync(filename, '\n### 2026-12-06 10:03:00\nA new independent daily note.\n');
  const reopened = new ManagedMemoryStore(root);
  assert.equal(await reopened.importLegacy(), 1); assert.equal(reopened.list().length, 2);
  assert.equal(reopened.get(saved.fact.id).revision, corrected.fact.revision);
  assert.equal(reopened.get(forgotten.fact.id).status, 'forgotten');
  assert.deepEqual(await reopened.search('Obsolete'), []);
  assert.deepEqual(await reopened.search('sensitive'), []);
  assert.equal(await reopened.importLegacy(), 0);
});

test('legacy source quotes preserve original Windows line endings and fenced examples', async t => {
  const root = fixture(t); const original = '# Notes\r\n\r\nA multiline note\r\nwith its continuation.\r\n\r\n```text\r\n# example heading\r\n- example item\r\n```\r\n';
  fs.writeFileSync(path.join(root, 'windows.md'), original);
  const store = new ManagedMemoryStore(root); assert.equal(await store.importLegacy(), 2);
  for (const fact of store.list()) assert.equal(original.includes(fact.sources[0].quote), true);
  assert.equal(store.list().some(fact => fact.content.includes('# example heading\r\n- example item')), true);
});

test('invalid JSON or schema is reported explicitly and never overwritten', async t => {
  const root = fixture(t); const store = new ManagedMemoryStore(root);
  await store.upsert({ content: 'Valid note.' }); await store.upsert({ content: 'Another note.' });
  const primary = path.join(root, 'managed-memory.json'); const backup = fs.readFileSync(`${primary}.bak`, 'utf8');
  for (const broken of ['{ malformed', '{}', '{"version":1,"entries":[],"legacyImports":{}}']) {
    fs.writeFileSync(primary, broken);
    await assert.rejects(new ManagedMemoryStore(root).initialize(), code('MEMORY_CORRUPT'));
    assert.throws(() => store.list(), code('MEMORY_CORRUPT'));
    assert.throws(() => store.get('anything'), code('MEMORY_CORRUPT'));
    await assert.rejects(store.upsert({ content: 'must not overwrite' }), code('MEMORY_CORRUPT'));
    await assert.rejects(store.importLegacy(), code('MEMORY_CORRUPT'));
    assert.equal(fs.readFileSync(primary, 'utf8'), broken);
    assert.equal(fs.readFileSync(`${primary}.bak`, 'utf8'), backup);
  }
  fs.unlinkSync(primary);
  await assert.rejects(store.upsert({ content: 'must not reset' }), code('MEMORY_CORRUPT'));
  assert.equal(fs.existsSync(primary), false);
});

test('a rejected write does not poison the root-wide queue', async t => {
  const root = fixture(t); const store = new ManagedMemoryStore(root);
  const saved = await store.upsert({ content: 'Initial value.', key: 'setting' });
  const result = await Promise.allSettled([
    store.upsert({ key: 'setting', content: 'No revision supplied.' }),
    new ManagedMemoryStore(root).upsert({ content: 'Independent valid value.' }),
    store.upsert({ key: 'setting', content: 'Correct update.', expectedRevision: saved.fact.revision }),
  ]);
  assert.deepEqual(result.map(item => item.status), ['rejected', 'fulfilled', 'fulfilled']);
  assert.equal(store.list().length, 2);
});

test('memory root symlinks/junctions are rejected without touching outside files', async t => {
  const base = fixture(t); const outside = path.join(base, 'outside'); const root = path.join(base, 'memory');
  fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'secret.md'), 'outside sentinel');
  if (!symlink(t, outside, root, true)) return;
  const store = new ManagedMemoryStore(root);
  await assert.rejects(store.initialize(), /symbolic link|junction/i);
  await assert.rejects(store.upsert({ content: 'must not escape' }), /symbolic link|junction/i);
  await assert.rejects(store.importLegacy(), /symbolic link|junction/i);
  assert.throws(() => store.list(), /symbolic link|junction/i);
  assert.deepEqual(fs.readdirSync(outside), ['secret.md']);
});

test('replacing an initialized directory with a symlink is detected', async t => {
  const base = fixture(t); const root = path.join(base, 'memory'); const outside = path.join(base, 'outside');
  const store = new ManagedMemoryStore(root); await store.initialize(); fs.mkdirSync(outside); fs.rmdirSync(root);
  if (!symlink(t, outside, root, true)) return;
  await assert.rejects(store.upsert({ content: 'must not escape' }), /symbolic link|junction/i);
  await assert.rejects(store.search('outside'), /symbolic link|junction/i);
  assert.deepEqual(fs.readdirSync(outside), []);
});

for (const name of ['managed-memory.json', 'managed-memory.json.bak', 'linked.md']) {
  test(`symlinked ${name} is rejected without reading or overwriting its target`, async t => {
    const base = fixture(t); const root = path.join(base, 'memory'); const outside = path.join(base, 'outside');
    fs.mkdirSync(root); fs.writeFileSync(outside, 'outside sentinel');
    if (!symlink(t, outside, path.join(root, name))) return;
    const store = new ManagedMemoryStore(root);
    if (name.endsWith('.md')) await assert.rejects(store.importLegacy(), /regular file|symbolic link|outside/i);
    else {
      await assert.rejects(store.initialize(), /regular file|symbolic link|outside/i);
      await assert.rejects(store.upsert({ content: 'must not escape' }), /regular file|symbolic link|outside/i);
    }
    assert.equal(fs.readFileSync(outside, 'utf8'), 'outside sentinel');
  });
}
