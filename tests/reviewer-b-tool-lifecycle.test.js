'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const modules = new Map();
function load(name) {
  const filename = path.join(root, 'src/main', name + '.ts');
  return loadFile(filename);
}
function loadFile(filename) {
  if (modules.has(filename)) return modules.get(filename).exports;
  const module = { exports: {} };
  modules.set(filename, module);
  const nativeRequire = createRequire(filename);
  const requireSource = id => {
    if (id.startsWith('.')) {
      const target = path.resolve(path.dirname(filename), id + '.ts');
      if (fs.existsSync(target)) return loadFile(target);
    }
    return nativeRequire(id);
  };
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  vm.compileFunction(compiled, ['exports', 'require', 'module', '__filename', '__dirname'], { filename })(
    module.exports, requireSource, module, filename, path.dirname(filename),
  );
  return module.exports;
}

const { FileTools } = load('tools/ToolExecutors');
const { withFileLocks } = load('tools/FileWriteLocks');
const { ToolScheduler } = load('runtime/ToolScheduler');
const { ToolRuntime } = load('runtime/ToolRuntime');
const { ProcessManager } = load('tools/shell/ProcessManager');
const { ShellSessionTools } = load('tools/ShellSessionTools');
const { TerminalManager } = load('terminals/TerminalManager');
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const tick = () => new Promise(resolve => setImmediate(resolve));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function temporary(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-review-b-fix-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
function context(directory, signal) {
  return { workspaceDir: directory, sessionId: 'review-b', toolCallId: 'fixture', signal };
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}
async function until(read) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const result = read();
    if (result) return result;
    await sleep(10);
  }
  assert.fail('fixture did not reach its observable boundary');
}
const shellQuote = value => "'" + value.replace(/'/g, "'\\''") + "'";

for (const action of ['write', 'edit']) {
  test(`cancelled queued file ${action} never runs after its predecessor unlocks`, async t => {
    const directory = temporary(t), file = path.join(directory, 'value.txt');
    fs.writeFileSync(file, 'before');
    const entered = deferred(), release = deferred(), controller = new AbortController();
    const holding = withFileLocks([file], async () => { entered.resolve(); await release.promise; });
    await entered.promise;
    const files = new FileTools();
    const pending = action === 'write'
      ? files.writeFile(file, 'cancelled write', directory, {}, controller.signal)
      : files.editFile(file, 'before', 'cancelled edit', directory, false, controller.signal);
    await tick();
    controller.abort();
    const cancelled = await pending;
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.success, false);
    let followingFinished = false;
    const following = files.writeFile(file, 'following write', directory).then(result => { followingFinished = true; return result; });
    await tick();
    assert.equal(followingFinished, false, 'the cancelled waiter cannot unlock its predecessor');
    assert.equal(fs.readFileSync(file, 'utf8'), 'before');
    release.resolve();
    await holding;
    assert.equal((await following).success, true);
    await withFileLocks([file], async () => {});
    assert.equal(fs.readFileSync(file, 'utf8'), 'following write');
  });
}

for (const [name, timeout] of [['file_write', false], ['file_edit', false], ['file_write', true]]) {
  test(`integrated ToolRuntime ${name} ${timeout ? 'deadline' : 'cancellation'} preserves the locked file`, { timeout: 5000 }, async t => {
    const directory = temporary(t), file = path.join(directory, 'locked.txt');
    fs.writeFileSync(file, 'before');
    const locked = deferred(), entered = deferred(), release = deferred(), controller = new AbortController();
    t.after(() => release.resolve());
    const holding = withFileLocks([file], async () => { locked.resolve(); await release.promise; });
    await locked.promise;
    const runtime = new ToolRuntime({ workspaceDir: directory, memoryDir: directory, permissionMode: 'full' });
    runtime.registerDefaults();
    runtime.beginRun();
    if (timeout) runtime.registry.get(name).timeoutMs = 25;
    const method = name === 'file_write' ? 'writeFile' : 'editFile';
    const original = runtime.files[method].bind(runtime.files);
    t.mock.method(runtime.files, method, (...args) => {
      const operation = original(...args);
      entered.resolve();
      return operation;
    });
    const args = name === 'file_write' ? { path: file, content: 'late' } : { path: file, old_string: 'before', new_string: 'late' };
    const pending = runtime.execute(name, args, context(directory, controller.signal));
    await entered.promise;
    if (!timeout) controller.abort();
    const result = await pending;
    assert.equal(result.success, false);
    assert.equal(result.executionStatus, timeout ? 'timed_out' : 'cancelled');
    runtime.beginRun();
    release.resolve();
    await holding;
    await withFileLocks([file], async () => {});
    assert.equal(fs.readFileSync(file, 'utf8'), 'before');
  });
}

