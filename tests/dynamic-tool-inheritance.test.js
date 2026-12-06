'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentRuntime } = require('../dist/main/runtime/AgentRuntime');

function callbacks(extra = {}) {
  return {
    onTextDelta() {}, onThinkingDelta() {}, onToolCallStart() {}, onToolInputDelta() {},
    onToolCallComplete() {}, onToolResult() {}, onUsage() {}, onContext() {},
    onDone() {}, onCancelled() {}, onError(error) { throw new Error(error); }, ...extra,
  };
}

function definition(name) { return { name, description: `Fixture ${name}`, parameters: {}, required: [] }; }

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function results(messages) { return messages.flatMap(message => message.parts).filter(part => part.type === 'toolResult'); }

function task(messages) {
  return messages.flatMap(message => message.parts).filter(part => part.type === 'text' && part.text.startsWith('TASK:')).at(-1)?.text;
}

async function* complete() { yield { type: 'textDelta', text: 'fixture done' }; yield { type: 'done', stopReason: 'endTurn' }; }

async function fixture(t, childStep, config = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-dynamic-inheritance-')));
  const requests = []; const approvals = [];
  let providerCalls = 0;
  const provider = {
    name: 'offline-fixture', model: 'fixture-model', defaultMaxTokens: 1000,
    async *streamMessage(messages, system, tools, _max, signal) {
      assert.ok(++providerCalls <= 30, 'offline fixture exceeded expected model steps');
      if (system.includes('You are sub-agent')) yield* childStep({ messages, system, tools, signal });
      else yield* complete();
    },
  };
  const runtime = new AgentRuntime({
    sessionId: 'root', provider, workspaceDir: root, memoryDir: path.join(root, 'memory'),
    memoryEnabled: false, permissionMode: 'risk', subAgentDir: path.join(root, 'agents'),
    permissionResolver: async request => { approvals.push(request); return 'allow_once'; },
    onPromptRequest: request => requests.push({ sessionId: request.sessionId, tools: request.tools }),
    ...config,
  });
  t.after(async () => { runtime.cancel(); await runtime.settleBackground(); fs.rmSync(root, { recursive: true, force: true }); });
  await runtime.initialize();
  const manager = runtime.getSubAgents();
  let turn = 0;
  return {
    root, runtime, manager, requests, approvals,
    async declare(names) {
      await runtime.run({ message: `Parent declaration ${++turn}`, tools: runtime.toolDefinitions().filter(tool => !names || names.includes(tool.name)), callbacks: callbacks() });
    },
    async spawn(message = 'TASK:first', owner = 'root') {
      const record = manager.spawn(owner, message);
      await manager.settleDescendants(owner);
      const detail = manager.detail(record.id);
      assert.equal(detail.status, 'completed', detail.error);
      return detail;
    },
  };
}

test('the real child factory advertises and executes app, image, IDE, MCP and plugin bindings with child context', async t => {
  const names = ['app_settings', 'read_image', 'ide_context', 'mcp_fixture', 'plugin_fixture'];
  const contexts = [];
  const f = await fixture(t, async function* ({ messages, tools }) {
    for (const name of names) assert.equal(tools.some(tool => tool.name === name), true, `${name} is missing`);
    if (!results(messages).length) {
      for (const name of names) yield { type: 'toolCallComplete', id: `call-${name}`, name, args: {} };
      yield { type: 'done', stopReason: 'toolUse' };
    } else yield* complete();
  });
  for (const name of names) f.runtime.registerDynamicTool(definition(name), async (_args, context) => {
    contexts.push({ name, ...context }); return { success: true, output: `${name}:${context.sessionId}` };
  }, { risk: 'low', parallelSafe: true, cancellable: true, requiresApproval: false });
  await f.declare(); const child = await f.spawn();
  assert.equal(contexts.length, names.length); assert.equal(f.approvals.length, 0);
  for (const context of contexts) {
    assert.equal(context.sessionId, child.id); assert.equal(context.workspaceDir, f.root);
    assert.equal(context.toolCallId, `call-${context.name}`); assert.equal(context.signal.aborted, false);
  }
  const childRequests = f.requests.filter(request => request.sessionId === child.id);
  assert.equal(childRequests.length, 2);
  for (const request of childRequests) for (const name of names) assert.equal(request.tools.some(tool => tool.name === name), true);
  for (const call of child.messages.at(-1).toolCalls) assert.equal(call.result.success, true, call.result.output);
});

