'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createHash } = require('node:crypto');
const { setImmediate: nextTick } = require('node:timers/promises');
const sourceRoot = path.resolve(process.env.IEXA_GEMINI_LOOP_SOURCE_ROOT || path.join(__dirname, '..'));
const dist = path.resolve(process.env.IEXA_GEMINI_LOOP_DIST || path.join(__dirname, '../dist'));
const { AgentLoop } = require(path.join(dist, 'main/agent/AgentLoop'));
const { GeminiProvider } = require(path.join(dist, 'main/providers/GeminiProvider'));
const { ToolRuntime } = require(path.join(dist, 'main/runtime/ToolRuntime'));
const { BudgetManager } = require(path.join(dist, 'main/runtime/BudgetManager'));
const { SessionManager } = require(path.join(dist, 'main/session/SessionManager'));

const MODEL = 'gemini-3-pro';
const KEY = 'GEMINI-LOOP-LOCAL-FIXTURE';
const USER = 'Append the two fixture records with file_write, then report the result.';
const THOUGHT = 'PRIVATE_THOUGHT_\u4e2d\u6587';
const PREFACE = 'Appending fixture records. ';
const ANSWER = 'Both fixture records were appended.';
const FINAL_THOUGHT = 'PRIVATE_RESULT_CHECK';
const SIGNATURES = ['opaque-thought+/==', 'opaque-text+/==', 'opaque-call+/==', 'opaque-empty+/=='];
const finalParts = [
  { thought: true, text: FINAL_THOUGHT, thoughtSignature: 'opaque-final-thought+/==' },
  { text: ANSWER, thoughtSignature: 'opaque-final-answer+/==', extraProtocolField: { final: true } },
];
const clone = value => JSON.parse(JSON.stringify(value));
const sha256 = value => createHash('sha256').update(value).digest('hex');

function signedParts() {
  return [
    { thought: true, text: THOUGHT, thoughtSignature: SIGNATURES[0] },
    { text: PREFACE, thoughtSignature: SIGNATURES[1], extraProtocolField: { opaque: ['retain', 0, false, { nested: true }] } },
    ...['alpha', 'beta'].map((key, index) => ({
      functionCall: { id: `native-${key}`, name: 'file_write', args: {
        path: 'tool-executions.txt', content: `${key}\n`, append: true, tool_title: `Append ${key}`,
      } },
      ...(index === 0 ? { thoughtSignature: SIGNATURES[2], extraProtocolField: { call: true } } : {}),
    })),
    { text: '', thoughtSignature: SIGNATURES[3] },
  ];
}

function frames(parts) {
  return [
    ...parts.map(part => ({ candidates: [{ content: { role: 'model', parts: [part] } }] })),
    { candidates: [{ finishReason: 'STOP' }] },
    { usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 12, thoughtsTokenCount: 8, totalTokenCount: 120 } },
  ];
}

function observer(overrides = {}) {
  const state = { text: '', thoughts: '', deltas: [], calls: [], results: [], executions: [], statuses: [],
    done: [], errors: [], cancelled: 0, paused: 0, retries: [] };
  const callbacks = {
    onTextDelta: (delta, full) => { state.deltas.push(delta); state.text = full; },
    onThinkingDelta: delta => { state.thoughts += delta; },
    onToolCallStart() {}, onToolInputDelta() {}, onUsage() {}, onContext() {},
    onToolCallComplete: (id, name, args) => state.calls.push({ id, name, args: clone(args) }),
    onToolExecutionStart: (id, name) => state.executions.push({ id, name }),
    onToolResult: (id, result) => state.results.push({ id, result: clone(result) }),
    onToolState: event => state.statuses.push(clone(event)),
    onDone: reason => state.done.push(reason),
    onError: error => state.errors.push(error),
    onRetry: (...args) => state.retries.push(args),
    onCancelled: () => { state.cancelled++; },
    onPaused: () => { state.paused++; },
  };
  for (const [key, callback] of Object.entries(overrides)) {
    const original = callbacks[key];
    callbacks[key] = (...args) => { original?.(...args); callback(...args); };
  }
  return { state, callbacks };
}