test('a file deadline cancels a queued write without creating its parent directories', async t => {
  const directory = temporary(t), file = path.join(directory, 'new', 'value.txt');
  const entered = deferred(), release = deferred();
  const holding = withFileLocks([file], async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const result = await new ToolScheduler().execute({
    name: 'file_write', timeoutMs: 20,
    execute: (_args, ctx) => new FileTools().writeFile(file, 'late', directory, { createDirs: true }, ctx.signal),
  }, {}, context(directory, new AbortController().signal));
  assert.equal(result.executionStatus, 'timed_out');
  assert.equal(result.timedOut, true);
  release.resolve();
  await holding;
  await withFileLocks([file], async () => {});
  assert.equal(fs.existsSync(path.dirname(file)), false);
});

test('cancel between staging and rename removes the temporary file without changing the target', async t => {
  const directory = temporary(t), file = path.join(directory, 'value.txt');
  fs.writeFileSync(file, 'before');
  const synced = deferred(), release = deferred(), controller = new AbortController();
  const originalOpen = fs.promises.open;
  t.mock.method(fs.promises, 'open', async function (name, ...args) {
    const handle = await originalOpen.call(this, name, ...args);
    if (String(name).startsWith(file + '.') && String(name).endsWith('.tmp')) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { await sync(); synced.resolve(); await release.promise; };
    }
    return handle;
  });
  const pending = new FileTools().writeFile(file, 'after', directory, {}, controller.signal);
  await synced.promise;
  controller.abort();
  release.resolve();
  const result = await pending;
  assert.equal(result.cancelled, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'before');
  assert.deepEqual(fs.readdirSync(directory), ['value.txt']);
});

test('a submitted atomic rename settles before the scheduler reports cancellation', async t => {
  const directory = temporary(t), file = path.join(directory, 'value.txt');
  fs.writeFileSync(file, 'before');
  const submitted = deferred(), release = deferred(), controller = new AbortController();
  const originalRename = fs.promises.rename;
  t.mock.method(fs.promises, 'rename', async function (...args) {
    if (args[1] === file) { submitted.resolve(); await release.promise; }
    return originalRename.apply(this, args);
  });
  let finished = false;
  const pending = new ToolScheduler().execute({
    name: 'file_write',
    execute: (_args, ctx) => new FileTools().writeFile(file, 'committed', directory, {}, ctx.signal),
  }, {}, context(directory, controller.signal)).then(result => { finished = true; return result; });
  await submitted.promise;
  controller.abort();
  await sleep(180);
  assert.equal(finished, false, 'an in-flight commit cannot be detached at 150ms');
  release.resolve();
  const result = await pending;
  assert.equal(result.executionStatus, 'cancelled');
  assert.equal(fs.readFileSync(file, 'utf8'), 'committed');
  assert.match(result.output, /File written/);
});

for (const reason of ['cancel', 'timeout']) {
  test(`POSIX ${reason} kills a signal-ignoring parent and child before returning`, { skip: process.platform === 'win32', timeout: 7000 }, async t => {
    const directory = temporary(t), marker = path.join(directory, 'pids.json');
    const controller = new AbortController();
    const childSource = "process.on('SIGTERM',()=>{});process.send('ready');setInterval(()=>{},1000);";
    const source = `const fs=require('fs'),{spawn}=require('child_process');process.on('SIGTERM',()=>{});const child=spawn(process.execPath,['-e',${JSON.stringify(childSource)}],{stdio:['ignore','inherit','inherit','ipc']});child.on('message',()=>fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify([process.pid,child.pid])));setInterval(()=>{},1000);`;
    const command = `exec ${shellQuote(process.execPath)} -e ${shellQuote(source)}`;
    const pending = new ToolScheduler().execute({
      name: 'shell_execute',
      execute: (_args, ctx) => new ProcessManager().run(command, directory, ctx.signal, {
        timeoutMs: reason === 'timeout' ? 1500 : 5000, maxOutputBytes: 4096, killGracePeriodMs: 200,
      }),
    }, {}, context(directory, controller.signal));
    const pids = await until(() => { try { return JSON.parse(fs.readFileSync(marker, 'utf8')); } catch { return undefined; } });
    t.after(() => { for (const pid of pids) if (alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} } });
    if (reason === 'cancel') controller.abort();
    const result = await pending;
    assert.equal(result.success, false);
    assert.equal(result[reason === 'cancel' ? 'cancelled' : 'timedOut'], true, result.output);
    assert.equal(result.metadata?.cleanupFailed, undefined, result.output);
    assert.deepEqual(pids.map(alive), [false, false], 'no process may survive the terminal result');
  });
}