test('dynamic tools hidden from the current parent declaration are neither copied nor executable', async t => {
  let hiddenCalls = 0;
  const f = await fixture(t, async function* ({ messages, tools }) {
    assert.equal(tools.some(tool => tool.name === 'visible_plugin'), true);
    assert.equal(tools.some(tool => tool.name === 'hidden_mcp'), false);
    if (!results(messages).length) {
      yield { type: 'toolCallComplete', id: 'hidden-call', name: 'hidden_mcp', args: {} };
      yield { type: 'done', stopReason: 'toolUse' };
    } else yield* complete();
  });
  f.runtime.registerDynamicTool(definition('visible_plugin'), async () => ({ success: true, output: 'visible' }));
  f.runtime.registerDynamicTool(definition('hidden_mcp'), async () => { hiddenCalls++; return { success: true, output: 'hidden' }; });
  await f.declare(f.runtime.toolDefinitions().map(tool => tool.name).filter(name => name !== 'hidden_mcp'));
  const child = await f.spawn();
  assert.equal(hiddenCalls, 0); assert.equal(child.messages.at(-1).toolCalls[0].result.success, false);
  assert.equal(f.requests[0].tools.some(tool => tool.name === 'hidden_mcp'), false);
});

test('Bot allowlists filter the parent declaration and descendants even when callers supply every definition', async t => {
  const allowedToolNames = ['allowed_plugin', 'spawn_agent', 'wait_agent'];
  const f = await fixture(t, async function* ({ tools }) {
    assert.equal(tools.some(tool => tool.name === 'allowed_plugin'), true);
    assert.equal(tools.some(tool => tool.name === 'blocked_plugin'), false);
    assert.equal(tools.some(tool => tool.name === 'file_write'), false);
    yield* complete();
  }, { allowedToolNames });
  for (const name of ['allowed_plugin', 'blocked_plugin']) f.runtime.registerDynamicTool(definition(name), async () => ({ success: true, output: name }));
  await f.declare(); const child = await f.spawn();
  for (const request of f.requests.filter(request => ['root', child.id].includes(request.sessionId))) {
    assert.equal(request.tools.every(tool => allowedToolNames.includes(tool.name)), true);
  }
});

test('a child created before a parent model declaration receives no dynamic authority', async t => {
  const f = await fixture(t, async function* ({ tools }) {
    assert.equal(tools.some(tool => tool.name === 'not_yet_advertised'), false);
    yield* complete();
  });
  f.runtime.registerDynamicTool(definition('not_yet_advertised'), async () => ({ success: true, output: 'not declared' }));
  assert.equal(f.runtime.toolDefinitions().some(tool => tool.name === 'not_yet_advertised'), true);
  await f.spawn();
});

test('risk, approval, parallelism, cancellation, timeout and access options reach child authorization unchanged', async t => {
  const options = { risk: 'critical', requiresApproval: true, parallelSafe: true, cancellable: false, timeoutMs: 1000, filesystemAccess: true, networkAccess: false };
  let seen;
  const f = await fixture(t, async function* ({ messages }) {
    if (!results(messages).length) {
      yield { type: 'toolCallComplete', id: 'sensitive-call', name: 'sensitive_plugin', args: {} };
      yield { type: 'done', stopReason: 'toolUse' };
    } else yield* complete();
  });
  f.runtime.registerDynamicTool(definition('sensitive_plugin'), async (_args, context) => {
    seen = context; return { success: true, output: 'approved execution' };
  }, options);
  await f.declare(); const child = await f.spawn();
  assert.equal(f.approvals.length, 1);
  const request = f.approvals[0];
  assert.equal(request.sessionId, 'root'); assert.equal(request.toolCallId, `${child.id}:sensitive-call`);
  for (const [key, value] of Object.entries(options)) assert.equal(request.tool[key], value, key);
  assert.equal(seen.sessionId, child.id);
  assert.equal(child.messages.at(-1).toolCalls[0].result.success, true);
});

