'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const { ReadableStream } = require('node:stream/web');
const { createTaskScheduler } = require('../dist/main/tasks/TaskRuntime');
const { handleTtsRoute, DEFAULT_TTS_VOICE, stripForSpeech } = require('../dist/main/api/TtsRoutes');

function temporary(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-activation-task-tts-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function responseInChunks(source) {
  const bytes = Buffer.from(source);
  let offset = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) { controller.close(); return; }
      const end = Math.min(bytes.length, offset + (offset % 7) + 1);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } });
}

function schedulerFixture(t) {
  const directory = temporary(t);
  const store = { sessions: [{ id: 'fixture-session', title: 'Fixture' }], activeSessionId: 'fixture-session' };
  const scheduler = createTaskScheduler({
    file: path.join(directory, 'tasks.json'),
    endpoint: () => ({ baseUrl: 'http://127.0.0.1:1', token: 'fixture-token' }),
    loadSettings: () => ({ profiles: [{ id: 'fixture-profile', model: 'fixture' }] }),
    loadSessionStore: () => store,
    saveSessionStore() {}, saveMessages: async () => {}, getProjectRoot: () => null,
    modelBindingForProfile: profile => ({ profileId: profile.id, model: profile.model }),
    broadcastSessionEvent() {},
  });
  const task = scheduler.create({
    prompt: 'Fixture prompt', profileId: 'fixture-profile', sessionMode: 'existing', sessionId: 'fixture-session',
    schedule: { frequency: 'daily', time: '09:00' },
  });
  return { scheduler, task, file: path.join(directory, 'tasks.json') };
}

test('scheduled chat requires successful done across byte chunks, multiline data and CRLF', async (t) => {
  const fixture = schedulerFixture(t);
  const request = t.mock.method(globalThis, 'fetch', async () => responseInChunks([
    ': keep-alive\r\n\r\n',
    'event: text\r\ndata: {"text":"fixture"}\r\n\r\n',
    'event: done\r\ndata: {"stopReason":\r\ndata: "endTurn"}\r\n\r\n',
  ].join('')));
  const completed = await fixture.scheduler.runNow(fixture.task.id);
  assert.equal(completed.lastStatus, 'ok');
  assert.equal(completed.lastError, undefined);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(request.mock.calls[0].arguments[1].headers['X-IEXA-Scheduled'], '1');
  assert.equal(JSON.parse(fs.readFileSync(fixture.file, 'utf8')).tasks[0].lastStatus, 'ok');
});

test('scheduled chat records unsuccessful or missing terminals instead of HTTP 200 success', async (t) => {
  const fixtures = [
    ['provider error', 'event: error\r\ndata: {"message":"配额不足"}\r\n\r\n', /配额不足/],
    ['cancelled', 'event: cancelled\ndata: {}\n\n', /取消/],
    ['paused', 'event: paused\ndata: {}\n\n', /暂停/],
    ['EOF without done', 'event: text\ndata: {"text":"partial"}\n\n', /未收到 done/],
    ['missing stopReason', 'event: done\ndata: {}\n\n', /stopReason/],
    ['invalid stopReason', 'event: done\ndata: {"stopReason":"unknown"}\n\n', /stopReason/],
    ['null terminal', 'event: done\ndata: null\n\n', /stopReason/],
    ['malformed terminal', 'event: done\ndata: {invalid}\n\n', /JSON/],
    ['output limit', 'event: done\ndata: {"stopReason":"maxTokens"}\n\n', /maxTokens/],
    ['refusal', 'event: done\ndata: {"stopReason":"refusal"}\n\n', /refusal/],
    ['unfinished tool use', 'event: done\ndata: {"stopReason":"toolUse"}\n\n', /toolUse/],
    ['error after done', 'event: done\ndata: {"stopReason":"endTurn"}\n\nevent: error\ndata: {"message":"persist failed"}\n\n', /persist failed/],
  ];
  for (const [name, source, expected] of fixtures) {
    await t.test(name, async (t) => {
      const fixture = schedulerFixture(t);
      t.mock.method(globalThis, 'fetch', async () => responseInChunks(source));
      const result = await fixture.scheduler.runNow(fixture.task.id);
      assert.equal(result.lastStatus, 'error');
      assert.match(result.lastError, expected);
      const saved = JSON.parse(fs.readFileSync(fixture.file, 'utf8')).tasks[0];
      assert.equal(saved.lastStatus, 'error');
      assert.equal(saved.lastError, result.lastError);
    });
  }
});

