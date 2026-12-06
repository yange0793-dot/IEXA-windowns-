'use strict';
// Covers the local code search tools added in batch A: globToRegExp, .gitignore
// parsing, bounded walking, binary skipping and the structured error contract.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { SearchTools, globToRegExp, loadGitignore } = require('../dist/main/tools/SearchTools');

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-search-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, tools: new SearchTools() };
}

function write(root, relative, content, encoding) {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, encoding);
  return target;
}

test('globToRegExp handles **, *, ? and {a,b} without crossing separators', () => {
  assert.equal(globToRegExp('**/*.ts').test('a.ts'), true);
  assert.equal(globToRegExp('**/*.ts').test('src/deep/a.ts'), true);
  assert.equal(globToRegExp('**/*.ts').test('a.js'), false);
  assert.equal(globToRegExp('src/*.ts').test('src/a.ts'), true);
  assert.equal(globToRegExp('src/*.ts').test('src/deep/a.ts'), false);
  assert.equal(globToRegExp('a?.txt').test('ab.txt'), true);
  assert.equal(globToRegExp('a?.txt').test('a/b.txt'), false);
  assert.equal(globToRegExp('*.{js,ts}').test('x.ts'), true);
  assert.equal(globToRegExp('*.{js,ts}').test('x.md'), false);
  assert.equal(globToRegExp('src/**/test').test('src/a/b/test'), true);
});

test('repository discovery expands wildcard alternatives, nested braces and character classes', () => {
  const pattern = globToRegExp('{package.json,**/package.json,AGENTS.md,**/Cargo.toml,**/*.sln}');
  for (const file of ['package.json', 'src/package.json', 'crates/core/Cargo.toml', 'app/main.sln']) {
    assert.equal(pattern.test(file), true, file);
  }
  assert.equal(pattern.test('src/notes.txt'), false);
  assert.equal(globToRegExp('{src/{a,b}.ts,**/package.json}').test('src/b.ts'), true);
  assert.equal(globToRegExp('**/*[iI][eE][xX][aA]*').test('Downloads/IEXA-WIN.zip'), true);
  assert.equal(globToRegExp('[!a-c]?.txt').test('dx.txt'), true);
  assert.equal(globToRegExp('[!a-c]?.txt').test('/x.txt'), false);
  assert.doesNotThrow(() => globToRegExp('[z-a].txt'));
});

test('full-access discovery matches external roots and returns usable absolute paths', async (t) => {
  const { root, tools } = fixture(t);
  const external = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-external-search-')));
  t.after(() => fs.rmSync(external, { recursive: true, force: true }));
  const packagePath = write(external, 'IEXA-WIN/package.json', '{"name":"iexa"}');
  write(external, 'ignored/package.json', 'needle');
  write(external, '.gitignore', 'ignored/\n');
  const found = await tools.glob({ path: external, pattern: '{package.json,**/package.json}' }, root, { permissionMode: 'full' });
  assert.equal(found.success, true, found.output);
  assert.ok(found.output.split('\n').includes(packagePath), found.output);
  assert.doesNotMatch(found.output, /ignored/);
  const contents = await tools.grep({ path: external, pattern: 'iexa', glob: '**/package.json' }, root, { permissionMode: 'full' });
  assert.equal(contents.success, true, contents.output);
  assert.ok(contents.output.includes(`${packagePath}:1:`), contents.output);
  const blocked = await tools.glob({ path: external, pattern: '**/package.json' }, root, { permissionMode: 'plan' });
  assert.equal(blocked.success, false);
});

test('loadGitignore honours comments, negation, directory-only and anchored rules', async (t) => {
  const { root } = fixture(t);
  write(root, '.gitignore', [
    '# comment',
    'node_modules/',
    '*.log',
    '!keep.log',
    '/root-only.txt',
    'build',
  ].join('\n'));

  const ignore = await loadGitignore(root);
  assert.equal(ignore('node_modules', true), true);
  assert.equal(ignore('node_modules', false), false, 'directory-only rule must not match files');
  assert.equal(ignore('debug.log', false), true);
  assert.equal(ignore('keep.log', false), false, 'later negation wins');
  assert.equal(ignore('root-only.txt', false), true);
  assert.equal(ignore('sub/root-only.txt', false), false, 'anchored rule is root-only');
  assert.equal(ignore('src/build', false), true, 'unanchored directory name matches at any depth');
  assert.equal(ignore('src/main.ts', false), false);
});

