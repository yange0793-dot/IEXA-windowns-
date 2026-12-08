'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

// Load current source in memory without writing or relying on the shared dist.
const sourceModules = new Map();
function loadSource(filename) {
  filename = path.resolve(__dirname, '..', filename);
  if (sourceModules.has(filename)) return sourceModules.get(filename).exports;
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  sourceModules.set(filename, loaded);
  loaded.require = id => {
    if (id.startsWith('.')) {
      const target = path.resolve(path.dirname(filename), id);
      if (fs.existsSync(target + '.ts')) return loadSource(target + '.ts');
    }
    return Module.prototype.require.call(loaded, id);
  };
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    reportDiagnostics: true,
  });
  assert.equal((compiled.diagnostics || []).filter(item => item.category === ts.DiagnosticCategory.Error).length, 0);
  loaded._compile(compiled.outputText, filename);
  return loaded.exports;
}

const { AgentRuntime } = loadSource('src/main/runtime/AgentRuntime.ts');
const { SubAgentManager } = loadSource('src/main/runtime/SubAgentManager.ts');
const { contextWindowForModel, compactThresholdForWindow } = loadSource('src/main/agent/ContextCompactor.ts');

const results = messages => messages.flatMap(message => message.parts).filter(part => part.type === 'toolResult');
const text = messages => messages.flatMap(message => message.parts).filter(part => part.type === 'text').map(part => part.text).join('\n');
function* answer(value = 'child route verified') {
  yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 7 } };
  yield { type: 'textDelta', text: value };
  yield { type: 'done', stopReason: 'endTurn' };
}
function* delegate(messages, message, nickname) {
  const previous = results(messages);
  const spawned = previous.find(part => part.name === 'spawn_agent');
  if (!spawned) {
    yield { type: 'toolCallComplete', id: 'spawn-' + nickname, name: 'spawn_agent', args: { message, nickname } };
    yield { type: 'done', stopReason: 'toolUse' };
  } else if (!previous.some(part => part.name === 'wait_agent')) {
    yield { type: 'toolCallComplete', id: 'wait-' + nickname, name: 'wait_agent', args: { ids: [JSON.parse(spawned.content).id], timeout_ms: 2000 } };
    yield { type: 'done', stopReason: 'toolUse' };
  } else {
    yield* answer('delegation complete');
  }
}
function callbacks(extra = {}) {
  return { onTextDelta() {}, onThinkingDelta() {}, onToolCallStart() {}, onToolInputDelta() {},
    onToolCallComplete() {}, onToolResult() {}, onUsage() {}, onContext() {}, onDone() {},
    onCancelled() {}, onError(error) { assert.fail(error); }, ...extra };
}

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-child-route-'));
  const calls = [], contexts = [], usage = [], changes = [], prompts = [], runtimes = [];
  const usageByProfile = new Map();
  const originalRun = AgentRuntime.prototype.run;
  t.mock.method(AgentRuntime.prototype, 'run', function(request, options) {
    const sessionId = this.getState().sessionId;
    return originalRun.call(this, { ...request, callbacks: { ...request.callbacks,
      onContext: value => { contexts.push({ sessionId, ...value }); request.callbacks.onContext(value); },
    } }, options);
  });
  t.mock.method(globalThis, 'fetch', async () => assert.fail('Runtime route tests must not make network requests.'));
  function provider(name, model, defaultMaxTokens, handler = () => answer()) {
    return { name, model, defaultMaxTokens,
      async *streamMessage(messages, system, tools, maxTokens, signal) {
        calls.push({ provider: name, model, maxTokens, system, messages: structuredClone(messages), tools: tools.map(tool => tool.name), aborted: signal.aborted });
        yield* handler(messages, system);
      },
    };
  }
  const main = provider('main-fixture', 'fixture-main', 8192,
    messages => delegate(messages, 'selected child task', 'selected-child'));
  const child = provider('child-fixture', 'fixture-child', 1024);
  const base = { sessionId: 'route-root', provider: main, profileId: 'main-profile', profileName: 'Main profile',
    workspaceDir: directory, memoryDir: path.join(directory, 'memory'), memoryEnabled: false,
    permissionMode: 'risk', subAgentDir: path.join(directory, 'agents'), maxTokens: 4096, contextWindow: 262144,
    onSubAgentChange: record => changes.push(structuredClone(record)),
    onPromptRequest: request => prompts.push({ sessionId: request.sessionId, provider: request.provider, model: request.model }),
    onSubAgentUsage: (value, record) => {
      usage.push({ ...value, id: record.id, profileId: record.profileId, provider: record.provider, model: record.model });
      const total = usageByProfile.get(record.profileId) || { inputTokens: 0, outputTokens: 0 };
      total.inputTokens += value.inputTokens; total.outputTokens += value.outputTokens;
      usageByProfile.set(record.profileId, total);
    },
  };
  const selected = { subAgentProvider: child, subAgentProfileId: 'child-profile', subAgentProfileName: 'Child profile',
    subAgentMaxTokens: 512, subAgentContextWindow: 65536 };
  async function runtime(overrides = {}) {
    const value = new AgentRuntime({ ...base, ...overrides });
    runtimes.push(value); await value.initialize(); return value;
  }
  t.after(async () => {
    for (const value of runtimes) value.cancel();
    for (const value of runtimes) await value.settleBackground();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('iexa-child-route-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { directory, calls, contexts, usage, usageByProfile, changes, prompts, provider, main, child, base, selected, runtime };
}

async function run(runtime, message = 'Delegate the local route check.') {
  let output = '';
  const toolResults = [];
  await runtime.run({ message, tools: runtime.toolDefinitions(), callbacks: callbacks({
    onTextDelta: (_delta, full) => { output = full; },
    onToolResult: (id, result) => toolResults.push({ id, ...result }),
  }) });
  await runtime.settleBackground();
  assert.ok(toolResults.every(result => result.success), JSON.stringify(toolResults));
  return output;
}

function assertRoute(record, provider, profileId, profileName) {
  assert.deepEqual({ model: record.model, profileId: record.profileId, profileName: record.profileName, provider: record.provider },
    { model: provider.model, profileId, profileName, provider: provider.name });
}

function assertContext(f, sessionId, contextWindow, maxTokens) {
  const statuses = f.contexts.filter(value => value.sessionId === sessionId);
  assert.ok(statuses.length >= 2, 'Actual pre-request and provider-usage context callbacks must be emitted.');
  assert.ok(statuses.every(value => value.contextWindow === contextWindow));
  assert.ok(statuses.every(value => value.compactThreshold === compactThresholdForWindow(contextWindow, maxTokens)));
}

test('real runtime spawns/waits using only the selected child provider and persists its identity and usage', async t => {
  const f = fixture(t), root = await f.runtime(f.selected);
  assert.equal(await run(root), 'delegation complete');
  const manager = root.getSubAgents(), records = manager.list();
  assert.equal(records.length, 1);
  const record = manager.detail(records[0].id);
  assert.equal(record.status, 'completed');
  assert.equal(record.output, 'child route verified');
  for (const value of [record, records[0], ...f.changes.filter(item => item.id === record.id),
    SubAgentManager.read(path.join(f.directory, 'agents'), 'route-root')[0]]) {
    assertRoute(value, f.child, 'child-profile', 'Child profile');
    assert.equal(Object.hasOwn(value, 'apiKey'), false);
  }
  const childCalls = f.calls.filter(value => value.system.includes('You are sub-agent'));
  assert.equal(childCalls.length, 1);
  assert.equal(childCalls[0].provider, f.child.name);
  assert.equal(childCalls[0].model, f.child.model);
  assert.equal(childCalls[0].maxTokens, 512);
  assert.equal(childCalls[0].aborted, false);
  assert.ok(f.calls.filter(value => value.provider === f.main.name).every(value => !value.system.includes('You are sub-agent')));
  assert.deepEqual(f.prompts.filter(value => value.sessionId === record.id), [{ sessionId: record.id, provider: f.child.name, model: f.child.model }]);
  assertContext(f, record.id, 65536, 512);
  assertContext(f, 'route-root', 262144, 4096);
  assert.deepEqual(f.usage, [{ inputTokens: 11, outputTokens: 7, id: record.id,
    profileId: 'child-profile', provider: f.child.name, model: f.child.model }]);
  assert.deepEqual(f.usageByProfile.get('child-profile'), { inputTokens: 11, outputTokens: 7 });
  assert.equal(f.usageByProfile.has('main-profile'), false);
  assert.equal(record.inputTokens, 11); assert.equal(record.outputTokens, 7);
});

test('selected child without explicit limits uses its own output cap and model context window', async t => {
  const f = fixture(t), root = await f.runtime({ ...f.selected, subAgentMaxTokens: undefined, subAgentContextWindow: undefined });
  const record = root.getSubAgents().spawn('route-root', 'selected defaults');
  await root.settleBackground();
  assert.equal(root.getSubAgents().detail(record.id).status, 'completed');
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].provider, f.child.name);
  assert.equal(f.calls[0].maxTokens, f.child.defaultMaxTokens);
  const window = contextWindowForModel(f.child.model, f.child.name);
  assert.notEqual(window, f.base.contextWindow);
  assertContext(f, record.id, window, f.child.defaultMaxTokens);
});