test('scheduled chat rejects an absent body and preserves HTTP errors', async (t) => {
  const fixture = schedulerFixture(t);
  const request = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200 }));
  let result = await fixture.scheduler.runNow(fixture.task.id);
  assert.equal(result.lastStatus, 'error');
  assert.match(result.lastError, /没有事件流/);
  request.mock.mockImplementation(async () => new Response('{"error":"fixture unavailable"}', { status: 503 }));
  result = await fixture.scheduler.runNow(fixture.task.id);
  assert.equal(result.lastStatus, 'error');
  assert.equal(result.lastError, 'fixture unavailable');
});

function ttsEnvironment(t, override) {
  const original = process.env.IEXA_TTS_PYTHON;
  if (override === undefined) delete process.env.IEXA_TTS_PYTHON;
  else process.env.IEXA_TTS_PYTHON = override;
  t.after(() => {
    if (original === undefined) delete process.env.IEXA_TTS_PYTHON;
    else process.env.IEXA_TTS_PYTHON = original;
  });
}

async function ttsCall(workspaceDir, pathname, body) {
  let status; let data;
  const request = {
    method: body === undefined ? 'GET' : 'POST',
    async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)); },
  };
  const response = {
    writeHead(code) { status = code; return this; },
    end(payload) { data = JSON.parse(payload); },
  };
  const handled = await handleTtsRoute(request, response, new URL(`http://127.0.0.1${pathname}`), { workspaceDir });
  return { handled, status, data };
}

function mockPython(t, outcome) {
  return t.mock.method(childProcess, 'spawn', (executable, args) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => { child.emit('close', null); return true; };
    queueMicrotask(() => {
      const result = outcome(executable, args);
      if (result.error) child.emit('error', result.error);
      else {
        if (result.stderr) child.stderr.emit('data', Buffer.from(result.stderr));
        child.emit('close', result.code ?? 0);
      }
    });
    return child;
  });
}

function localPython(workspace) {
  const file = path.join(workspace, 'integrations', 'tts', '.venv', 'bin', 'python3');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'fixture interpreter; spawn is mocked');
  return file;
}

test('voices keep existing fields and report ready only after the workspace interpreter imports edge_tts', async (t) => {
  const workspace = temporary(t);
  const python = localPython(workspace);
  ttsEnvironment(t);
  const request = mockPython(t, (executable, args) => {
    assert.equal(executable, python);
    assert.deepEqual(args, ['-B', '-c', 'import edge_tts']);
    return { code: 0 };
  });
  const result = await ttsCall(workspace, '/api/tts/voices');
  assert.equal(result.status, 200);
  assert.ok(result.data.voices.length >= 8);
  assert.equal(result.data.defaultVoice, DEFAULT_TTS_VOICE);
  assert.equal(result.data.rate, '-4%');
  assert.deepEqual(result.data.readiness, { ready: true, python, args: [] });
  assert.equal(request.mock.callCount(), 1);
});

test('an explicit TTS interpreter wins and its missing dependency is reported without fallback', async (t) => {
  const workspace = temporary(t);
  localPython(workspace);
  const python = path.join(workspace, 'explicit-python');
  ttsEnvironment(t, python);
  const request = mockPython(t, () => ({ code: 1, stderr: "ModuleNotFoundError: No module named 'edge_tts'" }));
  const result = await ttsCall(workspace, '/api/tts/voices');
  assert.equal(result.data.readiness.ready, false);
  assert.match(result.data.readiness.error, /No module named 'edge_tts'/);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(request.mock.calls[0].arguments[0], python);
});