test('grep reports path:line:text and respects case and literal modes', async (t) => {
  const { root, tools } = fixture(t);
  write(root, 'src/main.ts', ['const alpha = 1;', 'const Beta = 2;', '// alpha again'].join('\n'));

  const plain = await tools.grep({ pattern: 'alpha' }, root, {});
  assert.equal(plain.success, true, plain.output);
  assert.match(plain.output, /^src\/main\.ts:1: const alpha = 1;$/m);
  assert.match(plain.output, /^src\/main\.ts:3: \/\/ alpha again$/m);
  assert.doesNotMatch(plain.output, /Beta/);

  const insensitive = await tools.grep({ pattern: 'beta', ignore_case: true }, root, {});
  assert.match(insensitive.output, /^src\/main\.ts:2: const Beta = 2;$/m);

  const literal = await tools.grep({ pattern: 'alpha =', fixed_strings: true }, root, {});
  assert.match(literal.output, /src\/main\.ts:1:/);
  assert.match(literal.output, /\[grep: 1 match\(es\) in 1 file\(s\)/);

  const regex = await tools.grep({ pattern: '^const \\w+ = \\d+;$' }, root, {});
  assert.match(regex.output, /src\/main\.ts:1:/);
  assert.match(regex.output, /src\/main\.ts:2:/);
});

test('grep filters by glob, supports context lines and caps results', async (t) => {
  const { root, tools } = fixture(t);
  write(root, 'src/a.ts', 'one\ntarget\nthree');
  write(root, 'src/b.js', 'target in js');
  write(root, 'src/c.ts', 'target one\ntarget two\ntarget three');

  const filtered = await tools.grep({ pattern: 'target', glob: '*.ts' }, root, {});
  assert.match(filtered.output, /src\/a\.ts:2:/);
  assert.match(filtered.output, /src\/c\.ts:1:/);
  assert.doesNotMatch(filtered.output, /b\.js/);

  const context = await tools.grep({ pattern: '^target$', path: 'src/a.ts', context_lines: 1 }, root, {});
  assert.match(context.output, /src\/a\.ts-1- one/);
  assert.match(context.output, /src\/a\.ts:2: target/);
  assert.match(context.output, /src\/a\.ts-3- three/);

  const capped = await tools.grep({ pattern: 'target', max_results: 2 }, root, {});
  const matchingLines = capped.output.split('\n').filter((line) => /^\S+:\d+: /.test(line));
  assert.equal(matchingLines.length, 2);
  assert.match(capped.output, /\[grep: stopped at 2 matches/);
});

test('grep keeps workspace-relative paths, glob filters and root ignores when path is a subdirectory', async (t) => {
  const { root, tools } = fixture(t);
  write(root, 'src/audit.ts', 'needle direct\nneedle again');
  write(root, 'src/deep/audit.ts', 'needle nested');
  write(root, 'src/ignored.ts', 'needle ignored file');
  write(root, 'src/generated/hidden.ts', 'needle ignored directory');
  write(root, 'src/other.js', 'needle javascript');
  write(root, 'audit.ts', 'needle outside search root');
  write(root, 'other/audit.ts', 'needle outside search root');
  write(root, '.gitignore', '/audit.ts\n/src/ignored.ts\n/src/generated/\n');
  write(root, 'src/.gitignore', 'audit.ts\n');

  const plain = await tools.grep({ pattern: 'needle', path: 'src' }, root, {});
  assert.equal(plain.success, true, plain.output);
  assert.match(plain.output, /^src\/audit\.ts:1: needle direct$/m);
  assert.match(plain.output, /^src\/deep\/audit\.ts:1: needle nested$/m);
  assert.match(plain.output, /^src\/other\.js:1: needle javascript$/m);
  assert.doesNotMatch(plain.output, /needle ignored|outside search root/);

  const filtered = await tools.grep({ pattern: 'needle', path: 'src', glob: 'src/**/*.ts' }, root, {});
  assert.equal(filtered.success, true, filtered.output);
  assert.deepEqual(filtered.output.split('\n').filter((line) => !line.startsWith('[')), [
    'src/audit.ts:1: needle direct',
    'src/audit.ts:2: needle again',
    'src/deep/audit.ts:1: needle nested',
  ]);

  const capped = await tools.grep({ pattern: 'needle', path: 'src', glob: 'src/**/*.ts', max_results: 2 }, root, {});
  const matches = capped.output.split('\n').filter((line) => /^src\/.+:\d+: /.test(line));
  assert.equal(matches.length, 2, capped.output);
  assert.match(capped.output, /\[grep: stopped at 2 matches/);
});

test('grep skips binaries, dependencies and gitignored paths', async (t) => {
  const { root, tools } = fixture(t);
  write(root, 'src/ok.ts', 'needle');
  write(root, 'node_modules/pkg/index.js', 'needle');
  write(root, '.git/config', 'needle');
  write(root, 'ignored/secret.txt', 'needle');
  write(root, '.gitignore', 'ignored/\n');
  write(root, 'binary.dat', Buffer.from([0, 1, 2, 3, 0]));

  const result = await tools.grep({ pattern: 'needle' }, root, {});
  assert.match(result.output, /src\/ok\.ts:1:/);
  assert.doesNotMatch(result.output, /node_modules/);
  assert.doesNotMatch(result.output, /\.git\/config/);
  assert.doesNotMatch(result.output, /ignored\/secret/);
  assert.doesNotMatch(result.output, /binary\.dat/);
});

test('grep and glob reject paths outside the workspace and surface invalid regex', async (t) => {
  const { root, tools } = fixture(t);
  write(root, 'inside.txt', 'x');

  const outside = await tools.grep({ pattern: 'x', path: '../outside.txt' }, root, {});
  assert.equal(outside.success, false);
  assert.match(outside.output, /outside|PATH/i);

  const badGlob = await tools.grep({ pattern: 'x', path: '../nope' }, root, {});
  assert.equal(badGlob.success, false);

  const invalid = await tools.grep({ pattern: '(' }, root, {});
  assert.equal(invalid.success, false);
  assert.match(invalid.output, /invalid regular expression/i);
});

test('grep accepts a single file target', async (t) => {
  const { root, tools } = fixture(t);
  write(root, 'solo.txt', 'alpha\nbeta');
  const result = await tools.grep({ pattern: 'beta', path: 'solo.txt' }, root, {});
  assert.equal(result.success, true, result.output);
  assert.match(result.output, /^solo\.txt:2: beta$/m);
});

test('glob lists matching files, honours .gitignore and caps the result set', async (t) => {
  const { root, tools } = fixture(t);
  write(root, 'src/a.ts', 'a');
  write(root, 'src/deep/b.ts', 'b');
  write(root, 'src/c.js', 'c');
  write(root, 'node_modules/dep/x.ts', 'x');
  write(root, 'skip/e.ts', 'e');
  write(root, '.gitignore', 'skip/\n');

  const typescript = await tools.glob({ pattern: '**/*.ts' }, root, {});
  assert.equal(typescript.success, true, typescript.output);
  assert.match(typescript.output, /^src\/a\.ts$/m);
  assert.match(typescript.output, /^src\/deep\/b\.ts$/m);
  assert.doesNotMatch(typescript.output, /c\.js/);
  assert.doesNotMatch(typescript.output, /node_modules/);
  assert.doesNotMatch(typescript.output, /skip\/e\.ts/);
  assert.match(typescript.output, /\[glob: 2 file\(s\)/);

  const limited = await tools.glob({ pattern: '**/*.ts', limit: 1 }, root, {});
  const listed = limited.output.split('\n').filter((line) => line && !line.startsWith('['));
  assert.equal(listed.length, 1);
  assert.match(limited.output, /\[glob: stopped at 1 files/);

  const none = await tools.glob({ pattern: '**/*.rs' }, root, {});
  assert.match(none.output, /No files match/);
});

test('glob keeps workspace-relative matches and root ignores when path is a subdirectory', async (t) => {
  const { root, tools } = fixture(t);
  write(root, 'src/audit.ts', 'direct');
  write(root, 'src/deep/audit.ts', 'nested');
  write(root, 'src/ignored.ts', 'ignored file');
  write(root, 'src/generated/hidden.ts', 'ignored directory');
  write(root, 'audit.ts', 'outside search root');
  write(root, 'other/audit.ts', 'outside search root');
  write(root, '.gitignore', '/audit.ts\n/src/ignored.ts\n/src/generated/\n');
  write(root, 'src/.gitignore', 'audit.ts\n');

  for (const pattern of ['**/*.ts', 'src/**/*.ts']) {
    const result = await tools.glob({ pattern, path: 'src' }, root, {});
    assert.equal(result.success, true, result.output);
    const listed = result.output.split('\n').filter((line) => !line.startsWith('[')).sort();
    assert.deepEqual(listed, ['src/audit.ts', 'src/deep/audit.ts']);
  }

  const limited = await tools.glob({ pattern: 'src/**/*.ts', path: 'src', limit: 1 }, root, {});
  assert.equal(limited.output.split('\n').filter((line) => /^src\//.test(line)).length, 1, limited.output);
  assert.match(limited.output, /\[glob: stopped at 1 files/);
});

test('subdirectory searches preserve oversized-file and binary handling', async (t) => {
  const { root, tools } = fixture(t);
  write(root, 'src/audit.ts', 'needle');
  write(root, 'src/oversized.ts', 'needle\n' + 'x'.repeat(1024 * 1024));
  write(root, 'src/binary.ts', Buffer.from('needle\0binary'));

  const grep = await tools.grep({ pattern: 'needle', path: 'src', glob: 'src/**/*.ts' }, root, {});
  assert.equal(grep.success, true, grep.output);
  assert.match(grep.output, /^src\/audit\.ts:1: needle$/m);
  assert.doesNotMatch(grep.output, /src\/(?:oversized|binary)\.ts/);
  assert.match(grep.output, /2 binary\/oversized skipped/);

  const glob = await tools.glob({ pattern: 'src/**/*.ts', path: 'src' }, root, {});
  assert.equal(glob.success, true, glob.output);
  assert.deepEqual(glob.output.split('\n').filter((line) => !line.startsWith('[')).sort(), [
    'src/audit.ts', 'src/binary.ts', 'src/oversized.ts',
  ]);
});

test('search tools stop when the caller aborts', async (t) => {
  const { root, tools } = fixture(t);
  for (let index = 0; index < 40; index++) write(root, `bulk/f${index}.txt`, 'needle');
  const controller = new AbortController();
  controller.abort();
  for (const operation of ['grep', 'glob']) {
    const result = await tools[operation]({ pattern: 'needle' }, root, {}, controller.signal);
    assert.equal(result.success, false);
    assert.equal(result.cancelled, true);
    assert.equal(result.executionStatus, 'cancelled');
    assert.equal(result.metadata.truncated, true);
    assert.doesNotMatch(result.output, /No matches|No files match/);
  }
});

test('recursive searches exclude internal records and their own audit queries in plan and full modes', async (t) => {
  const { root } = fixture(t);
  write(root, '.iexa-sessions/other.json', '{"text":"internal_canary"}');
  write(root, '.iexa-hooks.json', '{"text":"internal_canary"}');
  write(root, 'src/.IEXA-data/history.json', '{"text":"internal_canary"}');
  write(root, 'src/visible.ts', 'public_canary');
  const { ToolRuntime } = require('../dist/main/runtime/ToolRuntime');
  for (const permissionMode of ['plan', 'full']) {
    const runtime = new ToolRuntime({ workspaceDir: root, memoryDir: path.join(root, 'memory'), permissionMode });
    runtime.registerDefaults();
    let sequence = 0;
    const run = (name, args) => runtime.execute(name, args, {
      sessionId: permissionMode, toolCallId: `call-${++sequence}`, workspaceDir: root, signal: new AbortController().signal,
    });
    const grep = await run('grep', { pattern: 'internal_canary' });
    assert.equal(grep.success, true, grep.output);
    assert.match(grep.output, /^No matches/);
    assert.doesNotMatch(grep.output, /\.iexa-audit|other\.json|history\.json|hooks\.json/);
    const glob = await run('glob', { pattern: '**/*' });
    assert.equal(glob.success, true, glob.output);
    assert.match(glob.output, /src\/visible\.ts/);
    assert.doesNotMatch(glob.output, /\.iexa-/i);
    const explicit = await run('grep', { path: '.iexa-sessions', pattern: 'internal_canary' });
    assert.equal(explicit.success, permissionMode === 'full', explicit.output);
    if (permissionMode === 'full') assert.match(explicit.output, /other\.json:1:/);
  }
});

test('ordinary token and credential source names stay searchable while gitignore and links remain excluded', async (t) => {
  const { root, tools } = fixture(t);
  for (const name of ['token-parser.ts', 'secret-store.ts', 'credentials-provider.ts']) write(root, name, 'source_canary');
  write(root, 'ignored.ts', 'source_canary');
  write(root, 'private.pem', 'source_canary');
  write(root, 'id_ed25519', 'source_canary');
  write(root, '.gitignore', 'ignored.ts\n');
  const outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-search-outside-')));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  write(outside, 'escape.ts', 'outside_canary');
  fs.symlinkSync(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const permissionMode of ['plan', 'full']) {
    const grep = await tools.grep({ pattern: 'source_canary' }, root, { permissionMode });
    const glob = await tools.glob({ pattern: '**/*.ts' }, root, { permissionMode });
    for (const result of [grep, glob]) {
      assert.equal(result.success, true, result.output);
      for (const name of ['token-parser.ts', 'secret-store.ts', 'credentials-provider.ts']) assert.ok(result.output.includes(name));
      assert.doesNotMatch(result.output, /ignored\.ts|escape\.ts|private\.pem|id_ed25519/);
    }
  }
  assert.equal((await tools.grep({ path: outside, pattern: 'outside_canary' }, root, { permissionMode: 'plan' })).success, false);
  const selected = await tools.grep({ path: outside, pattern: 'outside_canary' }, root, { mode: 'selected-roots', roots: [outside] });
  assert.equal(selected.success, true, selected.output);
  assert.ok(selected.output.includes(path.join(outside, 'escape.ts')));
});

test('file and depth scan limits disclose incomplete no-match results', { timeout: 30000 }, async (t) => {
  const { root, tools } = fixture(t);
  for (let index = 0; index < 5002; index++) write(root, `f${String(index).padStart(5, '0')}.txt`, 'unrelated');
  const handle = fs.opendirSync(root);
  const order = [];
  try { let entry; while ((entry = handle.readSync())) order.push(entry.name); }
  finally { handle.closeSync(); }
  const target = order.at(-1);
  write(root, target, 'beyond_limit_canary');
  for (const [operation, pattern] of [['grep', 'beyond_limit_canary'], ['glob', target]]) {
    const result = await tools[operation]({ pattern }, root, {});
    assert.equal(result.success, true, result.output);
    assert.equal(result.metadata.truncated, true);
    assert.ok(result.metadata.truncationReasons.includes('file_limit'), result.output);
    assert.match(result.output, /truncated.*file scan limit \(5000\)/);
    assert.match(result.output, /Unscanned files may contain matches/);
  }
  const explicit = await tools.grep({ path: target, pattern: 'beyond_limit_canary' }, root, {});
  assert.equal(explicit.success, true, explicit.output);
  assert.equal(explicit.metadata.truncated, false);
  assert.ok(explicit.output.includes(`${target}:1:`));

  const deep = Array(65).fill('d').join('/');
  write(root, `depth/${deep}/target.txt`, 'depth_canary');
  for (const operation of ['grep', 'glob']) {
    const result = await tools[operation]({ path: 'depth', pattern: operation === 'grep' ? 'depth_canary' : '**/target.txt' }, root, {});
    assert.equal(result.metadata.truncated, true);
    assert.ok(result.metadata.truncationReasons.includes('depth_limit'), result.output);
    assert.match(result.output, /truncated.*directory depth limit \(64\)/);
  }
});

test('pathological regex and glob searches remain cancellable without blocking the caller', { timeout: 10000 }, async (t) => {
  const { root } = fixture(t);
  write(root, 'text.txt', 'a'.repeat(40) + '!');
  write(root, 'a'.repeat(100) + '.txt', 'content');
  const modulePath = require.resolve('../dist/main/tools/SearchTools');
  const output = execFileSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const { SearchTools } = require(${JSON.stringify(modulePath)});
    (async () => {
      for (const [operation, args] of [
        ['grep', { path: 'text.txt', pattern: '(a+)+$' }],
        ['grep', { path: 'text.txt', pattern: '(?:a|aa)+$' }],
        ['glob', { pattern: '*a'.repeat(24) + 'b' }],
      ]) {
        let beats = 0;
        const heartbeat = setInterval(() => beats++, 10);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 250);
        try {
          const result = await new SearchTools()[operation](args, process.cwd(), {}, controller.signal);
          assert.equal(result.cancelled, true, JSON.stringify(result));
          assert.equal(result.success, false);
          assert.equal(result.executionStatus, 'cancelled');
          assert.ok(beats >= 5, 'caller event loop must remain responsive');
        } finally { clearInterval(heartbeat); clearTimeout(timer); }
      }
      const next = await new SearchTools().grep({ path: 'text.txt', pattern: 'a', fixed_strings: true }, process.cwd(), {});
      assert.equal(next.success, true);
      console.log('cancelled pathological searches; subsequent search completed');
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `], { cwd: root, timeout: 5000, encoding: 'utf8' });
  assert.match(output, /subsequent search completed/);
});

test('search deadline terminates an unresponsive matcher and reports timed_out', { timeout: 7000 }, async (t) => {
  const { root } = fixture(t);
  write(root, 'text.txt', 'a'.repeat(40) + '!');
  const modulePath = require.resolve('../dist/main/tools/SearchTools');
  const output = execFileSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const nativeSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (callback, milliseconds, ...args) =>
      nativeSetTimeout(callback, milliseconds === 120000 ? 250 : milliseconds, ...args);
    const { SearchTools } = require(${JSON.stringify(modulePath)});
    new SearchTools().grep({ path: 'text.txt', pattern: '(a+)+$' }, process.cwd(), {}).then(result => {
      assert.equal(result.success, false);
      assert.equal(result.timedOut, true);
      assert.equal(result.executionStatus, 'timed_out');
      assert.equal(result.metadata.truncated, true);
      console.log('matcher deadline enforced');
    }).catch(error => { console.error(error); process.exitCode = 1; });
  `], { cwd: root, timeout: 4000, encoding: 'utf8' });
  assert.match(output, /matcher deadline enforced/);
});

test('grep and glob are registered and dispatched through ToolRuntime', async (t) => {
  const { root } = fixture(t);
  write(root, 'src/app.ts', 'const registered = true;\nconst other = false;\n');

  const { ToolRuntime } = require('../dist/main/runtime/ToolRuntime');
  const runtime = new ToolRuntime({
    workspaceDir: root,
    memoryDir: path.join(root, '.memory'),
    memoryEnabled: false,
  });
  await runtime.initialize();
  runtime.registerDefaults();

  const names = runtime.definitions().map((tool) => tool.name);
  assert.ok(names.includes('grep'), 'grep must be exposed to the model');
  assert.ok(names.includes('glob'), 'glob must be exposed to the model');

  const context = { signal: new AbortController().signal, sessionId: 'session', toolCallId: 'call-1', workspaceDir: root };
  const grep = await runtime.execute('grep', { tool_title: 'find flag', pattern: 'registered' }, context);
  assert.equal(grep.success, true, grep.output);
  assert.match(grep.output, /src\/app\.ts:1:/);

  const glob = await runtime.execute('glob', { tool_title: 'list sources', pattern: '**/*.ts' }, { ...context, toolCallId: 'call-2' });
  assert.equal(glob.success, true, glob.output);
  assert.match(glob.output, /src\/app\.ts/);

  const rejected = await runtime.execute('grep', { tool_title: 'bad', pattern: 'x', path: '../escape' }, { ...context, toolCallId: 'call-3' });
  assert.equal(rejected.success, false);
});