test('empty child selection inherits the main provider, profile and configured limits', async t => {
  const f = fixture(t);
  const main = f.provider(f.main.name, f.main.model, f.main.defaultMaxTokens);
  const root = await f.runtime({ provider: main, subAgentProfileId: '', subAgentProfileName: '' });
  const record = root.getSubAgents().spawn('route-root', 'inherited task');
  await root.settleBackground();
  const detail = root.getSubAgents().detail(record.id);
  assert.equal(detail.status, 'completed');
  assertRoute(detail, main, 'main-profile', 'Main profile');
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].provider, main.name);
  assert.equal(f.calls[0].maxTokens, f.base.maxTokens);
  assertContext(f, record.id, f.base.contextWindow, f.base.maxTokens);
  assert.deepEqual(f.usageByProfile.get('main-profile'), { inputTokens: 11, outputTokens: 7 });
});

test('matching saved route resumes its real runtime with prior messages and the selected provider', async t => {
  const f = fixture(t), original = await f.runtime(f.selected);
  const record = original.getSubAgents().spawn('route-root', 'saved first task');
  await original.settleBackground();
  await original.getSubAgents().close('route-root', record.id);
  const restored = await f.runtime(f.selected), manager = restored.getSubAgents();
  assert.equal(f.calls.length, 1, 'Loading saved agents must not stream automatically.');
  assert.equal(manager.resume('route-root', record.id).status, 'idle');
  manager.send('route-root', record.id, 'saved second task');
  await restored.settleBackground();
  assert.equal(f.calls.length, 2); assert.equal(f.calls[1].provider, f.child.name);
  assert.match(text(f.calls[1].messages), /saved first task/);
  assert.match(text(f.calls[1].messages), /child route verified/);
  assert.match(text(f.calls[1].messages), /saved second task/);
  assert.equal(manager.detail(record.id).status, 'completed');
  assertRoute(manager.detail(record.id), f.child, 'child-profile', 'Child profile');
});

