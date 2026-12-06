'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const childProcess = require('node:child_process');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const compiled = new Map();

// Load current TypeScript in memory, independently of the shared dist build.
function sources(platform, overrides = {}) {
  const modules = new Map();
  const runtimeProcess = new Proxy(process, {
    get(target, key) { return key === 'platform' ? platform : Reflect.get(target, key); },
  });
  function load(filename) {
    if (modules.has(filename)) return modules.get(filename).exports;
    const mod = { exports: {} };
    modules.set(filename, mod);
    if (!compiled.has(filename)) {
      compiled.set(filename, ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
      }).outputText);
    }
    const nativeRequire = createRequire(filename);
    const localRequire = id => {
      if (Object.hasOwn(overrides, id)) return overrides[id];
      if (id === 'node-pty' || id === 'child_process') {
        return { spawn() { throw new Error(`Unexpected process launch: ${id}`); } };
      }
      if (id.startsWith('.')) {
        const target = path.resolve(path.dirname(filename), id + '.ts');
        if (fs.existsSync(target)) return load(target);
      }
      return nativeRequire(id);
    };
    vm.compileFunction(compiled.get(filename), ['exports', 'require', 'module', '__filename', '__dirname', 'process'], { filename })(
      mod.exports, localRequire, mod, filename, path.dirname(filename), runtimeProcess,
    );
    return mod.exports;
  }
  return name => load(path.join(root, 'src/main', name + '.ts'));
}

function terminals(platform = 'darwin') {
  const spawned = [];
  const load = sources(platform, {
    'node-pty': {
      spawn(file, args) {
        let data = () => {}, exited = () => {};
        const record = { file, args, writes: [], exitText: '0' };
        const pty = {
          write(value) {
            record.writes.push(value);
            const begin = value.match(/__IEXA_BEGIN_([a-f0-9]+)__/);
            if (begin) data(begin[0] + '\r\n');
            const end = value.match(/__IEXA_END_([a-f0-9]+)__/)
              || value.match(/"__IEXA_END_" \+ "([a-f0-9]+)__"/);
            if (end) data(`__IEXA_END_${end[1]}__${record.exitText}\r\n`);
          },
          onData(fn) { data = fn; return { dispose() {} }; },
          onExit(fn) { exited = fn; return { dispose() {} }; },
          kill() { exited({ exitCode: 0 }); },
        };
        record.exit = code => exited({ exitCode: code });
        spawned.push(record);
        return pty;
      },
    },
  });
  const { TerminalManager } = load('terminals/TerminalManager');
  const { ShellSessionTools, parseSessionOutput } = load('tools/ShellSessionTools');
  const manager = new TerminalManager(4);
  return { manager, tools: new ShellSessionTools(root, manager), spawned, parseSessionOutput };
}

test('persistent shell accepts only complete safe integer exit codes and succeeds only for zero', async t => {
  const f = terminals();
  t.after(() => f.tools.shutdownSync());
  const opened = await f.tools.execute('open', {}, 'owner');
  assert.equal(opened.success, true, opened.output);
  for (const suffix of ['', 'NaN', 'Infinity', '0junk', '0.0', '9007199254740992', '-9007199254740992', '7', '-1', '0']) {
    f.spawned[0].exitText = suffix;
    const result = await f.tools.execute('send', { session_id: opened.metadata.sessionId, command: 'inert' }, 'owner');
    assert.equal(result.success, suffix === '0', suffix || '(empty)');
    const valid = ['7', '-1', '0'].includes(suffix);
    assert.equal(result.metadata.exitCode, valid ? Number(suffix) : null);
  }
  const malformed = f.parseSessionOutput('__IEXA_END_x__0', '__IEXA_BEGIN_x__', '__IEXA_END_x__');
  assert.equal(malformed.found, false);
  assert.equal(malformed.exitCode, null);
});

test('natural PTY exits refresh ownership, list, summaries and the four-session limit', async t => {
  const f = terminals();
  t.after(() => f.tools.shutdownSync());
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const opened = await f.tools.execute('open', { shell: 'bash' }, 'owner');
    assert.equal(opened.success, true, opened.output);
    ids.push(opened.metadata.sessionId);
  }
  const full = await f.tools.execute('open', {}, 'owner');
  assert.equal(full.success, false, 'four live sessions still enforce the limit');
  f.spawned.forEach(pty => pty.exit(0));
  assert.equal(f.manager.list().filter(info => info.running).length, 0);

  const ended = await f.tools.execute('send', { session_id: ids[0], command: 'inert' }, 'owner');
  assert.equal(ended.success, false);
  assert.match(ended.output, /open/);
  assert.equal(f.spawned[0].writes.length, 0, 'owned rejects the ended session before writing');
  const listed = await f.tools.execute('list', {}, 'owner');
  assert.equal(listed.success, true);
  assert.equal(listed.output.includes('\u8fd0\u884c\u4e2d'), false);
  assert.equal(f.tools.summaries('owner').length, 4);
  assert.ok(f.tools.summaries('owner').every(info => !info.running && typeof info.endedAt === 'number'));
  assert.deepEqual(f.tools.summaries('other'), []);
  const read = await f.tools.execute('read', { session_id: ids[0] }, 'owner');
  assert.equal(read.success, true);
  assert.equal(read.metadata.running, false);
  const foreign = await f.tools.execute('read', { session_id: ids[0] }, 'other');
  assert.equal(foreign.success, false);

  const fifth = await f.tools.execute('open', {}, 'owner');
  assert.equal(fifth.success, true, fifth.output);
  assert.equal(f.manager.list().filter(info => info.running).length, 1);
});

