'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

// Load current sources in memory without rebuilding or writing dist.
const modules = new Map();
function load(file) {
  file = path.resolve(__dirname, '..', file);
  if (modules.has(file)) return modules.get(file).exports;
  const mod = new Module(file, module);
  modules.set(file, mod);
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(path.dirname(file));
  mod.require = (id) => {
    if (id.startsWith('.')) {
      const target = path.resolve(path.dirname(file), `${id}.ts`);
      if (fs.existsSync(target)) return load(target);
    }
    return Module.prototype.require.call(mod, id);
  };
  mod._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    fileName: file,
  }).outputText, file);
  return mod.exports;
}
const { LoopDetector } = load('src/main/runtime/LoopDetector.ts');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-loop-detector-'));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('iexa-loop-detector-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function runtimeFixture(t) {
  const { ToolRuntime } = load('src/main/runtime/ToolRuntime.ts');
  const root = temporary(t);
  const runtime = new ToolRuntime({
    workspaceDir: root, memoryDir: path.join(root, 'memory'), memoryEnabled: false, permissionMode: 'full',
  });
  runtime.registerDefaults();
  runtime.beginRun();
  let sequence = 0;
  const signal = new AbortController().signal;
  return {
    root, runtime,
    execute: (name, args) => runtime.execute(name, args, {
      sessionId: 'root', toolCallId: `call-${++sequence}`, workspaceDir: root, signal,
    }),
  };
}

test('loop detector canonicalizes nested object key order', () => {
  const detector = new LoopDetector(2, 6);
  detector.record('fixture', { a: 1, nested: { x: 2, y: 3 } });
  detector.record('fixture', { nested: { y: 3, x: 2 }, a: 1 });
  assert.throws(() => detector.record('fixture', { nested: { x: 2, y: 3 }, a: 1 }), /LOOP_DETECTED|重复调用/);
});

test('loop detector preserves array order and validates configuration', () => {
  const detector = new LoopDetector(1, 3);
  detector.record('fixture', { values: [1, 2] });
  assert.doesNotThrow(() => detector.record('fixture', { values: [2, 1] }));
  assert.throws(() => detector.record('fixture', { values: [1, 2] }), /LOOP_DETECTED|重复调用/);
  assert.throws(() => new LoopDetector(0, 3), /LOOP_CONFIG|invalid/);
  assert.throws(() => new LoopDetector(3, 3), /LOOP_CONFIG|invalid/);
});

test('wait_agent polling neither trips the detector nor evicts repeated shell history', () => {
  const detector = new LoopDetector(2, 6);
  const command = { command: 'echo loop-fixture' };
  detector.record('shell_execute', command);
  detector.record('shell_execute', command);
  const pending = { success: true, output: JSON.stringify({ agents: [], timedOut: true }) };
  for (let i = 0; i < 20; i++) detector.record('wait_agent', { ids: ['child'], timeout_ms: 0 }, pending);
  assert.throws(() => detector.record('shell_execute', command), { code: 'LOOP_DETECTED' });
});

for (const [name, result] of [
  ['failed', { success: false, output: 'Unknown sub-agent.' }],
  ['completed', { success: true, output: JSON.stringify({ agents: [{ status: 'completed' }], timedOut: false }) }],
  ['malformed', { success: true, output: 'not JSON' }],
]) {
  test(`repeated ${name} wait_agent results still trigger loop protection`, () => {
    const detector = new LoopDetector(2, 6);
    const args = { ids: ['child'], timeout_ms: 0 };
    detector.record('wait_agent', args, result);
    detector.record('wait_agent', args, result);
    assert.throws(() => detector.record('wait_agent', args, result), { code: 'LOOP_DETECTED' });
  });
}