async function fixture(t, name, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-gemini-loop-'));
  const parts = options.parts || signedParts();
  const requests = [], prompts = [], protocolErrors = [], agents = [], observations = [], savedChats = [], sessionAgents = [];
  const plan = options.plan || [frames(parts), frames(finalParts)];
  const controller = new AbortController();
  const server = http.createServer((request, response) => {
    void (async () => {
      const buffers = [];
      for await (const chunk of request) buffers.push(chunk);
      const raw = Buffer.concat(buffers);
      const body = JSON.parse(raw.toString('utf8'));
      const index = requests.length;
      const captured = { method: request.method, url: request.url, bodySha256: sha256(raw), body,
        responseFrames: plan[index], status: 200 };
      requests.push(captured);
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        assert.equal(request.method, 'POST');
        assert.equal(url.pathname, `/tenant/v1beta/models/${MODEL}:streamGenerateContent`);
        assert.equal(url.searchParams.get('key'), KEY);
        assert.equal(url.searchParams.get('alt'), 'sse');
        assert.match(request.headers['content-type'], /application\/json/);
        assert.ok(plan[index], 'unexpected extra provider request');
        assert.ok(body.tools[0].functionDeclarations.some(tool => tool.name === 'file_write'));
        if (index > 0) {
          // This endpoint enforces the same opaque replay contract as a signed Gemini turn.
          assert.deepEqual(body.contents[1], { role: 'model', parts });
        }
        if (index === 1) {
          const results = body.contents[2].parts.map(part => part.functionResponse);
          assert.deepEqual(results.map(result => result.id), parts.filter(part => part.functionCall).map(part => part.functionCall.id));
          assert.ok(results.every(result => result.name === 'file_write' && typeof result.response.result === 'string'));
          assert.equal(fs.readFileSync(path.join(root, 'tool-executions.txt'), 'utf8'), 'alpha\nbeta\n');
        }
      } catch (error) {
        captured.status = 400;
        protocolErrors.push({ request: index + 1, message: error.message });
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { code: 400, message: 'Gemini fixture rejected non-identical signed parts or unpaired tool results.' } }));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      response.flushHeaders();
      for (const frame of plan[index]) {
        const wire = Buffer.from(`data: ${JSON.stringify(frame)}\r\n\r\n`);
        const unicodeAt = wire.indexOf(Buffer.from('\u4e2d'));
        const cut = unicodeAt < 0 ? Math.floor(wire.length / 2) : unicodeAt + 1;
        response.write(wire.subarray(0, cut));
        await nextTick();
        response.write(wire.subarray(cut, wire.length - 1));
        await nextTick();
        response.write(wire.subarray(-1));
      }
      response.end();
    })().catch(error => { protocolErrors.push({ message: error.message }); response.destroy(error); });
  });
  t.after(async () => {
    controller.abort();
    for (const { loop } of agents) loop.endRun();
    for (const agent of sessionAgents) { agent.cancel(); await agent.settleBackground(); }
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
    const output = process.env.IEXA_GEMINI_LOOP_EVIDENCE_DIR;
    if (output) {
      fs.mkdirSync(output, { recursive: true });
      const prefix = process.env.IEXA_GEMINI_LOOP_EVIDENCE_PREFIX || 'gemini-loop';
      fs.writeFileSync(path.join(output, `${prefix}-${name}.json`), JSON.stringify({
        name, timestamp: new Date().toISOString(), expectedParts: parts, finalParts,
        requests: requests.map(({ body, ...request }) => ({ ...request, body: {
          contents: body.contents, generationConfig: body.generationConfig, tools: body.tools,
          systemInstructionSha256: sha256(JSON.stringify(body.systemInstruction)),
        } })), prompts, observations, protocolErrors, savedChats,
        toolFile: fs.existsSync(path.join(root, 'tool-executions.txt'))
          ? fs.readFileSync(path.join(root, 'tool-executions.txt'), 'utf8') : null,
      }, null, 2) + '\n');
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });

  async function createAgent() {
    const runtime = new ToolRuntime({ workspaceDir: root, memoryDir: path.join(root, 'memory'),
      memoryEnabled: false, permissionMode: 'full', budget: new BudgetManager({ maxTurns: 8, maxToolCalls: 8 }) });
    runtime.registerDefaults();
    const tools = runtime.definitions().filter(tool => tool.name === 'file_write');
    const provider = new GeminiProvider({ type: 'gemini', name: 'local fixture', model: MODEL,
      apiKey: KEY, baseURL: `http://127.0.0.1:${server.address().port}/tenant`, thinkingLevel: options.thinkingLevel || 'high' });
    const loop = new AgentLoop({ sessionId: 'gemini-loop', workspaceDir: root, memoryDir: path.join(root, 'memory'),
      memoryEnabled: false, provider, toolRuntime: runtime, contextWindow: 200000, maxTokens: 512,
      getAbortSignal: () => AbortSignal.any([controller.signal, t.signal]),
      onPromptRequest: request => prompts.push(clone(request.messages)) });
    await loop.initialize();
    const agent = { loop, runtime, tools };
    agents.push(agent);
    return agent;
  }
  async function createSessionAgent() {
    const { AgentRuntime } = require(path.join(dist, 'main/runtime/AgentRuntime'));
    const provider = new GeminiProvider({ type: 'gemini', name: 'local fixture', model: MODEL,
      apiKey: KEY, baseURL: `http://127.0.0.1:${server.address().port}/tenant`, thinkingLevel: options.thinkingLevel || 'high' });
    const agent = new AgentRuntime({ sessionId: 'gemini-loop', workspaceDir: root, memoryDir: path.join(root, 'memory'),
      memoryEnabled: false, provider, contextWindow: 200000, maxTokens: 512, permissionMode: 'full',
      allowedToolNames: ['file_write'], budget: { maxTurns: 8, maxToolCalls: 8 },
      onPromptRequest: request => prompts.push(clone(request.messages)) });
    sessionAgents.push(agent);
    await agent.initialize();
    return { agent, tools: agent.toolDefinitions().filter(tool => tool.name === 'file_write') };
  }
  const observe = overrides => {
    const observed = observer(overrides);
    observations.push(observed.state);
    return observed;
  };
  return { root, parts, requests, prompts, protocolErrors, observations, savedChats, createAgent, createSessionAgent, observe, agent: await createAgent() };
}