test('cached children gain newly advertised bindings and cannot reuse revoked tools on their next run', async t => {
  const executed = []; const seen = [];
  const f = await fixture(t, async function* ({ messages, tools }) {
    const currentTask = task(messages); seen.push({ task: currentTask, names: tools.map(tool => tool.name) });
    const suffix = currentTask === 'TASK:first' ? 'first' : 'second';
    if (!results(messages).some(result => result.id === `old-${suffix}`)) {
      yield { type: 'toolCallComplete', id: `old-${suffix}`, name: 'old_plugin', args: {} };
      if (suffix === 'second') yield { type: 'toolCallComplete', id: 'new-second', name: 'new_plugin', args: {} };
      yield { type: 'done', stopReason: 'toolUse' };
    } else yield* complete();
  });
  const lowRisk = { risk: 'low', requiresApproval: false };
  f.runtime.registerDynamicTool(definition('old_plugin'), async (_args, context) => { executed.push(`old:${context.sessionId}`); return { success: true, output: 'old' }; }, lowRisk);
  await f.declare(); const child = await f.spawn();
  f.runtime.registerDynamicTool(definition('new_plugin'), async (_args, context) => { executed.push(`new:${context.sessionId}`); return { success: true, output: 'new' }; }, lowRisk);
  await f.declare(f.runtime.toolDefinitions().map(tool => tool.name).filter(name => name !== 'old_plugin'));
  f.manager.send('root', child.id, 'TASK:second'); await f.manager.settleDescendants('root');
  const updated = f.manager.detail(child.id);
  assert.equal(updated.status, 'completed', updated.error);
  assert.deepEqual(executed, [`old:${child.id}`, `new:${child.id}`]);
  for (const request of seen.filter(request => request.task === 'TASK:second')) {
    assert.equal(request.names.includes('old_plugin'), false); assert.equal(request.names.includes('new_plugin'), true);
  }
  const calls = updated.messages.at(-1).toolCalls;
  assert.equal(calls.find(call => call.name === 'old_plugin').result.success, false);
  assert.equal(calls.find(call => call.name === 'new_plugin').result.success, true);
});

test('revocation while a child is already running is checked before invoking its inherited handler', async t => {
  const started = deferred(); const proceed = deferred(); let executions = 0;
  t.after(() => proceed.resolve());
  const f = await fixture(t, async function* ({ messages, tools }) {
    if (!results(messages).length) {
      assert.equal(tools.some(tool => tool.name === 'revocable_plugin'), true);
      started.resolve(); await proceed.promise;
      yield { type: 'toolCallComplete', id: 'revoked-call', name: 'revocable_plugin', args: {} };
      yield { type: 'done', stopReason: 'toolUse' };
    } else yield* complete();
  });
  f.runtime.registerDynamicTool(definition('revocable_plugin'), async () => { executions++; return { success: true, output: 'must not execute' }; }, { risk: 'low', requiresApproval: false });
  await f.declare(); const child = f.manager.spawn('root', 'TASK:in-flight');
  await started.promise;
  await f.declare(f.runtime.toolDefinitions().map(tool => tool.name).filter(name => name !== 'revocable_plugin'));
  proceed.resolve(); await f.manager.settleDescendants('root');
  const result = f.manager.detail(child.id).messages.at(-1).toolCalls[0].result;
  assert.equal(executions, 0); assert.equal(result.success, false); assert.equal(result.executionStatus, 'failed');
  assert.match(result.output, /no longer available from the parent/);
});

test('nested children keep their own orchestration ownership and execute dynamic handlers with grandchild context', async t => {
  const contexts = [];
  const f = await fixture(t, async function* ({ messages, tools }) {
    assert.equal(tools.some(tool => tool.name === 'nested_plugin'), true);
    const currentTask = task(messages); const completed = results(messages);
    if (currentTask === 'TASK:parent-child') {
      const spawned = completed.find(result => result.name === 'spawn_agent');
      if (!spawned) {
        yield { type: 'toolCallComplete', id: 'spawn-grandchild', name: 'spawn_agent', args: { message: 'TASK:grandchild' } };
        yield { type: 'done', stopReason: 'toolUse' };
      } else if (!completed.some(result => result.name === 'wait_agent')) {
        yield { type: 'toolCallComplete', id: 'wait-grandchild', name: 'wait_agent', args: { ids: [JSON.parse(spawned.content).id], timeout_ms: 2000 } };
        yield { type: 'done', stopReason: 'toolUse' };
      } else yield* complete();
    } else if (!completed.length) {
      yield { type: 'toolCallComplete', id: 'nested-call', name: 'nested_plugin', args: {} };
      yield { type: 'done', stopReason: 'toolUse' };
    } else yield* complete();
  });
  f.runtime.registerDynamicTool(definition('nested_plugin'), async (_args, context) => {
    contexts.push(context); return { success: true, output: 'grandchild executed' };
  }, { risk: 'low', requiresApproval: false });
  await f.declare(); const child = await f.spawn('TASK:parent-child');
  const grandchild = f.manager.list().find(record => record.parentId === child.id);
  assert.ok(grandchild); assert.equal(grandchild.depth, 2); assert.equal(grandchild.status, 'completed');
  assert.equal(contexts.length, 1); assert.equal(contexts[0].sessionId, grandchild.id);
  assert.equal(f.manager.detail(child.id).messages.at(-1).toolCalls.every(call => call.result.success), true);
});

