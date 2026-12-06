'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, '../src/main/server.ts'), 'utf8');
const tree = ts.createSourceFile('server.ts', source, ts.ScriptTarget.Latest, true);
function load(name, context) {
  const fn = tree.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  assert.ok(fn, name);
  vm.runInNewContext(ts.transpileModule(fn.getText(tree), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  return context[name];
}

test('refused transcript writes reject explicitly and never call the writer', async () => {
  for (const mode of ['unreadable', 'unexpected-shrink']) {
    let writes = 0;
    const saveMessages = load('saveMessages', {
      messageStore: {
        loadSync() { if (mode === 'unreadable') throw new Error('fixture damaged transcript'); return Array(30).fill({}); },
        save: async () => { writes++; },
      },
      encodeRollbacks: value => value, ROLLBACK_DIR: 'unused',
    });
    await assert.rejects(saveMessages('fixture', [{ role: 'user', content: 'new' }]), /Session write refused/);
    assert.equal(writes, 0);
  }
});

test('intentional transcript shrinking still persists', async () => {
  let saved;
  const saveMessages = load('saveMessages', {
    messageStore: { loadSync: () => Array(30).fill({}), save: async (_id, value) => { saved = value; } },
    encodeRollbacks: value => value, ROLLBACK_DIR: 'unused',
  });
  await saveMessages('fixture', [], { allowShrink: true });
  assert.equal(saved.length, 0);
});

test('memory evidence is queued only after transcript persistence succeeds', async () => {
  for (const failing of [true, false]) {
    const events = [];
    const prompt = { role: 'user', content: 'durable evidence', timestamp: 1 };
    let queued;
    const context = {
      groupFileChanges: () => [], agentCache: new Map(),
      normalizeThinkingLevel: value => value, getThinkingLevel: () => 'medium',
      withSessionWrite: async (_id, action) => action(), loadMessages: () => [prompt],
      messageLimitFor: () => 2000,
      saveMessages: async () => { events.push('save'); if (failing) throw new Error('fixture disk write failed'); events.push('saved'); },
      memoryForSession: () => ({ enqueue: async (_id, value) => { events.push('enqueue'); queued = value; } }),
      loadSessionStore: () => ({ sessions: [{ id: 'fixture' }] }), saveSessionStore() {}, saveSessionContext() {},
      automaticWebDAV: { request: () => events.push('sync') }, console,
    };
    const save = load('saveSessionMessages', context);
    const call = save('fixture', [], prompt, 'assistant prose', [{ id: 'actual-tool', name: 'file_read', args: {},
      result: { success: true, output: 'persisted tool evidence' } }], undefined);
    if (failing) {
      await assert.rejects(call, /fixture disk write failed/);
      assert.deepEqual(events, ['save']);
      assert.equal(queued, undefined);
    } else {
      await call;
      assert.deepEqual(events, ['save', 'saved', 'enqueue', 'sync']);
      assert.equal(queued[1].toolCalls[0].result.output, 'persisted tool evidence');
    }
  }
});