function assertReplay(f) {
  assert.equal(f.requests.length, 2, 'one tool-producing completion and one result-consuming completion');
  assert.deepEqual(f.requests[1].body.contents[1], { role: 'model', parts: f.parts }, 'second HTTP request must retain every signed wire part in order');
  assert.deepEqual(f.prompts[1][1].geminiParts, f.parts, 'metadata must be produced and stored by the real AgentLoop');
  assert.deepEqual(f.requests[1].body.contents[1].parts.filter(part => part.thoughtSignature).map(part => part.thoughtSignature), SIGNATURES);
  assert.deepEqual(f.protocolErrors, []);
}

function assertCompleted(f, observed, expectedThoughts = THOUGHT + FINAL_THOUGHT) {
  const state = observed.state;
  assert.deepEqual(state.errors, []);
  assert.deepEqual(state.retries, []);
  assert.equal(state.cancelled, 0);
  assert.deepEqual(state.done, ['endTurn']);
  assert.equal(state.text, PREFACE + ANSWER);
  assert.equal(state.deltas.join(''), state.text);
  assert.equal(state.thoughts, expectedThoughts);
  assert.ok(!state.text.includes(THOUGHT) && !state.text.includes(FINAL_THOUGHT));
  assert.deepEqual(state.calls.map(call => call.id), ['native-alpha', 'native-beta']);
  assert.deepEqual(state.executions.map(call => call.id), ['native-alpha', 'native-beta']);
  assert.equal(state.results.length, 2);
  assert.ok(state.results.every(({ result }) => result.success && result.executionStatus === 'completed'));
  assert.equal(state.statuses.filter(event => event.status === 'completed').length, 2);
  assert.equal(fs.readFileSync(path.join(f.root, 'tool-executions.txt'), 'utf8'), 'alpha\nbeta\n');
  assert.deepEqual(f.requests[1].body.contents[2].parts.map(part => part.functionResponse.response.result), state.results.map(({ result }) => result.output));
  const assistantText = f.prompts[1][1].parts.filter(part => part.type === 'text').map(part => part.text).join('');
  assert.equal(assistantText, PREFACE, 'thinking must not enter the assistant answer parts');
}

