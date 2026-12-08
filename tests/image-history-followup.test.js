const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { serialize, deserialize } = require('node:v8');
const ts = require('typescript');

// Compile only modules loaded by this suite into its own temporary directory.
// No dist reads/writes, full build, server, native runtime, or live provider.
const sourceRoot = path.resolve(__dirname, '../src');
const compiledRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-image-history-'));
after(() => fs.rmSync(compiledRoot, { recursive: true, force: true }));
const compiledModules = new Map();
function loadSource(relative) {
  const source = path.resolve(sourceRoot, relative);
  if (compiledModules.has(source)) return compiledModules.get(source).exports;
  const output = path.join(compiledRoot, path.relative(sourceRoot, source).replace(/\.ts$/, '.js'));
  const compiled = ts.transpileModule(fs.readFileSync(source, 'utf8'), {
    fileName: source,
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
      strict: true,
    },
  });
  assert.deepEqual(compiled.diagnostics, [], `transpile diagnostics: ${source}`);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, compiled.outputText);
  const loaded = new Module(output, module);
  compiledModules.set(source, loaded);
  loaded.filename = output;
  loaded.paths = Module._nodeModulePaths(path.dirname(source));
  loaded.require = (id) => {
    if (id.startsWith('.')) {
      const dependency = path.resolve(path.dirname(source), `${id}.ts`);
      if (fs.existsSync(dependency)) return loadSource(dependency);
    }
    return Module.prototype.require.call(loaded, id);
  };
  loaded._compile(compiled.outputText, output);
  return loaded.exports;
}

const { AgentLoop } = loadSource('main/agent/AgentLoop.ts');
const {
  historicalImagePlaceholder,
  projectImageHistory,
} = loadSource('main/agent/ImageHistory.ts');

// structuredClone changes Buffers into Uint8Arrays; preserve bytes and types.
const snapshot = (value) => deserialize(serialize(value));
const image = (label) => ({ type: 'imageData', data: Buffer.from(label), mimeType: 'image/png' });
const text = (role, value) => ({ role, parts: [{ type: 'text', text: value }] });
const attachment = (label) => ({
  name: `${label}.png`, mime: 'image/png', kind: 'image', data: Buffer.from(label),
  savedPath: `/originals/${label}.png`, width: 1920, height: 1080,
});
const noop = () => {};

function toolScreenshot(id, label) {
  return {
    role: 'user',
    parts: [
      {
        type: 'toolResult', id, name: 'desktop_control',
        content: `screenshot ${label}`, isError: false,
        imageData: Buffer.from(`${label}-metadata`), imageMimeType: 'image/png',
        pageURL: 'https://fixture.invalid/screen',
      },
      image(label),
    ],
  };
}

function priorTurn(label) {
  return [
    { role: 'user', parts: [{ type: 'text', text: `request ${label}` }, image(`${label}-user`)] },
    {
      role: 'assistant',
      parts: [{ type: 'toolUse', id: `${label}-tool`, name: 'desktop_control', input: {} }],
      reasoningContent: `${label} reasoning`,
      thinkingBlocks: [{ type: 'thinking', thinking: label, signature: `${label}-signature` }],
    },
    toolScreenshot(`${label}-tool`, `${label}-tool`),
    text('assistant', `${label} answer`),
  ];
}

function payloads(messages) {
  return messages.flatMap((message) => message.parts.flatMap((part) => {
    if (part.type === 'imageData') return [`pixels:${part.data.toString()}`];
    if (part.type === 'toolResult' && part.imageData) return [`metadata:${part.imageData.toString()}`];
    return [];
  }));
}

function makeProvider(steps = []) {
  const requests = [];
  const provider = {
    name: 'fixture', model: 'fixture', defaultMaxTokens: 512,
    async *streamMessage(messages, systemPrompt, tools, maxTokens, signal) {
      const request = { messages: snapshot(messages), sourceMessages: messages, systemPrompt, tools, maxTokens, signal };
      const step = steps[requests.length];
      requests.push(request);
      if (step) yield* step(request);
      else {
        yield { type: 'textDelta', text: 'final summary' };
        yield { type: 'done', stopReason: 'endTurn' };
      }
    },
  };
  return { provider, requests };
}

function callTool(id) {
  return async function* () {
    yield { type: 'toolCallComplete', id, name: 'desktop_control', args: { frame: id } };
    yield { type: 'done', stopReason: 'toolUse' };
  };
}