for (const mismatch of ['profile', 'provider']) {
  test(`saved same-model child with a different ${mismatch} fails explicitly before any provider stream`, async t => {
    const f = fixture(t), original = await f.runtime(f.selected);
    const record = original.getSubAgents().spawn('route-root', 'saved route');
    await original.settleBackground();
    await original.getSubAgents().close('route-root', record.id);
    const replacement = f.provider(mismatch === 'provider' ? 'other-provider' : f.child.name,
      f.child.model, f.child.defaultMaxTokens);
    const restored = await f.runtime({ ...f.selected, subAgentProvider: replacement,
      subAgentProfileId: mismatch === 'profile' ? 'other-child-profile' : 'child-profile', subAgentProfileName: 'Other profile' });
    const manager = restored.getSubAgents();
    const beforeCalls = f.calls.length, beforeUsage = f.usage.length;
    assert.equal(manager.resume('route-root', record.id).status, 'idle');
    manager.send('route-root', record.id, 'must not reach another route');
    await restored.settleBackground();
    const detail = manager.detail(record.id);
    assert.equal(detail.status, 'failed');
    assert.match(detail.error, /子代理原接入配置与当前选择不同/);
    assert.match(detail.error, /选回原子代理配置/);
    assert.equal(f.calls.length, beforeCalls, 'No main, old-child or replacement provider may receive a request.');
    assert.equal(f.usage.length, beforeUsage);
    assert.deepEqual(detail.pendingInputs, []);
    assertRoute(detail, f.child, 'child-profile', 'Child profile');
    assertRoute(SubAgentManager.read(path.join(f.directory, 'agents'), 'route-root')[0], f.child, 'child-profile', 'Child profile');
  });
}

test('a real child spawns/waits for a grandchild using the same selected route and usage owner', async t => {
  const f = fixture(t);
  const child = f.provider(f.child.name, f.child.model, f.child.defaultMaxTokens,
    messages => text(messages).includes('grandchild leaf task') ? answer('grandchild verified')
      : delegate(messages, 'grandchild leaf task', 'selected-grandchild'));
  const root = await f.runtime({ ...f.selected, subAgentProvider: child });
  assert.equal(await run(root), 'delegation complete');
  const manager = root.getSubAgents(), records = manager.list();
  assert.equal(records.length, 2);
  const direct = records.find(record => record.depth === 1), nested = records.find(record => record.depth === 2);
  assert.ok(direct); assert.ok(nested); assert.equal(nested.parentId, direct.id);
  for (const record of records) {
    assert.equal(record.status, 'completed');
    assertRoute(record, child, 'child-profile', 'Child profile');
    assertContext(f, record.id, 65536, 512);
    assert.ok(f.prompts.filter(value => value.sessionId === record.id).every(value => value.provider === child.name && value.model === child.model));
  }
  assert.equal(manager.detail(nested.id).output, 'grandchild verified');
  const childCalls = f.calls.filter(value => value.system.includes('You are sub-agent'));
  assert.equal(childCalls.length, 4);
  assert.ok(childCalls.every(value => value.provider === child.name && value.maxTokens === 512));
  assert.ok(f.calls.filter(value => value.provider === f.main.name).every(value => !value.system.includes('You are sub-agent')));
  assert.deepEqual(new Set(f.usage.map(value => value.id)), new Set([direct.id, nested.id]));
  assert.ok(f.usage.every(value => value.profileId === 'child-profile'));
  assert.deepEqual(f.usageByProfile.get('child-profile'), { inputTokens: 22, outputTokens: 14 });
  assert.equal(f.usageByProfile.has('main-profile'), false);
});