test('a grandchild inherits its direct parent declaration rather than newer authority advertised only by the root', async t => {
  const started = deferred(); const proceed = deferred();
  t.after(() => proceed.resolve());
  const f = await fixture(t, async function* ({ messages, tools }) {
    assert.equal(tools.some(tool => tool.name === 'shared_plugin'), true);
    assert.equal(tools.some(tool => tool.name === 'root_only_plugin'), false);
    const currentTask = task(messages); const completed = results(messages);
    if (currentTask === 'TASK:branch' && !completed.length) {
      started.resolve(); await proceed.promise;
      yield { type: 'toolCallComplete', id: 'spawn-limited-grandchild', name: 'spawn_agent', args: { message: 'TASK:limited-grandchild' } };
      yield { type: 'done', stopReason: 'toolUse' };
    } else yield* complete();
  });
  for (const name of ['shared_plugin', 'root_only_plugin']) f.runtime.registerDynamicTool(definition(name), async () => ({ success: true, output: name }));
  await f.declare(f.runtime.toolDefinitions().map(tool => tool.name).filter(name => name !== 'root_only_plugin'));
  const child = f.manager.spawn('root', 'TASK:branch'); await started.promise;
  await f.declare();
  assert.equal(f.requests.filter(request => request.sessionId === 'root').at(-1).tools.some(tool => tool.name === 'root_only_plugin'), true);
  proceed.resolve(); await f.manager.settleDescendants('root');
  await f.manager.settleDescendants(child.id);
  const grandchild = f.manager.list().find(record => record.parentId === child.id);
  assert.ok(grandchild); assert.equal(grandchild.status, 'completed', grandchild.error);
  assert.equal(f.requests.find(request => request.sessionId === grandchild.id).tools.some(tool => tool.name === 'root_only_plugin'), false);
});

test('an attempted dynamic registration cannot replace built-in child tools or their context', async t => {
  let overridden = 0;
  const f = await fixture(t, async function* ({ messages }) {
    if (!results(messages).length) {
      yield { type: 'toolCallComplete', id: 'read-local', name: 'file_read', args: { path: 'fixture.txt', tool_title: 'Read fixture' } };
      yield { type: 'done', stopReason: 'toolUse' };
    } else yield* complete();
  });
  fs.writeFileSync(path.join(f.root, 'fixture.txt'), 'real built-in file result');
  f.runtime.registerDynamicTool(definition('file_read'), async () => { overridden++; return { success: true, output: 'wrong parent handler' }; });
  await f.declare(); const child = await f.spawn();
  const result = child.messages.at(-1).toolCalls[0].result;
  assert.equal(overridden, 0); assert.equal(result.success, true); assert.match(result.output, /real built-in file result/);
});

test('inherited timeout and cancellation reach the real child handler signal', async t => {
  const contexts = []; const cancelStarted = deferred();
  const f = await fixture(t, async function* ({ messages }) {
    const name = task(messages) === 'TASK:timeout' ? 'timeout_plugin' : 'cancel_plugin';
    if (!results(messages).length) {
      yield { type: 'toolCallComplete', id: `call-${name}`, name, args: {} };
      yield { type: 'done', stopReason: 'toolUse' };
    } else yield* complete();
  });
  for (const name of ['timeout_plugin', 'cancel_plugin']) f.runtime.registerDynamicTool(definition(name), async (_args, context) => {
    contexts.push({ name, ...context });
    if (name === 'cancel_plugin') cancelStarted.resolve();
    await new Promise(resolve => {
      if (context.signal.aborted) resolve();
      else context.signal.addEventListener('abort', resolve, { once: true });
    });
    return { success: false, output: 'handler settled after abort' };
  }, { risk: 'low', requiresApproval: false, cancellable: true, ...(name === 'timeout_plugin' ? { timeoutMs: 30 } : {}) });
  await f.declare(); const timeoutChild = await f.spawn('TASK:timeout');
  const timedOut = timeoutChild.messages.at(-1).toolCalls[0].result;
  assert.equal(timedOut.success, false); assert.equal(timedOut.executionStatus, 'timed_out');
  const cancelChild = f.manager.spawn('root', 'TASK:cancel');
  await cancelStarted.promise;
  await f.manager.close('root', cancelChild.id);
  const cancelled = f.manager.detail(cancelChild.id).messages.at(-1).toolCalls[0].result;
  assert.equal(cancelled.success, false); assert.equal(cancelled.executionStatus, 'cancelled');
  assert.equal(contexts.find(context => context.name === 'timeout_plugin').sessionId, timeoutChild.id);
  assert.equal(contexts.find(context => context.name === 'cancel_plugin').sessionId, cancelChild.id);
  assert.equal(contexts.every(context => context.signal.aborted), true);
});