function makeLoop(provider, extra = {}, execute = async () => ({ success: true, output: '' })) {
  const signal = new AbortController().signal;
  return new AgentLoop({
    sessionId: 'image-history-followup',
    workspaceDir: process.cwd(), memoryDir: process.cwd(), memoryEnabled: false,
    provider,
    toolRuntime: {
      initialize: async () => {}, beginTurn: noop, getBudget: () => ({ maxTurns: 4 }),
      recordInputTokens: noop, isParallelSafe: () => false, execute,
    },
    contextWindow: 200_000, maxTokens: 512, getAbortSignal: () => signal,
    ...extra,
  });
}

function callbacks(extra = {}) {
  return {
    onTextDelta: noop, onThinkingDelta: noop, onToolCallStart: noop,
    onToolInputDelta: noop, onToolCallComplete: noop, onToolResult: noop,
    onUsage: noop, onContext: noop,
    onError: (error) => { throw new Error(error); },
    onDone: noop, onCancelled: () => { throw new Error('unexpected cancellation'); },
    ...extra,
  };
}

test('default projection retains the last actual user turn and all its tool screenshots without changing originals', () => {
  const history = [...priorTurn('old'), ...priorTurn('current'), toolScreenshot('second-tool', 'second-tool')];
  const original = snapshot(history);
  const projected = projectImageHistory(history);

  assert.notStrictEqual(projected, history);
  assert.equal(projected[0].parts[1].text, historicalImagePlaceholder);
  assert.equal(projected[2].parts[0].content, history[2].parts[0].content);
  assert.equal(projected[2].parts[0].id, 'old-tool');
  assert.equal(projected[2].parts[0].pageURL, history[2].parts[0].pageURL);
  assert.equal('imageData' in projected[2].parts[0], false);
  assert.equal('imageMimeType' in projected[2].parts[0], false);
  assert.equal(projected[2].parts[1].text, historicalImagePlaceholder);
  assert.strictEqual(projected[0].parts[0], history[0].parts[0], 'unchanged text is shared');
  assert.strictEqual(projected[1], history[1], 'signed thinking/tool calls are untouched');
  assert.strictEqual(projected[4], history[4], 'current user message is untouched');
  assert.strictEqual(projected[6], history[6], 'current tool pixels are untouched');
  assert.deepEqual(payloads(projected), payloads(history.slice(4)));
  assert.deepEqual(history, original, 'stored pixels and tool metadata remain lossless');
});

test('a positive window counts actual user turns rather than tool-result user messages', () => {
  const history = [...priorTurn('old'), ...priorTurn('previous'), ...priorTurn('current')];
  const projected = projectImageHistory(history, 2);
  assert.deepEqual(payloads(projected), payloads(history.slice(4)));
  assert.strictEqual(projected[6], history[6]);
  assert.strictEqual(projected[10], history[10]);
});

test('image-only user input starts a new turn and a mixed tool-result message does not', () => {
  const oldTool = toolScreenshot('old-tool', 'old-tool');
  oldTool.parts.unshift({ type: 'text', text: 'tool evidence, not a new request' });
  const history = [text('user', 'old'), oldTool, { role: 'user', parts: [image('current')] }];
  const projected = projectImageHistory(history);
  assert.deepEqual(payloads(projected), ['pixels:current']);
  assert.strictEqual(projected[1].parts[0], oldTool.parts[0]);
});

test('imageHistoryUserTurns=0 retains every image and tool metadata', () => {
  const history = [...priorTurn('old'), ...priorTurn('current')];
  const projected = projectImageHistory(history, 0);
  assert.strictEqual(projected, history);
  assert.deepEqual(payloads(projected), payloads(history));
});

test('projection shares all unaffected objects when no historical image needs removal', () => {
  const history = [text('user', 'old'), text('assistant', 'answer'), ...priorTurn('current')];
  assert.strictEqual(projectImageHistory(history), history);
  assert.strictEqual(projectImageHistory(history, 5), history);
  assert.deepEqual(projectImageHistory([]), []);
});

test('the context-summary provider boundary also projects images without mutating caller history', async () => {
  const { provider, requests } = makeProvider();
  const loop = makeLoop(provider);
  const history = [...priorTurn('old'), ...priorTurn('current')];
  const original = snapshot(history);

  for await (const _event of loop.contextProvider.streamMessage(
    history, 'context summary', [], 512, new AbortController().signal,
  )) { /* consume the provider stream */ }

  assert.equal(requests.length, 1);
  assert.deepEqual(payloads(requests[0].messages), payloads(history.slice(4)));
  assert.deepEqual(history, original, 'the summary provider receives a projection, not edited stored history');
});