test('GML01: real AgentLoop and GeminiProvider replay signed parts after actual file tools over HTTP SSE', { timeout: 10000 }, async t => {
  const f = await fixture(t, 'signed-round-trip');
  const observed = f.observe();
  f.agent.runtime.beginRun(['file_write']);
  await f.agent.loop.run(USER, f.agent.tools, observed.callbacks);
  assertReplay(f);
  assertCompleted(f, observed);
});

test('GML02: repeated relay calls retain a late signature and execute once across real pause and resume', { timeout: 10000 }, async t => {
  const parts = signedParts();
  const firstCall = clone(parts[2]);
  delete firstCall.thoughtSignature;
  const first = frames([parts[0], parts[1], firstCall, parts[2], parts[3], parts[4]]);
  const f = await fixture(t, 'pause-late-signature', { parts, plan: [first, frames(finalParts)] });
  const observed = f.observe({ onToolResult: id => { if (id === 'native-beta') assert.equal(f.agent.loop.pause(), true); } });
  f.agent.runtime.beginRun(['file_write']);
  await f.agent.loop.run(USER, f.agent.tools, observed.callbacks);
  assert.equal(f.agent.loop.isPaused(), true);
  assert.equal(observed.state.paused, 1);
  assert.deepEqual(observed.state.done, []);
  assert.equal(f.requests.length, 1, 'no completion request may escape while the loop is paused');
  assert.equal(fs.readFileSync(path.join(f.root, 'tool-executions.txt'), 'utf8'), 'alpha\nbeta\n');
  await f.agent.loop.resume(f.agent.tools, observed.callbacks);
  assert.equal(f.agent.loop.isPaused(), false);
  assertReplay(f);
  assertCompleted(f, observed);
});

test('GML03: thinking off hides thought callbacks while the real loop still replays signed thought parts', { timeout: 10000 }, async t => {
  const f = await fixture(t, 'thinking-off', { thinkingLevel: 'off' });
  const observed = f.observe();
  f.agent.runtime.beginRun(['file_write']);
  await f.agent.loop.run(USER, f.agent.tools, observed.callbacks);
  assertReplay(f);
  assertCompleted(f, observed, '');
  assert.equal(f.requests[0].body.generationConfig.thinkingConfig.thinkingBudget, 0);
});

test('GML04: a subsequent user turn preserves prior signed messages and their disk JSON snapshot', { timeout: 10000 }, async t => {
  const f = await fixture(t, 'continuation-json', { plan: [frames(signedParts()), frames(finalParts), frames([{ text: 'Continued without rerunning tools.' }])] });
  const first = f.observe();
  f.agent.runtime.beginRun(['file_write']);
  await f.agent.loop.run(USER, f.agent.tools, first.callbacks);
  assertReplay(f);
  assertCompleted(f, first);
  f.agent.loop.endRun();
  f.agent.runtime.beginRun(['file_write']);
  const continued = f.observe();
  await f.agent.loop.run('Continue using the completed tool evidence.', f.agent.tools, continued.callbacks);
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.requests[2].body.contents[1], { role: 'model', parts: f.parts });
  assert.deepEqual(f.requests[2].body.contents[3], { role: 'model', parts: finalParts });
  assert.deepEqual(continued.state.done, ['endTurn']);
  assert.deepEqual(continued.state.calls, []);
  assert.equal(continued.state.text, 'Continued without rerunning tools.');
  assert.equal(fs.readFileSync(path.join(f.root, 'tool-executions.txt'), 'utf8'), 'alpha\nbeta\n');
  const store = new SessionManager(path.join(f.root, 'wire-snapshots'));
  await store.save('captured-loop-history', f.prompts[2]);
  const restored = new SessionManager(path.join(f.root, 'wire-snapshots')).loadSync('captured-loop-history');
  assert.deepEqual(restored, f.prompts[2]);
  assert.deepEqual(restored[1].geminiParts, f.parts);
  assert.deepEqual(restored[3].geminiParts, finalParts);
  assert.deepEqual(f.protocolErrors, []);
});