test('default TTS discovery includes python3 and checks imports before choosing a candidate', async (t) => {
  const workspace = temporary(t);
  ttsEnvironment(t);
  const request = mockPython(t, (executable, args) => {
    assert.ok(args.includes('import edge_tts'));
    return executable === 'python3' ? { code: 0 } : { error: Object.assign(new Error('fixture not found'), { code: 'ENOENT' }) };
  });
  const result = await ttsCall(workspace, '/api/tts/voices');
  assert.equal(result.data.readiness.ready, true);
  assert.equal(result.data.readiness.python, 'python3');
  assert.ok(request.mock.calls.some(call => call.arguments[0] === 'python3'));
});

test('an interpreter which exists but cannot import edge_tts is not declared ready', async (t) => {
  const workspace = temporary(t);
  ttsEnvironment(t);
  const request = mockPython(t, () => ({ code: 1, stderr: 'fixture edge_tts import failure' }));
  const result = await ttsCall(workspace, '/api/tts/voices');
  assert.equal(result.data.readiness.ready, false);
  assert.match(result.data.readiness.error, /fixture edge_tts import failure/);
  assert.ok(request.mock.calls.every(call => call.arguments[1].includes('import edge_tts')));
});

test('missing TTS dependencies reject uncached synthesis before writing audio inputs', async (t) => {
  const workspace = temporary(t);
  ttsEnvironment(t, path.join(workspace, 'missing-python'));
  const request = mockPython(t, () => ({ error: Object.assign(new Error('fixture interpreter unavailable'), { code: 'ENOENT' }) }));
  const result = await ttsCall(workspace, '/api/tts/speak', { text: 'Fixture speech.' });
  assert.equal(result.status, 503);
  assert.match(result.data.detail, /fixture interpreter unavailable/);
  assert.equal(fs.existsSync(path.join(workspace, '.iexa-tts')), false);
  assert.ok(request.mock.calls.every(call => !call.arguments[1].includes('-m')));
});

test('synthesis reuses the checked workspace interpreter and reports CLI failures without fallback', async (t) => {
  const workspace = temporary(t);
  const python = localPython(workspace);
  ttsEnvironment(t);
  const request = mockPython(t, (executable, args) => {
    assert.equal(executable, python);
    return args.includes('-c') ? { code: 0 } : { code: 1, stderr: 'fixture synthesis failed' };
  });
  const result = await ttsCall(workspace, '/api/tts/speak', { text: 'Fixture speech.' });
  assert.equal(result.status, 503);
  assert.equal(result.data.detail, 'fixture synthesis failed');
  assert.equal(request.mock.callCount(), 2, 'one import check and one synthesis, without fallback synthesis');
  assert.deepEqual(fs.readdirSync(path.join(workspace, '.iexa-tts')), [], 'temporary text was removed');
});

test('cached speech does not require an installed synthesizer', async (t) => {
  const workspace = temporary(t);
  ttsEnvironment(t);
  const text = 'Cached fixture speech.';
  const hash = crypto.createHash('sha1').update(`${DEFAULT_TTS_VOICE}|-4%|${stripForSpeech(text)}`).digest('hex').slice(0, 20);
  const directory = path.join(workspace, '.iexa-tts');
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, `${hash}.mp3`), Buffer.alloc(1024));
  const request = mockPython(t, () => { throw new Error('cached speech must not spawn Python'); });
  const result = await ttsCall(workspace, '/api/tts/speak', { text });
  assert.equal(result.status, 200);
  assert.equal(result.data.cached, true);
  assert.equal(request.mock.callCount(), 0);
});
