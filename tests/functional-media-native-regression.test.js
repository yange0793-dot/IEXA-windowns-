'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const ts = require('typescript');
const { JSDOM } = require('jsdom');

const root = path.resolve(__dirname, '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
const ttsCode = ts.transpileModule(read('src/main/api/TtsRoutes.ts'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const entry = read('electron-entry.js');
const entryAst = ts.createSourceFile('electron-entry.js', entry, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const runStatement = entryAst.statements.find((statement) => ts.isExpressionStatement(statement)
  && ts.isCallExpression(statement.expression)
  && statement.expression.arguments[0]?.text === 'iexa:run-file');
assert.ok(runStatement, 'the real Run File IPC handler must be present');

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-media-native-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ttsFixture(t, synthesize, options = {}) {
  const workspaceDir = scratch(t);
  const cacheDir = path.join(workspaceDir, '.iexa-tts');
  const timers = new Map();
  const outputs = [];
  const commits = [];
  const module = { exports: {} };
  const context = {
    exports: module.exports, module, Buffer, URL,
    process: { platform: 'darwin', env: {} },
    setTimeout(callback, delay) {
      const timer = {};
      timers.set(timer, { callback, delay });
      return timer;
    },
    clearTimeout(timer) { timers.delete(timer); },
    require(id) {
      if (id === 'fs') return {
        ...fs,
        renameSync(from, to) {
          if (options.failCommit) throw new Error('fixture cache commit failed');
          fs.renameSync(from, to);
          commits.push({ from, to });
        },
      };
      if (id !== 'child_process') return require(id);
      return { spawn(_command, args) {
        const child = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => { queueMicrotask(() => child.emit('close', null)); return true; };
        queueMicrotask(() => {
          if (args.includes('import edge_tts')) return child.emit('close', 0);
          const output = args[args.indexOf('--write-media') + 1];
          outputs.push(output);
          synthesize({ child, output, attempt: outputs.length, cacheDir,
            expire() {
              const timer = [...timers.values()].find((value) => value.delay === 90000);
              assert.ok(timer, 'synthesis has a bounded timeout');
              timer.callback();
            },
          });
        });
        return child;
      } };
    },
  };
  vm.runInNewContext(ttsCode, context, { filename: 'TtsRoutes.private.js' });
  async function call(pathname, text) {
    let status;
    let headers;
    let body;
    const req = { method: text === undefined ? 'GET' : 'POST',
      async *[Symbol.asyncIterator]() { if (text !== undefined) yield JSON.stringify({ text }); },
    };
    const res = {
      writeHead(code, value) { status = code; headers = value; },
      end(value) { body = /json/.test(headers['Content-Type']) ? JSON.parse(value) : value; },
    };
    const handled = await module.exports.handleTtsRoute(req, res,
      new URL('http://fixture.invalid' + pathname), { workspaceDir });
    return { handled, status, body };
  }
  return { cacheDir, outputs, commits, timers, call, speak: () => call('/api/tts/speak', 'fixture speech') };
}

for (const failure of ['exit', 'error', 'timeout', 'short-success']) {
  test(`PRV11: ${failure} leaves no playable cache; retry synthesizes and then caches`, async (t) => {
    const f = ttsFixture(t, ({ child, output, attempt, expire }) => {
      fs.writeFileSync(output, Buffer.alloc(failure === 'short-success' && attempt === 1 ? 128 : 2048, attempt));
      assert.deepEqual(fs.readdirSync(path.dirname(output)).filter((name) => name.endsWith('.mp3')), [],
        'the audio URL must remain absent until the synthesizer succeeds');
      if (attempt > 1) return child.emit('close', 0);
      if (failure === 'error') return child.emit('error', new Error('fixture spawn failure'));
      if (failure === 'timeout') return expire();
      child.stderr.emit('data', 'fixture disconnected after partial output');
      child.emit('close', failure === 'short-success' ? 0 : 1);
    });
    const failed = await f.speak();
    assert.equal(failed.status, 503);
    assert.equal(f.commits.length, 0);
    assert.deepEqual(fs.readdirSync(f.cacheDir), [], 'failed attempt and input are cleaned up');
    const retried = await f.speak();
    assert.equal(retried.status, 200);
    assert.equal(retried.body.cached, false);
    assert.equal(f.outputs.length, 2, 'a failure cannot satisfy the next cache lookup');
    assert.equal(new Set(f.outputs).size, 2, 'attempts have independent temporary outputs');
    assert.equal(f.commits.length, 1);
    assert.deepEqual(fs.readdirSync(f.cacheDir), [path.basename(retried.body.url)]);
    const audio = await f.call(retried.body.url);
    assert.equal(audio.status, 200);
    assert.equal(audio.body.length, 2048);
    assert.equal(audio.body[0], 2, 'only the successful retry is served');
    const cached = await f.speak();
    assert.equal(cached.body.cached, true);
    assert.equal(f.outputs.length, 2);
    assert.equal(f.timers.size, 0);
  });
}

test('PRV11: a failed atomic commit is reported and removes temporary files', async (t) => {
  const f = ttsFixture(t, ({ child, output }) => {
    fs.writeFileSync(output, Buffer.alloc(2048));
    child.emit('close', 0);
  }, { failCommit: true });
  const result = await f.speak();
  assert.equal(result.status, 503);
  assert.match(result.body.detail, /cache commit failed/);
  assert.equal(f.commits.length, 0);
  assert.deepEqual(fs.readdirSync(f.cacheDir), []);
});

function nativeHandler(spawnChild, platform = process.platform, env = {}) {
  let handle;
  vm.runInNewContext(runStatement.getText(entryAst), {
    fs, path, spawn: spawnChild, process: { platform, env },
    RUNNABLE_EXTENSIONS: new Set(['.bat', '.cmd', '.ps1', '.py', '.sh', '.exe', '.js', '.vbs']),
    ipcMain: { handle(channel, callback) { assert.equal(channel, 'iexa:run-file'); handle = callback; } },
  });
  return (file) => handle(null, file);
}

function artifact(t, name = 'fixture.py') {
  const file = path.join(scratch(t), name);
  fs.writeFileSync(file, '# isolated launch fixture\n');
  return file;
}

function childFixture() {
  const child = new EventEmitter();
  child.pid = 321;
  child.unrefCount = 0;
  child.unref = () => { child.unrefCount++; };
  return child;
}

test('NAT01: Run File stays pending until spawn, and only then detaches', async (t) => {
  const child = childFixture();
  const file = artifact(t, 'with spaces.js');
  const calls = [];
  const run = nativeHandler((command, args, options) => {
    calls.push({ command, args: [...args], options });
    return child;
  });
  let settled = false;
  const pending = run(file).then((value) => { settled = true; return value; });
  await new Promise(setImmediate);
  assert.equal(settled, false, 'returning a child object is not launch confirmation');
  assert.equal(child.unrefCount, 0);
  child.emit('spawn');
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.pid, 321);
  assert.equal(child.unrefCount, 1);
  assert.equal(calls[0].command, 'node');
  assert.deepEqual(calls[0].args, [file]);
  assert.equal(calls[0].options.cwd, path.dirname(file));
});

test('NAT01: asynchronous interpreter errors return failure without unref or an uncaught event', async (t) => {
  const children = [];
  const run = nativeHandler(() => {
    const child = childFixture();
    children.push(child);
    queueMicrotask(() => child.emit('error', Object.assign(new Error('fixture permission denied'), { code: 'EACCES' })));
    return child;
  });
  const result = await run(artifact(t));
  assert.equal(result.ok, false);
  assert.match(result.error, /permission denied/);
  assert.equal(children.length, 1, 'only missing executables justify a fallback');
  assert.equal(children[0].unrefCount, 0);
});

test('NAT01: Python falls back only after a missing executable', async (t) => {
  const calls = [];
  const run = nativeHandler((command) => {
    calls.push(command);
    const child = childFixture();
    queueMicrotask(() => calls.length === 1
      ? child.emit('error', Object.assign(new Error('missing python3'), { code: 'ENOENT' }))
      : child.emit('spawn'));
    return child;
  }, 'darwin');
  const result = await run(artifact(t));
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['python3', 'python']);
});

test('NAT01: missing interpreters use real OS error events and return failure', async (t) => {
  const dir = scratch(t);
  const file = path.join(dir, 'fixture.py');
  fs.writeFileSync(file, 'print("isolated fixture")\n');
  const commands = [];
  const run = nativeHandler((command, args, options) => {
    commands.push(command);
    return spawn(command, args, { ...options, env: { ...process.env, PATH: dir } });
  });
  const result = await run(file);
  assert.equal(result.ok, false);
  assert.match(result.error, /ENOENT/);
  assert.ok(commands.length >= 2);
});

test('NAT01: real Python-named fixture launches with a space-containing path', {
  skip: process.platform === 'win32',
}, async (t) => {
  const dir = scratch(t);
  const interpreter = path.join(dir, 'python3');
  fs.writeFileSync(interpreter, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const file = path.join(dir, 'fixture with spaces.py');
  fs.writeFileSync(file, '# interpreter startup only\n');
  const children = [];
  const closed = [];
  const run = nativeHandler((command, args, options) => {
    const child = spawn(command, args, { ...options, env: { ...process.env, PATH: dir } });
    children.push(child);
    closed.push(new Promise((resolve) => child.once('close', resolve)));
    return child;
  });
  const result = await run(file);
  assert.equal(result.ok, true);
  assert.ok(Number.isInteger(result.pid) && result.pid > 0);
  await Promise.all(closed);
  assert.equal(children.length, 1);
});

test('NAT01: Windows Python launcher and PowerShell use supported arguments', async (t) => {
  const calls = [];
  const run = nativeHandler((command, args) => {
    calls.push([command, ...args]);
    const child = childFixture();
    queueMicrotask(() => child.emit('spawn'));
    return child;
  }, 'win32');
  const py = artifact(t);
  assert.equal((await run(py)).ok, true);
  assert.deepEqual(calls[0], ['py', '-3', py]);
  const ps1 = artifact(t, 'fixture.ps1');
  assert.equal((await run(ps1)).ok, true);
  assert.deepEqual(calls[1], ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1]);
});

test('NAT01: Windows-only artifacts are rejected on macOS before spawning', async (t) => {
  const run = nativeHandler(() => { throw new Error('must not spawn'); }, 'darwin');
  for (const ext of ['bat', 'cmd', 'exe', 'vbs']) {
    const result = await run(artifact(t, 'fixture.' + ext));
    assert.equal(result.ok, false);
    assert.match(result.error, /当前平台/);
  }
});

test('NAT01: invalid paths and unsupported files never reach spawn', async (t) => {
  let calls = 0;
  const run = nativeHandler(() => { calls++; });
  for (const file of [null, {}, path.join(scratch(t), 'absent.py'), artifact(t, 'fixture.txt'), scratch(t)]) {
    assert.equal((await run(file)).ok, false);
  }
  assert.equal(calls, 0);
});

function fileActions(t, launch, confirm = true) {
  const dom = new JSDOM('<body></body>', { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const alerts = [];
  const w = dom.window;
  w.IexaDialogs = { confirm: async () => confirm, alert: async (message) => alerts.push(message) };
  w.iexaDesktop = { runFile: launch };
  w.eval(read('src/renderer/services/FileActions.js'));
  return { w, alerts };
}

test('NAT01: a Run click surfaces the native launch failure in the existing dialog', async (t) => {
  const { w, alerts } = fileActions(t, async () => ({ ok: false, error: 'spawn python3 ENOENT' }));
  const card = w.IexaFileActions.create({ name: 'fixture.py', absolutePath: '/fixture/fixture.py' });
  w.document.body.appendChild(card);
  card.querySelector('.is-danger').click();
  await new Promise(setImmediate);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /Run failed.*spawn python3 ENOENT/);
});

test('NAT01: a rejected IPC invocation is returned and displayed as a failure', async (t) => {
  const { w, alerts } = fileActions(t, async () => { throw new Error('IPC channel closed'); });
  const result = await w.IexaFileActions.runFile('/fixture/fixture.js', 'fixture.js');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'IPC channel closed');
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /IPC channel closed/);
});

test('NAT01: success and user cancellation produce no failure dialog', async (t) => {
  const success = fileActions(t, async () => ({ ok: true, pid: 123 }));
  assert.equal((await success.w.IexaFileActions.runFile('/fixture.py', 'fixture.py')).ok, true);
  assert.deepEqual(success.alerts, []);
  let launches = 0;
  const cancelled = fileActions(t, async () => { launches++; }, false);
  assert.equal((await cancelled.w.IexaFileActions.runFile('/fixture.py', 'fixture.py')).cancelled, true);
  assert.equal(launches, 0);
  assert.deepEqual(cancelled.alerts, []);
});

for (const [width, height] of [[320, 320], [640, 320], [320, 640], [641, 333]]) {
  test(`PRV12: the full ${width}x${height} source enters ONNX and mask mapping excludes padding`, async (t) => {
    const dom = new JSDOM('<body></body>', { runScripts: 'outside-only' });
    t.after(() => dom.window.close());
    const w = dom.window;
    const canvases = [];
    w.HTMLCanvasElement.prototype.getContext = function () {
      if (this.context) return this.context;
      const drawCalls = [];
      const canvas = this;
      canvases.push({ canvas, drawCalls });
      this.context = {
        fillRect() {},
        drawImage(...args) { drawCalls.push(args); },
        getImageData() {
          return { width: canvas.width, height: canvas.height,
            data: new Uint8ClampedArray(canvas.width * canvas.height * 4) };
        },
        createImageData(w, h) { return { data: new Uint8ClampedArray(w * h * 4) }; },
        putImageData() {},
      };
      return this.context;
    };
    w.ort = {
      Tensor: class {
        constructor(type, data, dims) {
          assert.equal(type, 'float32');
          assert.equal(data.length, 3 * 320 * 320);
          assert.deepEqual([...dims], [1, 3, 320, 320]);
        }
      },
    };
    w.eval(read('src/renderer/services/PetView.js') + `
      ensurePetSession = async () => ({
        inputNames: ['input'], outputNames: ['mask'],
        run: async () => ({ mask: { data: new Float32Array(320 * 320).fill(1) } })
      });
    `);
    const bitmap = { width, height };
    const output = await w.segmentImage(bitmap);
    assert.equal(output.width, width);
    assert.equal(output.height, height);
    const preprocess = canvases[0].drawCalls[0];
    assert.equal(preprocess[0], bitmap);
    const [, x, y, drawW, drawH] = preprocess;
    const epsilon = 1e-6;
    assert.ok(x >= -epsilon && y >= -epsilon);
    assert.ok(x + drawW <= 320 + epsilon && y + drawH <= 320 + epsilon,
      'no source pixels fall outside the ONNX input');
    assert.ok(Math.abs(drawW / drawH - width / height) < epsilon, 'source aspect ratio is preserved');
    assert.ok(Math.abs(Math.max(drawW, drawH) - 320) < epsilon, 'the longer edge fills the input');
    const inverse = canvases.flatMap((item) => item.drawCalls).find((args) => args.length === 9);
    assert.ok(inverse, 'the mask is mapped back through a source rectangle');
    assert.deepEqual(inverse.slice(1), [x, y, drawW, drawH, 0, 0, width, height]);
  });
}