async function persistChat(f, observed, agent) {
  // Reuse the actual terminal chat writer, as session-message-persistence.test.js does.
  const ts = require('typescript');
  const source = fs.readFileSync(path.join(sourceRoot, 'src/main/server.ts'), 'utf8');
  const tree = ts.createSourceFile('server.ts', source, ts.ScriptTarget.Latest, true);
  const functions = tree.statements.filter(node => ts.isFunctionDeclaration(node)
    && ['withSessionWrite', 'saveSessionMessages'].includes(node.name?.text));
  assert.equal(functions.length, 2);
  const store = new SessionManager(path.join(f.root, 'chat-sessions'));
  const context = {
    groupFileChanges: require(path.join(dist, 'main/session/FileChangeUndo')).groupFileChanges,
    saveMessages: (id, messages) => store.save(id, messages), loadMessages: id => store.loadSync(id) || [],
    sessionWriteChains: new Map(), messageLimitFor: () => 2000,
    agentCache: new Map([['gemini-loop', agent]]),
    saveSessionContext() {}, loadSessionStore: () => ({ sessions: [{ id: 'gemini-loop' }] }),
    saveSessionStore() {}, automaticWebDAV: { request() {} },
    normalizeThinkingLevel: level => level, getThinkingLevel: () => 'high', STREAM_RATE_VERSION: 2,
  };
  vm.runInNewContext(ts.transpileModule(functions.map(fn => fn.getText(tree)).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, context);
  const toolCalls = observed.state.calls.map(call => ({ ...call,
    result: observed.state.results.find(result => result.id === call.id).result }));
  await context.saveSessionMessages('gemini-loop', [], { role: 'user', content: USER, timestamp: Date.now() },
    observed.state.text, toolCalls, undefined, observed.state.thoughts, 'high');
  const saved = new SessionManager(path.join(f.root, 'chat-sessions')).loadSync('gemini-loop');
  f.savedChats.push(clone(saved));
  return saved;
}

function projectClientMessages(messages) {
  const ts = require('typescript');
  const source = fs.readFileSync(path.join(sourceRoot, 'src/main/server.ts'), 'utf8');
  const tree = ts.createSourceFile('server.ts', source, ts.ScriptTarget.Latest, true);
  const functions = tree.statements.filter(node => ts.isFunctionDeclaration(node)
    && ['clientFileChange', 'clientMessages'].includes(node.name?.text));
  assert.equal(functions.length, 2);
  const context = { exports: {} };
  vm.runInNewContext(ts.transpileModule(functions.map(fn => fn.getText(tree)).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText, context);
  return context.clientMessages(messages);
}

test('GML05: persisted chat rehydrates a fresh real AgentLoop without dropping Gemini signatures', { timeout: 10000 }, async t => {
  const f = await fixture(t, 'restart-replay', { plan: [frames(signedParts()), frames(finalParts), frames([{ text: 'Restored session accepted.' }])] });
  const original = await f.createSessionAgent();
  const first = f.observe();
  await original.agent.run({ message: USER, tools: original.tools, callbacks: first.callbacks });
  assertReplay(f);
  assertCompleted(f, first);
  const exported = original.agent.getGeminiHistory();
  assert.deepEqual(exported.map(message => message.role), ['assistant', 'user', 'assistant']);
  assert.deepEqual(exported[0].geminiParts, f.parts, 'getGeminiHistory must remain available after AgentRuntime ends the run');
  assert.deepEqual(exported[2].geminiParts, finalParts);
  exported[0].geminiParts[0].thoughtSignature = 'CHANGED-EXPORT-COPY';
  assert.deepEqual(original.agent.getGeminiHistory()[0].geminiParts, f.parts,
    'mutating an exported snapshot must not modify the live signed protocol record');
  const saved = await persistChat(f, first, original.agent);
  assert.equal(saved[1].content, PREFACE + ANSWER);
  assert.equal(saved[1].thinking, THOUGHT + FINAL_THOUGHT);
  assert.equal(saved[1].toolCalls.length, 2);
  assert.deepEqual(saved[1].geminiHistory, original.agent.getGeminiHistory());
  const beforeProjection = JSON.stringify(saved);
  const display = projectClientMessages(saved);
  assert.equal(display[1].content, saved[1].content);
  assert.equal(display[1].toolCalls.length, 2);
  assert.ok(display.every(message => !Object.hasOwn(message, 'geminiHistory')),
    'clientMessages must remove the native protocol history from every displayed message');
  assert.doesNotMatch(JSON.stringify(display), /thoughtSignature|opaque-call|opaque-final-answer/);
  assert.equal(JSON.stringify(saved), beforeProjection, 'client projection must not remove metadata from the stored transcript');
  const restored = await f.createSessionAgent();
  restored.agent.seedHistoryFromChat(saved);
  const observed = f.observe();
  await restored.agent.run({ message: 'Continue the saved session.', tools: restored.tools, callbacks: observed.callbacks });
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.requests[2].body.contents[1], { role: 'model', parts: f.parts },
    'the actual saved-chat writer and seedHistoryFromChat must preserve the original signed Gemini model parts');
  assert.deepEqual(f.requests[2].body.contents[3], { role: 'model', parts: finalParts },
    'the final signed model completion must survive restart as its own message');
  assert.deepEqual(f.requests[2].body.contents[2], f.requests[1].body.contents[2],
    'restart must preserve the original result IDs and completed tool outputs');
  assert.deepEqual(observed.state.errors, []);
  assert.deepEqual(observed.state.done, ['endTurn']);
  assert.deepEqual(observed.state.calls, []);
  assert.equal(fs.readFileSync(path.join(f.root, 'tool-executions.txt'), 'utf8'), 'alpha\nbeta\n');
  assert.deepEqual(f.protocolErrors, []);
});

test('GML06: runtime argument defaults must not mutate the original signed Gemini functionCall', { timeout: 10000 }, async t => {
  const parts = signedParts();
  // The real registry deliberately supplies a missing display-only title.
  delete parts[2].functionCall.args.tool_title;
  const f = await fixture(t, 'argument-defaults', { parts });
  const observed = f.observe();
  f.agent.runtime.beginRun(['file_write']);
  await f.agent.loop.run(USER, f.agent.tools, observed.callbacks);
  assert.equal(fs.readFileSync(path.join(f.root, 'tool-executions.txt'), 'utf8'), 'alpha\nbeta\n');
  assert.ok(observed.state.results.every(({ result }) => result.success));
  assertReplay(f);
  assertCompleted(f, observed);
});

test('GML07: legacy unsigned Gemini tool history remains usable as a summary without synthetic protocol calls', { timeout: 10000 }, async t => {
  const f = await fixture(t, 'legacy-unsigned', { plan: [frames([{ text: 'Legacy tool evidence accepted.' }])] });
  const legacy = [
    { role: 'user', content: USER },
    { role: 'assistant', content: ANSWER, toolCalls: [{
      id: 'legacy-call', name: 'file_write', args: { path: 'tool-executions.txt', content: 'legacy\n', append: true },
      result: { success: true, output: 'LEGACY_COMPLETED_TOOL_OUTPUT' },
    }] },
  ];
  const before = JSON.stringify(legacy);
  f.agent.loop.seedHistoryFromChat(legacy);
  f.agent.runtime.beginRun(['file_write']);
  const observed = f.observe();
  await f.agent.loop.run('Continue the legacy session.', f.agent.tools, observed.callbacks);
  assert.equal(f.requests.length, 1);
  const contents = f.requests[0].body.contents;
  assert.equal(contents[0].parts[0].text, USER);
  assert.ok(contents.some(message => message.role === 'model'
    && message.parts.some(part => part.text?.includes('LEGACY_COMPLETED_TOOL_OUTPUT'))));
  assert.ok(contents.some(message => message.role === 'model'
    && message.parts.some(part => part.text === ANSWER)));
  assert.ok(contents.every(message => message.parts.every(part => !part.functionCall && !part.functionResponse)),
    'an unsigned legacy transcript must not fabricate live Gemini call/result protocol');
  assert.deepEqual(observed.state.done, ['endTurn']);
  assert.deepEqual(observed.state.errors, []);
  assert.deepEqual(observed.state.retries, []);
  assert.deepEqual(observed.state.calls, []);
  assert.deepEqual(observed.state.executions, []);
  assert.equal(observed.state.text, 'Legacy tool evidence accepted.');
  assert.equal(fs.existsSync(path.join(f.root, 'tool-executions.txt')), false);
  assert.equal(JSON.stringify(legacy), before);
  assert.deepEqual(f.protocolErrors, []);
});