test('non-Windows persistent terminals default to bash and reject Windows shells before PTY creation', async t => {
  const f = terminals();
  t.after(() => f.tools.shutdownSync());
  for (const shell of [undefined, 'auto', 'bash']) {
    const result = await f.tools.execute('open', { shell }, 'owner');
    assert.equal(result.success, true, result.output);
    assert.equal(result.metadata.shell, 'bash');
    assert.equal(f.spawned.at(-1).file, 'bash');
  }
  for (const shell of ['cmd', 'powershell', 'pwsh', 'wsl']) {
    const result = await f.tools.execute('open', { shell }, 'owner');
    assert.equal(result.success, false, shell);
    assert.match(result.output, /not supported on darwin/);
  }
  assert.equal(f.spawned.length, 3);
});

test('explicit win32 simulation preserves PowerShell, CMD, bash and WSL terminal routes', t => {
  const f = terminals('win32');
  t.after(() => f.tools.shutdownSync());
  for (const [shell, expected] of [[undefined, /powershell\.exe$/i], ['cmd', /cmd\.exe$/i], ['bash', /bash(?:\.exe)?$/i], ['wsl', /^wsl\.exe$/]]) {
    const info = f.manager.create(root, shell);
    assert.match(f.spawned.at(-1).file, expected);
    if (shell === 'wsl') assert.deepEqual(f.spawned.at(-1).args, ['--shell-type', 'login']);
    assert.equal(info.shell, shell || 'powershell');
  }
});

test('non-Windows one-shot shells reject explicit Windows interpreters without spawning', async () => {
  const launches = [];
  const load = sources('darwin', { child_process: { spawn: (...args) => { launches.push(args); return {}; } } });
  const { ProcessManager } = load('tools/shell/ProcessManager');
  const manager = new ProcessManager();
  const policy = { timeoutMs: 1000, maxOutputBytes: 4096, killGracePeriodMs: 100 };
  for (const shell of ['cmd', 'powershell', 'pwsh']) {
    const result = await manager.run('inert', root, new AbortController().signal, policy, shell);
    assert.equal(result.success, false);
    assert.match(result.output, /not supported on darwin/);
  }
  assert.equal(launches.length, 0);
  await manager.launch('inert', root, 'auto', new AbortController().signal);
  assert.equal(launches[0][0], '/bin/sh');
  assert.deepEqual(launches[0][1], ['-lc', 'inert']);
});

test('PowerShell session markers report cmdlet failures, native codes and successful recovery', { skip: process.platform !== 'win32' }, async t => {
  const f = terminals('win32');
  t.after(() => f.tools.shutdownSync());
  const opened = await f.tools.execute('open', { shell: 'powershell' }, 'owner');
  assert.equal(opened.success, true, opened.output);
  const cases = [
    ['cmd /c exit 7', 7],
    ["Write-Output 'recovered'", 0],
    ["Write-Error 'fixture failure' -ErrorAction Continue", 1],
    ['cmd /c exit 0', 0],
    ["Write-Error 'failure after native zero' -ErrorAction Continue", 1],
  ];
  const tokens = [];
  for (const [command] of cases) {
    const start = f.spawned[0].writes.length;
    await f.tools.execute('send', { session_id: opened.metadata.sessionId, command }, 'owner');
    tokens.push(f.spawned[0].writes[start].match(/__IEXA_BEGIN_([a-f0-9]+)__/)[1]);
  }
  const result = childProcess.spawnSync('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    f.spawned[0].writes.map(line => line.replace(/\r$/, '')).join('\n') + '\nexit 0',
  ], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  for (let i = 0; i < cases.length; i++) {
    const parsed = f.parseSessionOutput(result.stdout, `__IEXA_BEGIN_${tokens[i]}__`, `__IEXA_END_${tokens[i]}__`);
    assert.equal(parsed.exitCode, cases[i][1], cases[i][0] + '\n' + result.stdout);
  }
});

test('PowerShell one-shot execution preserves native codes and fails on cmdlet errors', { skip: process.platform !== 'win32' }, async () => {
  const load = sources('win32', { child_process: childProcess });
  const { ProcessManager } = load('tools/shell/ProcessManager');
  const policy = { timeoutMs: 10000, maxOutputBytes: 4096, killGracePeriodMs: 100 };
  for (const [command, expected] of [
    ["Write-Output 'ok'", 0],
    ['cmd /c exit 7', 7],
    ["Write-Error 'fixture failure' -ErrorAction Continue", 1],
    ["cmd /c exit 0\nWrite-Error 'failure after native zero' -ErrorAction Continue", 1],
  ]) {
    const result = await new ProcessManager().run(command, root, new AbortController().signal, policy, 'powershell');
    assert.equal(result.exitCode, expected, result.output);
    assert.equal(result.success, expected === 0, result.output);
  }
});