test('real persistent shell retains head, tail and exit status for 300K output', { skip: process.platform === 'win32', timeout: 5000 }, async t => {
  const directory = temporary(t), tools = new ShellSessionTools(directory);
  t.after(() => tools.shutdown());
  const opened = await tools.execute('open', { shell: 'bash' }, 'owner');
  assert.equal(opened.success, true, opened.output);
  const command = `${shellQuote(process.execPath)} -e ${shellQuote('process.stdout.write("HEAD_SENTINEL\\n"+"x".repeat(300000)+"\\nTAIL_SENTINEL\\n")')}`;
  const result = await tools.execute('send', { session_id: opened.metadata.sessionId, command, timeout: 3 }, 'owner');
  assert.equal(result.success, true, result.output.slice(-600));
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /HEAD_SENTINEL/);
  assert.match(result.output, /TAIL_SENTINEL/);
  assert.match(result.output, /truncated/);
  assert.equal(result.metadata.outputTruncated, true);
  assert.ok(result.output.length < 125000);
});

test('real persistent shell reports its natural exit instead of an open-session timeout', { skip: process.platform === 'win32', timeout: 5000 }, async t => {
  const directory = temporary(t), tools = new ShellSessionTools(directory);
  t.after(() => tools.shutdown());
  for (const exitCode of [0, 7]) {
    const opened = await tools.execute('open', { shell: 'bash' }, 'owner');
    const result = await tools.execute('send', { session_id: opened.metadata.sessionId, command: `exit ${exitCode}`, timeout: 2 }, 'owner');
    assert.equal(result.exitCode, exitCode, result.output);
    assert.equal(result.success, exitCode === 0, result.output);
    assert.equal(result.metadata.running, false);
    assert.equal(result.timedOut, undefined);
    assert.equal(result.metadata.timedOut, undefined);
  }
});

test('persistent shell wait timeout propagates a top-level timeout and keeps the session usable', { skip: process.platform === 'win32', timeout: 5000 }, async t => {
  const directory = temporary(t), tools = new ShellSessionTools(directory);
  t.after(() => tools.shutdown());
  const opened = await tools.execute('open', { shell: 'bash' }, 'owner');
  const result = await tools.execute('send', {
    session_id: opened.metadata.sessionId, command: 'sleep 1.3; echo WAIT_COMPLETED', timeout: 1,
  }, 'owner');
  assert.equal(result.success, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.executionStatus, 'timed_out');
  await sleep(400);
  const read = await tools.execute('read', { session_id: opened.metadata.sessionId }, 'owner');
  assert.equal(read.success, true);
  assert.match(read.output, /WAIT_COMPLETED/);
  assert.equal(read.metadata.running, true);
});

test('persistent shell cancellation waits for its terminal cleanup promise', async () => {
  const entered = deferred(), release = deferred();
  const info = { id: 'shell-fixture', shell: 'bash', running: true, createdAt: Date.now() };
  const manager = {
    create: () => info, list: () => [info], write: () => entered.resolve(),
    output: () => ({ chunks: [], lastSeq: 0, running: true }),
    terminate: async () => { await release.promise; info.running = false; info.endedAt = Date.now(); },
  };
  const tools = new ShellSessionTools(root, manager), controller = new AbortController();
  await tools.execute('open', {}, 'owner');
  let finished = false;
  const pending = tools.execute('send', { session_id: info.id, command: 'work' }, 'owner', controller.signal)
    .then(result => { finished = true; return result; });
  await entered.promise;
  controller.abort();
  await sleep(180);
  assert.equal(finished, false);
  release.resolve();
  assert.equal((await pending).cancelled, true);
});

test('POSIX PTY termination waits for shell and foreground descendants that ignore signals', { skip: process.platform === 'win32', timeout: 7000 }, async t => {
  const directory = temporary(t), marker = path.join(directory, 'pty-pids.json');
  const manager = new TerminalManager();
  t.after(() => manager.shutdown());
  const info = manager.create(directory, 'bash');
  const childSource = "process.on('SIGTERM',()=>{});process.on('SIGHUP',()=>{});process.send('ready');setInterval(()=>{},1000);";
  const source = `const fs=require('fs'),{spawn}=require('child_process');process.on('SIGTERM',()=>{});process.on('SIGHUP',()=>{});const child=spawn(process.execPath,['-e',${JSON.stringify(childSource)}],{stdio:['ignore','inherit','inherit','ipc']});child.on('message',()=>fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify([process.ppid,process.pid,child.pid])));setInterval(()=>{},1000);`;
  manager.write(info.id, `trap '' HUP TERM; ${shellQuote(process.execPath)} -e ${shellQuote(source)}`, true);
  const pids = await until(() => { try { return JSON.parse(fs.readFileSync(marker, 'utf8')); } catch { return undefined; } });
  t.after(() => { for (const pid of pids) if (alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} } });
  await Promise.all([manager.terminate(info.id), manager.terminate(info.id)]);
  assert.deepEqual(pids.map(alive), [false, false, false]);
  const ended = manager.list().find(item => item.id === info.id);
  assert.equal(ended.running, false);
  assert.equal(typeof ended.endedAt, 'number');
});