test('AgentRuntime can poll a running child repeatedly and finish after receiving its result', async t => {
  const { AgentRuntime } = load('src/main/runtime/AgentRuntime.ts');
  const { SubAgentManager } = load('src/main/runtime/SubAgentManager.ts');
  const root = temporary(t);
  const started = deferred(), finish = deferred();
  let cancellations = 0;
  const manager = new SubAgentManager({
    rootSessionId: 'root', directory: path.join(root, 'agents'), workspaceDir: root,
    model: 'fixture', rootContext: () => '',
    factory: () => ({
      initialize: async () => {}, seedHistoryFromChat() {}, setSessionContext() {},
      contextSnapshot: () => '', setPermissionMode() {}, toolDefinitions: () => [],
      cancel: () => { cancellations++; finish.resolve(); },
      run: async ({ callbacks }) => {
        started.resolve();
        await finish.promise;
        callbacks.onTextDelta('child-result', 'child-result');
        callbacks.onDone('endTurn');
      },
    }),
  });
  const provider = {
    name: 'fixture', model: 'fixture', defaultMaxTokens: 512,
    async *streamMessage(messages) {
      const results = messages.flatMap(message => message.parts).filter(part => part.type === 'toolResult');
      assert.ok(results.every(result => !result.isError), JSON.stringify(results));
      const spawned = results.find(result => result.name === 'spawn_agent');
      if (!spawned) {
        yield { type: 'toolCallComplete', id: 'spawn', name: 'spawn_agent', args: { message: 'Complete the local fixture.' } };
      } else {
        await started.promise;
        const child = JSON.parse(spawned.content);
        const waits = results.filter(result => result.name === 'wait_agent');
        const last = waits.length ? JSON.parse(waits.at(-1).content) : null;
        if (last && !last.timedOut) {
          assert.equal(last.agents[0].output, 'child-result');
          yield { type: 'textDelta', text: 'Parent received child-result.' };
          yield { type: 'done', stopReason: 'endTurn' };
          return;
        }
        if (waits.length === 6) {
          finish.resolve();
          await manager.settleDescendants('root');
        }
        yield { type: 'toolCallComplete', id: `wait-${waits.length}`, name: 'wait_agent', args: { ids: [child.id], timeout_ms: 0 } };
      }
      yield { type: 'done', stopReason: 'toolUse' };
    },
  };
  const agent = new AgentRuntime({
    sessionId: 'root', workspaceDir: root, memoryDir: path.join(root, 'memory'), memoryEnabled: false,
    provider, contextWindow: 200000, permissionMode: 'full', subAgentTree: manager,
    budget: { maxTurns: 12, maxToolCalls: 12 },
  });
  const results = [], errors = [];
  let output = '', done = 0, cancelled = 0;
  const noop = () => {};
  try {
    await agent.run({
      message: 'Wait for the local child and report its result.', tools: agent.toolDefinitions(),
      callbacks: {
        onTextDelta: (_text, full) => { output = full; }, onThinkingDelta: noop,
        onToolCallStart: noop, onToolInputDelta: noop, onToolCallComplete: noop,
        onToolResult: (id, result) => { results.push({ id, ...result }); },
        onUsage: noop, onContext: noop, onDone: () => { done++; },
        onError: error => { errors.push(error); }, onCancelled: () => { cancelled++; },
      },
    });
    assert.deepEqual(errors, []);
    assert.ok(results.every(result => result.success), JSON.stringify(results));
    const waits = results.filter(result => result.id.startsWith('wait-'));
    assert.equal(waits.length, 7);
    for (const result of waits.slice(0, 6)) {
      assert.equal(result.executionStatus, 'completed');
      assert.deepEqual(JSON.parse(result.output), { agents: [], timedOut: true });
    }
    const completed = JSON.parse(waits[6].output);
    assert.equal(completed.timedOut, false);
    assert.equal(completed.agents.length, 1);
    assert.equal(completed.agents[0].status, 'completed');
    assert.equal(completed.agents[0].output, 'child-result');
    assert.equal(output, 'Parent received child-result.');
    assert.equal(done, 1);
    assert.equal(cancelled, 0);
    assert.equal(agent.getState().status, 'completed');
    assert.equal(agent.isRunning(), false);
    assert.equal(manager.hasActiveWork(), false);
    assert.equal(cancellations, 0);
  } finally {
    finish.resolve();
    await manager.settleAll();
  }
});

test('ToolRuntime still blocks a fourth identical real shell command', async t => {
  const { execute } = runtimeFixture(t);
  const args = { command: 'echo loop-fixture', tool_title: 'Loop fixture' };
  for (let i = 0; i < 3; i++) {
    const result = await execute('shell_execute', args);
    assert.equal(result.success, true, result.output);
    assert.equal(result.output.trim(), 'loop-fixture');
  }
  const result = await execute('shell_execute', args);
  assert.equal(result.success, false);
  assert.equal(result.executionStatus, 'failed');
  assert.match(result.output, /shell_execute.*重复调用/);
});

test('changing read results remain usable, while identical reads still stop', async t => {
  const { execute, root } = runtimeFixture(t);
  const file = path.join(root, 'changing.txt');
  for (let i = 0; i < 7; i++) {
    fs.writeFileSync(file, `revision ${i}`);
    const result = await execute('file_read', { path: file, tool_title: 'Read progress' });
    assert.equal(result.success, true, result.output);
    assert.match(result.output, new RegExp(`revision ${i}`));
  }
  for (let i = 0; i < 2; i++) assert.equal((await execute('file_read', { path: file, tool_title: 'Changed label' })).success, true);
  const repeated = await execute('file_read', { path: file, tool_title: 'Another label' });
  assert.equal(repeated.success, false);
  assert.match(repeated.output, /重复调用/);
});