for (const keep of [undefined, 0, 2]) {
  test(`initial request, tool continuations, final summary and next user turn project images (window ${keep ?? 'default'})`, async () => {
    const { provider, requests } = makeProvider([callTool('frame-1'), callTool('frame-2')]);
    const results = new Map();
    const seenResults = [];
    const previews = [];
    const done = [];
    const loop = makeLoop(provider, {
      ...(keep === undefined ? {} : { imageHistoryUserTurns: keep }),
      onPromptRequest: (request) => previews.push(snapshot(request.messages)),
    }, async (_name, args) => {
      const result = {
        success: true, output: `captured ${args.frame}`,
        imageData: Buffer.from(`${args.frame}-preview`), imageMimeType: 'image/png',
        images: [
          { data: Buffer.from(`${args.frame}-full`), mimeType: 'image/png' },
          { data: Buffer.from(`${args.frame}-detail`), mimeType: 'image/png' },
        ],
      };
      results.set(args.frame, result);
      return result;
    });
    loop.agentHistory = [...priorTurn('old'), ...priorTurn('previous')];
    const stored = loop.agentHistory.slice();
    const original = snapshot(stored);
    const current = attachment('current-user');
    const originalAttachment = snapshot(current);
    const initialPixels = [
      ...payloads(keep === 0 ? stored : keep === 2 ? stored.slice(4) : []),
      'pixels:current-user',
    ];
    await loop.run('current request', [], callbacks({
      onToolResult: (id, result) => seenResults.push({ id, result }),
      onDone: (reason) => done.push(reason),
    }), [current]);

    assert.equal(requests.length, 3, 'initial request, continuation, and final summary all dispatched');
    assert.deepEqual(payloads(requests[0].messages), initialPixels);
    const frame1 = ['metadata:frame-1-preview', 'pixels:frame-1-full', 'pixels:frame-1-detail'];
    const frame2 = ['metadata:frame-2-preview', 'pixels:frame-2-full', 'pixels:frame-2-detail'];
    assert.deepEqual(payloads(requests[1].messages), [...initialPixels, ...frame1]);
    assert.deepEqual(payloads(requests[2].messages), [...initialPixels, ...frame1, ...frame2]);
    assert.deepEqual(previews, requests.map((request) => request.messages));
    for (const request of requests) {
      assert.notStrictEqual(request.sourceMessages, loop.agentHistory);
      assert.deepEqual(request.sourceMessages, request.messages, 'later appends cannot change dispatched arrays');
    }
    assert.deepEqual(loop.agentHistory.slice(0, stored.length), original);
    assert.deepEqual(current, originalAttachment, 'attachment pixels, original path and dimensions survive');
    assert.strictEqual(seenResults[0].result, results.get('frame-1'), 'UI receives the original tool result');
    assert.strictEqual(seenResults[1].result, results.get('frame-2'));
    assert.ok(loop.agentHistory.includes(stored[0]));
    assert.deepEqual(done, ['endTurn']);

    const firstRunHistory = loop.agentHistory.slice();
    const firstRunOriginal = snapshot(firstRunHistory);
    await loop.run('next request', [], callbacks(), [attachment('next-user')]);
    const previousPixels = keep === 0 ? payloads(firstRunHistory)
      : keep === 2 ? ['pixels:current-user', ...frame1, ...frame2] : [];
    assert.deepEqual(payloads(requests[3].messages), [...previousPixels, 'pixels:next-user']);
    assert.deepEqual(loop.agentHistory.slice(0, firstRunHistory.length), firstRunOriginal);
  });
}

test('transient stream retries project both the first request and final tool follow-up', async (t) => {
  const fail = async function* () { throw new Error('network timeout'); };
  const { provider, requests } = makeProvider([fail, callTool('retry-frame'), fail]);
  const retries = [];
  const loop = makeLoop(provider, {}, async () => ({
    success: true, output: 'retry screenshot', imageData: Buffer.from('retry-frame'), imageMimeType: 'image/png',
  }));
  loop.agentHistory = priorTurn('old');
  const original = snapshot(loop.agentHistory);
  const sleep = t.mock.method(loop.retryManager, 'sleep', async () => {});
  await loop.run('current request', [], callbacks({ onRetry: (...args) => retries.push(args) }), [attachment('current')]);

  assert.equal(requests.length, 4);
  assert.equal(sleep.mock.callCount(), 2, 'only backoff time is stubbed; real retry control runs');
  assert.deepEqual(retries.map(([attempt, delay]) => [attempt, delay]), [[1, 2000], [1, 2000]]);
  assert.deepEqual(payloads(requests[0].messages), ['pixels:current']);
  assert.deepEqual(payloads(requests[1].messages), ['pixels:current']);
  assert.deepEqual(payloads(requests[2].messages), ['pixels:current', 'metadata:retry-frame', 'pixels:retry-frame']);
  assert.deepEqual(requests[3].messages, requests[2].messages);
  assert.deepEqual(loop.agentHistory.slice(0, 4), original);
});

