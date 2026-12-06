'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentRuntime } = require('../dist/main/runtime/AgentRuntime');

const SUMMARY_SYSTEM = 'You are a precise context-compaction engine.';
const noop = () => {};
const recall = marker => `<memory-log>\n${marker}\n</memory-log>`;
const allText = messages => messages.flatMap(message => message.parts.map(part =>
  part.type === 'text' ? part.text : part.type === 'toolResult' ? part.content : '')).join('\n');
const latestRequest = messages => messages.findLast(message => message.role === 'user'
  && !message.parts.some(part => part.type === 'toolResult'));

function assertRecall(request, memory) {
  const user = request.messages.at(-1);
  assert.equal(user.role, 'user');
  assert.deepEqual(user.parts, [{ type: 'text', text: memory }], 'recall is a separate request-only tail');
  assert.equal(request.messages.flatMap(message => message.parts)
    .filter(part => part.type === 'text' && part.text === memory).length, 1, 'recall appears exactly once');
  assert.ok(!request.system.includes(memory), 'recall does not change the system prompt');
}

function fixture(t, respond = async function* () {
  yield { type: 'textDelta', text: 'GENERIC_REPLY' };
  yield { type: 'done', stopReason: 'endTurn' };
}, config = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-ephemeral-memory-'));
  const requests = [];
  const events = { errors: [], cancelled: 0, done: [], paused: 0, compacted: [], results: [] };
  const provider = { name: 'fixture', model: 'fixture', defaultMaxTokens: 2048,
    async *streamMessage(messages, system, _tools, _maxTokens, _signal, turnContext) {
      const request = { messages, system, summary: system === SUMMARY_SYSTEM, turnContext };
      requests.push(request);
      yield* respond(request);
    },
  };
  const runtime = new AgentRuntime({ sessionId: 'ephemeral-memory', provider,
    workspaceDir: root, memoryDir: path.join(root, 'memory'), memoryEnabled: false,
    permissionMode: 'full', contextWindow: 200000, maxTokens: 2048, ...config });
  t.after(async () => {
    runtime.cancel();
    await runtime.settleBackground();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const callbacks = {
    onTextDelta: noop, onThinkingDelta: noop, onToolCallStart: noop,
    onToolInputDelta: noop, onToolCallComplete: noop, onUsage: noop, onContext: noop,
    onToolResult: (id, result) => events.results.push({ id, result }),
    onError: error => events.errors.push(error), onCancelled: () => events.cancelled++,
    onDone: reason => events.done.push(reason), onPaused: () => events.paused++,
    onCompacted: event => events.compacted.push(event),
  };
  return { runtime, requests, events,
    async run(message, { tools = [], attachments, continueTurn = false } = {}) {
      await runtime.run({ message, tools, attachments, callbacks }, { continueTurn });
      assert.deepEqual(events.errors, []);
      assert.equal(events.cancelled, 0);
    },
  };
}

test('two turns replace recalled memory and forgetting clears it without changing durable anchors or attachments', async t => {
  const f = fixture(t);
  const oldMemory = recall('EPHEMERAL_OLD_FACT');
  const correctedMemory = recall('EPHEMERAL_CORRECTED_FACT');
  f.runtime.setSessionContext('DURABLE_SESSION_ANCHOR');
  f.runtime.setRecalledMemory(oldMemory);
  await f.run('FIRST_USER_REQUEST', { attachments: [
    { name: 'fixture.txt', mime: 'text/plain', kind: 'text', text: 'ATTACHMENT_CONTENT' },
  ] });
  assertRecall(f.requests[0], oldMemory);
  const sentFirst = JSON.stringify(f.requests[0]);
  assert.match(allText(f.requests[0].messages), /DURABLE_SESSION_ANCHOR/);
  assert.match(allText(f.requests[0].messages), /ATTACHMENT_CONTENT/);
  assert.doesNotMatch(f.runtime.contextSnapshot(), /EPHEMERAL_OLD_FACT/);

  f.runtime.setRecalledMemory(correctedMemory);
  await f.run('SECOND_USER_REQUEST');
  assertRecall(f.requests[1], correctedMemory);
  assert.notEqual(f.requests[1].turnContext, f.requests[0].turnContext, 'a new user turn gets fresh routing state');
  assert.doesNotMatch(allText(f.requests[1].messages), /EPHEMERAL_OLD_FACT/);
  assert.deepEqual(f.requests[1].messages[0], f.requests[0].messages[0],
    'history retains the exact prior user message without rewriting its cached prefix');

  f.runtime.setRecalledMemory('');
  await f.run('THIRD_USER_REQUEST_AFTER_FORGET');
  assert.equal(f.requests.length, 3);
  assert.doesNotMatch(allText(f.requests[2].messages), /EPHEMERAL_OLD_FACT|EPHEMERAL_CORRECTED_FACT/);
  assert.doesNotMatch(f.runtime.contextSnapshot(), /EPHEMERAL_OLD_FACT|EPHEMERAL_CORRECTED_FACT/);
  assert.match(f.runtime.contextSnapshot(), /DURABLE_SESSION_ANCHOR/);
  assert.match(f.runtime.contextSnapshot(), /ATTACHMENT_CONTENT/);
  assert.equal(JSON.stringify(f.requests[0]), sentFirst, 'later turns never mutate an earlier provider request');
  assert.deepEqual(f.requests[1].messages.slice(0, f.requests[0].messages.length - 1), f.requests[0].messages.slice(0, -1),
    'every stable message before the request-only tail remains eligible for prefix reuse');
  for (const request of f.requests) assert.doesNotMatch(request.system, /EPHEMERAL_OLD_FACT|EPHEMERAL_CORRECTED_FACT/);
});

test('natural memory changes and forgetting preserve the persona and earlier history', async t => {
  const f = fixture(t, undefined, { naturalChat: true });
  f.runtime.setNaturalMemory('NATURAL_MEMORY_OLD');
  await f.run('FIRST_NATURAL_REQUEST');
  const first = f.requests[0];
  assertRecall(first, 'NATURAL_MEMORY_OLD');
  f.runtime.setNaturalMemory('NATURAL_MEMORY_CORRECTED');
  await f.run('SECOND_NATURAL_REQUEST');
  const second = f.requests[1];
  assertRecall(second, 'NATURAL_MEMORY_CORRECTED');
  assert.equal(second.system, first.system, 'memory updates do not change the natural persona prefix');
  assert.deepEqual(second.messages.slice(0, first.messages.length - 1), first.messages.slice(0, -1));
  assert.doesNotMatch(allText(second.messages), /NATURAL_MEMORY_OLD/);
  f.runtime.setNaturalMemory('');
  await f.run('THIRD_NATURAL_REQUEST');
  assert.equal(f.requests[2].system, first.system);
  assert.doesNotMatch(allText(f.requests[2].messages), /NATURAL_MEMORY_/);
  assert.doesNotMatch(f.runtime.contextSnapshot(), /NATURAL_MEMORY_/);
});

test('tool steps and continue refresh recall once on the real user request while preserving all tool-result messages', async t => {
  const initialMemory = recall('EPHEMERAL_TOOL_INITIAL');
  const updatedMemory = recall('EPHEMERAL_TOOL_UPDATED');
  const continuedMemory = recall('EPHEMERAL_TOOL_CONTINUED');
  let step = 0;
  const f = fixture(t, async function* () {
    step++;
    if (step <= 2) {
      yield { type: 'toolCallComplete', id: `step-${step}`, name: 'memory_context_probe', args: { step } };
      yield { type: 'done', stopReason: 'toolUse' };
    } else {
      yield { type: 'textDelta', text: 'CONTINUED_REPLY' };
      yield { type: 'done', stopReason: 'endTurn' };
    }
  });
  f.runtime.registerDynamicTool({ name: 'memory_context_probe', description: 'Local memory context fixture',
    parameters: { step: { type: 'integer', description: 'Fixture step' } }, required: ['step'] }, async args => {
    if (args.step === 1) f.runtime.setRecalledMemory(updatedMemory);
    if (args.step === 2) assert.equal(f.runtime.pause(), true);
    return { success: true, output: `RESULT_${args.step}` };
  }, { risk: 'low', requiresApproval: false, parallelSafe: false });
  const tools = f.runtime.toolDefinitions().filter(tool => tool.name === 'memory_context_probe');
  f.runtime.setSessionContext('TOOL_DURABLE_ANCHOR');
  f.runtime.setRecalledMemory(initialMemory);
  await f.run('MULTISTEP_USER_REQUEST', { tools });
  assert.equal(f.runtime.getState().status, 'paused');
  assert.equal(f.events.paused, 1);
  assert.equal(f.requests.length, 2);
  assertRecall(f.requests[0], initialMemory);
  assertRecall(f.requests[1], updatedMemory);
  assert.doesNotMatch(allText(f.requests[1].messages), /EPHEMERAL_TOOL_INITIAL/);

  f.runtime.setRecalledMemory(continuedMemory);
  await f.run('', { tools, continueTurn: true });
  assert.equal(f.requests.length, 3);
  assertRecall(f.requests[2], continuedMemory);
  assert.equal(f.requests[0].turnContext, f.requests[1].turnContext);
  assert.equal(f.requests[1].turnContext, f.requests[2].turnContext, 'pause and continue preserve the original turn routing state');
  assert.doesNotMatch(allText(f.requests[2].messages), /EPHEMERAL_TOOL_INITIAL|EPHEMERAL_TOOL_UPDATED/);
  assert.deepEqual(f.events.done, ['endTurn']);
  assert.equal(f.events.results.length, 2);
  assert.ok(f.events.results.every(({ result }) => result.success));
  assert.equal(f.runtime.getState().status, 'completed');

  const resultMessages = request => request.messages.filter(message => message.parts.some(part => part.type === 'toolResult'));
  assert.equal(resultMessages(f.requests[1]).length, 1);
  assert.equal(resultMessages(f.requests[2]).length, 2);
  for (const request of f.requests) {
    assert.equal(request.messages.filter(message => message.role === 'user'
      && !message.parts.some(part => part.type === 'toolResult')).length, 2, 'continue retains one original user request plus the ephemeral tail');
    for (const message of resultMessages(request)) {
      assert.equal(message.role, 'user');
      assert.equal(message.parts.length, 1);
      assert.equal(message.parts[0].type, 'toolResult', 'provider tool-result block stays first and has no injected text');
      const part = message.parts[0];
      assert.equal(part.name, 'memory_context_probe');
      assert.equal(part.content, part.id === 'step-1' ? 'RESULT_1' : 'RESULT_2');
      assert.equal(part.isError, false);
    }
  }
  assert.deepEqual(resultMessages(f.requests[2])[0], resultMessages(f.requests[1])[0], 'earlier tool results are unchanged');
  assert.doesNotMatch(f.runtime.contextSnapshot(), /EPHEMERAL_TOOL_/);
  assert.match(f.runtime.contextSnapshot(), /TOOL_DURABLE_ANCHOR/);
});

test('actual compactor requests and saved checkpoints exclude recalled snapshots across correction and forgetting', async t => {
  const oldMemory = recall('EPHEMERAL_COMPACT_OLD');
  const correctedMemory = recall('EPHEMERAL_COMPACT_CORRECTED');
  let summaries = 0;
  const f = fixture(t, async function* (request) {
    if (request.summary) {
      summaries++;
      const leaked = allText(request.messages).match(/EPHEMERAL_COMPACT_\w+/g) || [];
      yield { type: 'textDelta', text: `COMPACTED_HISTORY_${summaries} ${leaked.join(' ')}`.trim() };
    } else {
      yield { type: 'textDelta', text: 'ARCHIVED_DETAIL '.repeat(240) };
    }
    yield { type: 'done', stopReason: 'endTurn' };
  });

  f.runtime.setRecalledMemory(oldMemory);
  await f.run('ORIGINAL_REQUEST_BEFORE_CORRECTION');
  f.runtime.setRecalledMemory(correctedMemory);
  f.runtime.restoreContextUsage(180000);
  await f.run('SECOND_REQUEST_BEFORE_FORGET');
  assert.equal(summaries, 1, 'a real compactor provider call ran');

  f.runtime.setRecalledMemory('');
  f.runtime.restoreContextUsage(180000);
  await f.run('THIRD_REQUEST_AFTER_FORGET');
  assert.equal(summaries, 2, 'forgetting also crosses a real checkpoint replacement');
  assert.equal(f.events.compacted.length, 2);
  const summaryRequests = f.requests.filter(request => request.summary);
  assert.match(allText(summaryRequests[0].messages), /ORIGINAL_REQUEST_BEFORE_CORRECTION/);
  assert.match(allText(summaryRequests[1].messages), /SECOND_REQUEST_BEFORE_FORGET/);
  for (const request of summaryRequests) assert.doesNotMatch(allText(request.messages), /EPHEMERAL_COMPACT_/);

  const normalRequests = f.requests.filter(request => !request.summary);
  assert.equal(normalRequests.length, 3);
  assertRecall(normalRequests[0], oldMemory);
  assertRecall(normalRequests[1], correctedMemory);
  assert.doesNotMatch(allText(normalRequests[1].messages), /EPHEMERAL_COMPACT_OLD/);
  assert.doesNotMatch(allText(normalRequests[2].messages), /EPHEMERAL_COMPACT_/);
  assert.match(allText(normalRequests[2].messages), /COMPACTED_HISTORY_2/);
  assert.equal(f.runtime.getCompactorSummary(), 'COMPACTED_HISTORY_2');
  assert.doesNotMatch(f.runtime.contextSnapshot(), /EPHEMERAL_COMPACT_/);
});