test('a steer during a tool follow-up advances the real user window without losing history', async () => {
  let loop;
  const { provider, requests } = makeProvider([callTool('before-steer'), async function* () {
    assert.equal(loop.steer({ id: 'steer', text: 'new direction', attachments: [attachment('steered-user')] }), true);
    yield { type: 'textDelta', text: 'partial answer' };
  }]);
  const applied = [];
  loop = makeLoop(provider, {}, async () => ({
    success: true, output: 'screenshot before steer', imageData: Buffer.from('before-steer'), imageMimeType: 'image/png',
  }));
  loop.agentHistory = priorTurn('old');
  await loop.run('current request', [], callbacks({ onSteerApplied: (event) => applied.push(event.id) }), [attachment('current')]);

  assert.equal(requests.length, 3);
  assert.deepEqual(payloads(requests[1].messages), ['pixels:current', 'metadata:before-steer', 'pixels:before-steer']);
  assert.deepEqual(payloads(requests[2].messages), ['pixels:steered-user']);
  assert.deepEqual(applied, ['steer']);
  assert.deepEqual(payloads(loop.agentHistory), [
    ...payloads(priorTurn('old')), 'pixels:current', 'metadata:before-steer', 'pixels:before-steer', 'pixels:steered-user',
  ]);
});

test('pause and resume keep the current real user turn and its completed screenshot', async () => {
  const { provider, requests } = makeProvider([callTool('paused-frame')]);
  const paused = [];
  const done = [];
  const loop = makeLoop(provider, {}, async () => ({
    success: true, output: 'screenshot before pause', imageData: Buffer.from('paused-frame'), imageMimeType: 'image/png',
  }));
  loop.agentHistory = priorTurn('old');
  await loop.run('current request', [], callbacks({
    onToolResult: () => assert.equal(loop.pause(), true),
    onPaused: () => paused.push(true),
    onDone: (reason) => done.push(reason),
  }), [attachment('current')]);
  assert.deepEqual(paused, [true]);
  assert.equal(loop.isPaused(), true);
  assert.equal(requests.length, 1);
  const storedAtPause = snapshot(loop.agentHistory);

  await loop.resume([], callbacks({ onDone: (reason) => done.push(reason) }));
  assert.equal(requests.length, 2);
  assert.equal(loop.isPaused(), false);
  assert.deepEqual(done, ['endTurn']);
  assert.deepEqual(payloads(requests[1].messages), ['pixels:current', 'metadata:paused-frame', 'pixels:paused-frame']);
  assert.deepEqual(loop.agentHistory.slice(0, storedAtPause.length), storedAtPause);
});

for (const recovery of [false, true]) {
  test(`${recovery ? 'overflow recovery' : 'proactive compaction'} sends text-only summaries and projects the following final answer`, async () => {
    let normalRequests = 0;
    const { provider, requests } = makeProvider(Array.from({ length: 3 }, () => async function* (request) {
      if (request.systemPrompt === 'You are a precise context-compaction engine.') {
        yield { type: 'textDelta', text: 'Checkpoint: historical work was completed.' };
      } else {
        normalRequests++;
        if (recovery && normalRequests === 1) throw new Error('maximum context window exceeded');
        yield { type: 'textDelta', text: 'final answer after compaction' };
      }
      yield { type: 'done', stopReason: 'endTurn' };
    }));
    const compacted = [];
    const retries = [];
    const loop = makeLoop(provider, { contextWindow: recovery ? 200_000 : 32_000 });
    loop.agentHistory = priorTurn('old');
    loop.agentHistory[0].parts[0].text += ' historical evidence'.repeat(recovery ? 500 : 10_000);
    const originalHistory = loop.agentHistory.slice();
    const original = snapshot(originalHistory);
    await loop.run('current request', [], callbacks({
      onCompacted: (event) => compacted.push(event),
      onRetry: (...args) => retries.push(args),
    }), [attachment('current')]);

    const summaries = requests.filter((request) => request.systemPrompt === 'You are a precise context-compaction engine.');
    const completions = requests.filter((request) => request.systemPrompt !== 'You are a precise context-compaction engine.');
    assert.equal(summaries.length, 1, 'the real context manager dispatched one summary request');
    assert.deepEqual(payloads(summaries[0].messages), []);
    assert.deepEqual(summaries[0].tools, []);
    assert.equal(completions.length, recovery ? 2 : 1);
    for (const request of completions) assert.deepEqual(payloads(request.messages), ['pixels:current']);
    assert.equal(compacted.length, 1);
    assert.equal(retries.length, recovery ? 1 : 0);
    assert.deepEqual(originalHistory, original, 'compaction and projection do not edit their input objects');
  });
}
