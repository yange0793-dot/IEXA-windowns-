'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const iconv = require('iconv-lite');
const { PluginManager } = require('../dist/main/plugins/PluginManager');
const { SkillStore } = require('../dist/main/skills/SkillStore');
const { handleSkillRoute } = require('../dist/main/api/SkillRoutes');
const { ToolRuntime } = require('../dist/main/runtime/ToolRuntime');
const { WebSearch } = require('../dist/main/tools/ToolExecutors');
const { applyToolProtocols } = require('../dist/main/agent/ToolProtocols');

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const alive = pid => {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
};

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-tools-repair-')));
  const ownedPids = new Set();
  t.after(() => {
    for (const pid of ownedPids) {
      try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, ownedPids };
}

async function until(predicate, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= end) throw new Error('Fixture readiness deadline exceeded.');
    await delay(15);
  }
}

function pluginSource(root, id, tools, code) {
  const directory = path.join(root, `package-${id}`);
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'iexa-plugin.json'), JSON.stringify({
    id, name: id, version: '1.0.0', description: 'Isolated tools acceptance fixture', main: 'index.cjs',
    tools: tools.map(name => ({ name, description: name, parameters: {} })),
  }));
  fs.writeFileSync(path.join(directory, 'index.cjs'), code);
  return directory;
}

function runtimeAt(root, extra = {}) {
  const runtime = new ToolRuntime({
    workspaceDir: root, memoryDir: path.join(root, 'memory'), permissionMode: 'risk', ...extra,
  });
  runtime.registerDefaults();
  runtime.beginRun();
  let sequence = 0;
  return {
    runtime,
    run: (name, args) => runtime.execute(name, args, {
      signal: new AbortController().signal, sessionId: 'tools-repair',
      toolCallId: `tools-${++sequence}`, workspaceDir: root,
    }),
  };
}

async function skillApi(t, store) {
  let invalidations = 0;
  const server = http.createServer((req, res) => {
    void handleSkillRoute(req, res, new URL(req.url, 'http://localhost'), {
      skills: store, skillsChanged: () => { invalidations++; },
    }).catch(error => { res.writeHead(500); res.end(JSON.stringify({ error: error.message })); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return {
    invalidations: () => invalidations,
    async put(id, body) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/skills/${id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    },
  };
}

test('TOOLS-SKILL-EDIT: rejected saves preserve content, index and flags; valid saves remain editable after restart', async t => {
  const { root } = fixture(t);
  const store = new SkillStore(root);
  const original = '---\nname: repair-edit\ndescription: Original metadata\nversion: 1.2.3\n---\nOriginal body.\n';
  const skill = store.importFromContent(original, 'url');
  store.setEnabled(skill.id, false);
  store.setSystemPrompt(skill.id, true);
  store.recordUse(skill.id);
  const previous = structuredClone(store.get(skill.id));
  const indexPath = path.join(root, '.iexa-skills.json');
  const previousIndex = fs.readFileSync(indexPath);
  const api = await skillApi(t, store);

  for (const content of ['---\nname: repair-edit\nBody without closing separator.\n', '', 'bad\0content']) {
    const rejected = await api.put(skill.id, { content, enabled: true, systemPrompt: false });
    assert.equal(rejected.status, 400, JSON.stringify(rejected));
    assert.ok(rejected.body.error);
    assert.equal(fs.readFileSync(skill.skillPath, 'utf8'), original);
    assert.deepEqual(fs.readFileSync(indexPath), previousIndex);
    assert.deepEqual(store.get(skill.id), previous);
    assert.equal(api.invalidations(), 0);
  }

  const content = '---\nname: edited-name\ndescription: Edited metadata\nversion: 2.0.0\n---\nREPAIRED_SKILL_BODY\n';
  const saved = await api.put(skill.id, { content });
  assert.equal(saved.status, 200, JSON.stringify(saved));
  assert.equal(saved.body.skill.id, skill.id);
  assert.equal(saved.body.skill.name, 'edited-name');
  assert.equal(saved.body.skill.version, '2.0.0');
  assert.equal(saved.body.skill.description, 'Edited metadata');
  for (const key of ['enabled', 'systemPrompt', 'source', 'useCount', 'installedAt']) {
    assert.equal(saved.body.skill[key], previous[key], key);
  }
  assert.equal(fs.readFileSync(skill.skillPath, 'utf8'), content);
  assert.match(saved.body.skill.body, /REPAIRED_SKILL_BODY/);
  assert.equal(api.invalidations(), 1);
  const restarted = new SkillStore(root);
  assert.deepEqual(restarted.get(skill.id), store.get(skill.id));
  const toggled = await api.put(skill.id, { enabled: true, systemPrompt: false });
  assert.equal(toggled.status, 200);
  assert.equal(toggled.body.skill.enabled, true);
  assert.equal(toggled.body.skill.systemPrompt, false);
  assert.equal(api.invalidations(), 2);
  assert.equal(fs.readFileSync(skill.skillPath, 'utf8'), content);
  for (const body of [{ content }, { enabled: true }]) {
    const missing = await api.put('does-not-exist', body);
    assert.equal(missing.status, 404, JSON.stringify(missing));
  }
  assert.equal(api.invalidations(), 2);
});

test('TOOLS-SKILL-EDIT: a failed index replacement rolls back the document and keeps the cached skill', async t => {
  const { root } = fixture(t);
  const store = new SkillStore(root);
  const original = '---\nname: transactional-edit\n---\nOriginal body.\n';
  const skill = store.importFromContent(original);
  const previous = structuredClone(skill);
  const indexPath = path.join(root, '.iexa-skills.json');
  const previousIndex = fs.readFileSync(indexPath);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === indexPath) throw Object.assign(new Error('Fixture index replacement denied.'), { code: 'EACCES' });
    return rename(from, to);
  });
  const api = await skillApi(t, store);
  const rejected = await api.put(skill.id, { content: '---\nname: renamed\n---\nChanged body.\n', enabled: false });
  assert.equal(rejected.status, 400);
  assert.match(rejected.body.error, /index replacement denied/);
  assert.equal(fs.readFileSync(skill.skillPath, 'utf8'), original);
  assert.deepEqual(fs.readFileSync(indexPath), previousIndex);
  assert.deepEqual(store.get(skill.id), previous);
  assert.equal(api.invalidations(), 0);
  assert.deepEqual(fs.readdirSync(skill.dirPath), ['SKILL.md']);
});

test('TOOLS-PLUGIN-NAME: legal long names and normalized plugin IDs each dispatch their own handler', async t => {
  const { root } = fixture(t);
  const manager = new PluginManager(root);
  const toolNames = ['a'.repeat(39) + 'x', 'a'.repeat(39) + 'y', 'run'];
  const ids = ['repair-long-plugin-identifier', 'repair_long_plugin_identifier'];
  for (const id of ids) {
    const handlers = toolNames.map(name => `${JSON.stringify(name)}: () => ${JSON.stringify(`${id}:${name}`)}`).join(',');
    const directory = pluginSource(root, id, toolNames, `module.exports.tools = {${handlers}};`);
    const manifestPath = path.join(directory, 'iexa-plugin.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.protocols = 'protocols.json';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    fs.writeFileSync(path.join(directory, 'protocols.json'), JSON.stringify(Object.fromEntries(
      toolNames.map(name => [name, `LOCAL_TOOL_PROTOCOL:${name}`]),
    )));
    manager.install(directory);
  }
  const bindings = manager.bindings();
  assert.equal(bindings.length, 6);
  assert.equal(new Set(bindings.map(binding => binding.definition.name)).size, 6);
  assert.deepEqual(new PluginManager(root).bindings(), bindings);
  const decorated = applyToolProtocols(bindings.map(binding => binding.definition), manager.toolProtocols());
  bindings.forEach((binding, index) => {
    assert.ok(decorated[index].description.includes(`LOCAL_TOOL_PROTOCOL:${binding.localName}`), decorated[index].description);
  });
  const { runtime, run } = runtimeAt(root, { permissionMode: 'full' });
  for (const binding of bindings) {
    assert.match(binding.definition.name, /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);
    runtime.registerDynamicTool(binding.definition, (args, context) =>
      manager.invoke(binding.pluginId, binding.localName, args, context.signal));
  }
  for (const binding of bindings) {
    const result = await run(binding.definition.name, {});
    assert.equal(result.success, true, result.output);
    assert.equal(result.output, `${binding.pluginId}:${binding.localName}`);
  }
});

test('TOOLS-PLUGIN-LOG: initialization, dependency and raw stdout logs leave the structured result intact', async t => {
  const { root } = fixture(t);
  const manager = new PluginManager(root);
  const directory = pluginSource(root, 'repair-init-log', ['run'], `
    console.log('PLUGIN_INITIALIZED');
    console.info('PLUGIN_INFO');
    require('./dependency.cjs');
    process.stdout.write('raw stdout before result\\n');
    module.exports.tools = { run: (_args, context) => {
      require('fs').writeFileSync(require('path').join(context.workspaceDir, 'handler-ran'), 'done');
      process.stdout.write(JSON.stringify({output: 'DECOY', success: false}));
      return { output: 'EXPECTED_RESULT', success: true, metadata: { fixture: 1 },
        ui: { version: 1, title: 'Result', fields: [{ label: 'Value', value: 'kept' }] } };
    }};
  `);
  fs.writeFileSync(path.join(directory, 'dependency.cjs'), "console.debug('DEPENDENCY_INITIALIZED');");
  manager.install(directory);
  const result = await manager.invoke('repair-init-log', 'run', {});
  assert.equal(fs.readFileSync(path.join(root, 'handler-ran'), 'utf8'), 'done');
  assert.equal(result.success, true, result.output);
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, 'EXPECTED_RESULT');
  assert.equal(result.metadata.fixture, 1);
  assert.equal(result.pluginUI.pluginId, 'repair-init-log');
  assert.equal(result.pluginUI.card.fields[0].value, 'kept');
});

test('TOOLS-PLUGIN-LOG: a logged initialization failure is returned as a framed failure', async t => {
  const { root } = fixture(t);
  const manager = new PluginManager(root);
  manager.install(pluginSource(root, 'repair-init-error', ['run'], `
    console.log('INITIALIZING');
    throw new Error('EXPECTED_INIT_FAILURE');
  `));
  const result = await manager.invoke('repair-init-error', 'run', {});
  assert.equal(result.success, false);
  assert.equal(result.exitCode, 1);
  assert.match(result.output, /EXPECTED_INIT_FAILURE/);
  assert.doesNotMatch(result.output, /INITIALIZING|"success"/);
});

async function treeFixture(t, markerDelay = 900) {
  const f = fixture(t);
  const manager = new PluginManager(f.root);
  const descendant = `
    const fs = require('fs'), path = require('path'), root = process.argv[1];
    process.on('SIGTERM', () => {});
    fs.writeFileSync(path.join(root, 'descendant-ready'), String(process.pid));
    setTimeout(() => fs.writeFileSync(path.join(root, 'late-child-write'), 'LATE_CHILD_WRITE'), ${markerDelay});
    setInterval(() => {}, 1000);
  `;
  manager.install(pluginSource(f.root, 'repair-process-tree', ['run'], `
    module.exports.tools = { run: async (_args, context) => {
      const fs = require('fs'), path = require('path');
      const child = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}, context.workspaceDir], {stdio:'ignore'});
      child.unref();
      fs.writeFileSync(path.join(context.workspaceDir, 'runner-ready'), JSON.stringify({parent:process.pid, child:child.pid}));
      return new Promise(resolve => setTimeout(() => resolve('parent finished'), 60000));
    }};
  `));
  const controller = new AbortController();
  const pending = manager.invoke('repair-process-tree', 'run', {}, controller.signal);
  t.after(async () => { controller.abort(); await pending; });
  await until(() => fs.existsSync(path.join(f.root, 'runner-ready')) && fs.existsSync(path.join(f.root, 'descendant-ready')));
  const pids = JSON.parse(fs.readFileSync(path.join(f.root, 'runner-ready'), 'utf8'));
  f.ownedPids.add(pids.parent);
  f.ownedPids.add(pids.child);
  assert.equal(Number(fs.readFileSync(path.join(f.root, 'descendant-ready'), 'utf8')), pids.child);
  return { ...f, manager, controller, pending, pids };
}

for (const mode of ['signal', 'disable']) {
  test(`TOOLS-PLUGIN-CANCEL: ${mode} waits for a SIGTERM-ignoring descendant after the runner closes`, { timeout: 12000 }, async t => {
    const f = await treeFixture(t);
    if (mode === 'signal') f.controller.abort();
    else f.manager.setEnabled('repair-process-tree', false);
    const result = await f.pending;
    assert.equal(result.success, false, result.output);
    assert.equal(result.cancelled, true, result.output);
    assert.notEqual(result.metadata?.cleanupFailed, true, result.output);
    assert.equal(alive(f.pids.parent), false, 'runner must be gone when cancellation returns');
    assert.equal(alive(f.pids.child), false, 'descendant must be gone when cancellation returns');
    await delay(1050);
    assert.equal(fs.existsSync(path.join(f.root, 'late-child-write')), false);
  });
}

test('TOOLS-PLUGIN-CANCEL: the real 30-second deadline also awaits tree termination', { timeout: 38000 }, async t => {
  const f = await treeFixture(t, 31000);
  const result = await f.pending;
  assert.equal(result.success, false, result.output);
  assert.equal(result.timedOut, true, result.output);
  assert.notEqual(result.cancelled, true);
  assert.notEqual(result.metadata?.cleanupFailed, true, result.output);
  assert.equal(alive(f.pids.parent), false);
  assert.equal(alive(f.pids.child), false);
  await delay(1200);
  assert.equal(fs.existsSync(path.join(f.root, 'late-child-write')), false);
});

test('TOOLS-PLUGIN-CANCEL: an already-aborted invocation never starts the handler', async t => {
  const { root } = fixture(t);
  const manager = new PluginManager(root);
  manager.install(pluginSource(root, 'repair-preabort', ['run'], `
    module.exports.tools = {run: (_args, context) => require('fs').writeFileSync(require('path').join(context.workspaceDir, 'ran'), 'bad')};
  `));
  const controller = new AbortController();
  controller.abort();
  const result = await manager.invoke('repair-preabort', 'run', {}, controller.signal);
  assert.equal(result.success, false);
  assert.equal(result.cancelled, true);
  assert.equal(fs.existsSync(path.join(root, 'ran')), false);
});

test('TOOLS-SKILL-SEARCH: approved read-only roots support grep/glob with ignores while writes and sibling access stay blocked', async t => {
  const { root } = fixture(t);
  const project = path.join(root, 'project');
  const application = path.join(root, 'application');
  const skills = path.join(application, 'skills');
  const skillDirectory = path.join(skills, 'fixture');
  fs.mkdirSync(project);
  fs.mkdirSync(path.join(skillDirectory, 'references'), { recursive: true });
  const document = path.join(skillDirectory, 'SKILL.md');
  const resource = path.join(skillDirectory, 'references', 'notes.txt');
  fs.writeFileSync(document, 'SKILL_SEARCH_SENTINEL\n');
  fs.writeFileSync(resource, 'SKILL_SEARCH_SENTINEL\n');
  fs.writeFileSync(path.join(skills, '.gitignore'), 'ignored.txt\n');
  fs.writeFileSync(path.join(skills, 'ignored.txt'), 'SKILL_SEARCH_SENTINEL\n');
  fs.writeFileSync(path.join(application, 'private.txt'), 'PRIVATE_SENTINEL');
  fs.symlinkSync(application, path.join(skillDirectory, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const mode of ['plan', 'risk', 'ask']) {
    let approvals = 0;
    const { run } = runtimeAt(project, {
      skillsDir: skills, permissionMode: mode,
      permissionResolver: async () => { approvals++; return 'allow_once'; },
    });
    const read = await run('file_read', { path: document });
    assert.equal(read.success, true, read.output);
    const grep = await run('grep', { path: skills, pattern: 'SKILL_SEARCH_SENTINEL' });
    const glob = await run('glob', { path: skills, pattern: '**/*.{md,txt}' });
    assert.equal(grep.success, true, `${mode}: ${grep.output}`);
    assert.equal(glob.success, true, `${mode}: ${glob.output}`);
    assert.ok(grep.output.includes(`${document}:1:`), grep.output);
    assert.ok(grep.output.includes(`${resource}:1:`), grep.output);
    assert.ok(glob.output.split('\n').includes(document), glob.output);
    assert.ok(glob.output.split('\n').includes(resource), glob.output);
    assert.doesNotMatch(grep.output + glob.output, /ignored\.txt|private\.txt|escape/);
    for (const operation of ['grep', 'glob']) {
      const outside = await run(operation, { path: application, pattern: operation === 'grep' ? 'PRIVATE_SENTINEL' : '**/*.txt' });
      assert.equal(outside.success, false, outside.output);
      const escaped = await run(operation, { path: path.join(skillDirectory, 'escape'), pattern: 'private' });
      assert.equal(escaped.success, false, escaped.output);
    }
    for (const [name, args] of [
      ['file_write', { path: document, content: 'forbidden' }],
      ['file_edit', { path: document, old_string: 'SKILL_SEARCH_SENTINEL', new_string: 'forbidden' }],
    ]) assert.equal((await run(name, args)).success, false, `${mode}: ${name}`);
    assert.equal(fs.readFileSync(document, 'utf8'), 'SKILL_SEARCH_SENTINEL\n');
    if (mode === 'ask') assert.ok(approvals >= 2, 'search approval still applies in ask mode');
  }
});

test('TOOLS-SEARCH-ENCODING: UTF-16 LE/BE, UTF-8 BOM and GB18030 search the same text and line as file_read', async t => {
  const { root } = fixture(t);
  const { run } = runtimeAt(root);
  const text = 'First line\r\nENCODING_SENTINEL \u4e2d\u6587\r\nLast line\r\n';
  for (const [name, encoding, bom] of [
    ['utf16le', 'utf16le', [0xff, 0xfe]], ['utf16be', 'utf16be', [0xfe, 0xff]],
    ['utf8bom', 'utf8', [0xef, 0xbb, 0xbf]], ['utf8', 'utf8', []], ['gb18030', 'gb18030', []],
  ]) {
    fs.writeFileSync(path.join(root, `${name}.txt`), Buffer.concat([Buffer.from(bom), iconv.encode(text, encoding)]));
    const read = await run('file_read', { path: `${name}.txt` });
    const grep = await run('grep', { path: `${name}.txt`, pattern: 'ENCODING_SENTINEL \u4e2d\u6587', fixed_strings: true, context_lines: 1 });
    assert.equal(read.success, true, read.output);
    assert.match(read.output, /ENCODING_SENTINEL \u4e2d\u6587/);
    assert.equal(grep.success, true, grep.output);
    assert.ok(grep.output.includes(`${name}.txt:2: ENCODING_SENTINEL \u4e2d\u6587`), grep.output);
    assert.ok(grep.output.includes(`${name}.txt-1- First line`), grep.output);
    assert.equal(grep.metadata.truncated, false);
    assert.equal(grep.metadata.skippedFiles, 0);
  }
  const all = await run('grep', { pattern: 'encoding_sentinel', ignore_case: true, glob: '*.txt' });
  assert.equal(all.success, true, all.output);
  assert.match(all.output, /5 match\(es\) in 5 file\(s\)/);
  const noMatch = await run('grep', { path: 'utf16le.txt', pattern: 'ABSENT_SENTINEL' });
  assert.match(noMatch.output, /No matches.*1 files scanned/);
  fs.writeFileSync(path.join(root, 'binary.dat'), Buffer.from('hidden\0binary'));
  const skipped = await run('grep', { path: 'binary.dat', pattern: 'hidden' });
  assert.match(skipped.output, /0 files scanned, 1 binary\/oversized skipped/);
  assert.equal(skipped.metadata.skippedFiles, 1);
});

test('TOOLS-WEB-RECENCY: every successful direct provider and fallback carries the requested bounded date window', async t => {
  const now = Date.UTC(2026, 11, 7, 13);
  t.mock.method(Date, 'now', () => now);
  const dayMs = 86400000;
  const today = Math.floor(now / dayMs);
  const date = day => new Date(day * dayMs).toISOString().slice(0, 10);
  const pages = [
    '<a href="https://docs.example.org/source">Google result</a>',
    '<rss><channel><item><title>RSS result</title><link>https://docs.example.org/source</link><description>RSS snippet</description></item></channel></rss>',
    '<li class="b_algo"><h2><a href="https://docs.example.org/source">Bing result</a></h2><p>Bing snippet</p></li>',
    '<a class="result__a" href="https://docs.example.org/source">Duck result</a><a class="result__snippet">Duck snippet</a>',
  ];
  for (const requestedDays of [1, 7, 14, 30, 3650, 3651, 0.2]) {
    const days = Math.min(3650, Math.max(1, Math.floor(requestedDays)));
    const supported = days === 1 || days === 7 ? [0, 2, 3] : [0, 2];
    for (const successIndex of supported) {
      const calls = [];
      const search = new WebSearch({ async fetch(input) {
        const endpoint = new URL(input);
        const index = endpoint.hostname.includes('google') ? 0 : endpoint.hostname.includes('duckduckgo') ? 3
          : endpoint.searchParams.get('format') === 'rss' ? 1 : 2;
        calls.push(endpoint);
        return { url: input, status: index === successIndex ? 200 : 503, statusText: 'Fixture',
          headers: { 'content-type': 'text/html' }, body: Buffer.from(pages[index]) };
      } });
      const result = await search.search('fresh fixture', 3, requestedDays);
      assert.equal(result.success, true, result.output);
      assert.equal(calls.length, supported.indexOf(successIndex) + 1);
      for (const endpoint of calls) {
        assert.notEqual(endpoint.searchParams.get('format'), 'rss', 'unsupported RSS must not serve dated queries');
        if (endpoint.hostname.includes('google')) {
          assert.equal(endpoint.searchParams.get('q'), `fresh fixture after:${date(today - days)} before:2026-12-08`);
        } else if (endpoint.hostname.includes('bing')) {
          assert.equal(endpoint.searchParams.get('filters'), `ex1:"ez5_${today - days}_${today}"`);
          assert.equal(endpoint.searchParams.get('q'), 'fresh fixture');
        } else {
          assert.equal(endpoint.searchParams.get('df'), days === 1 ? 'd' : 'w');
          assert.equal(endpoint.searchParams.get('q'), 'fresh fixture');
        }
      }
      assert.equal(result.metadata.recencyDays, days);
      assert.deepEqual(result.metadata.dateRange, { from: date(today - days), to: '2026-12-07' });
      assert.equal(result.metadata.results[0].url, 'https://docs.example.org/source');
    }
  }
  const unsupported = [];
  const noDatedResults = await new WebSearch({ async fetch(url) {
    unsupported.push(new URL(url));
    return { url, status: 503, headers: {}, body: Buffer.alloc(0) };
  } }).search('fresh fixture', 3, 14);
  assert.equal(noDatedResults.success, false);
  assert.deepEqual(unsupported.map(url => url.hostname), ['www.google.com', 'www.bing.com']);
  assert.match(noDatedResults.output, /RSS/);
  assert.match(noDatedResults.output, /duckduckgo/);
  for (const requestedDays of [undefined, 0, -1, NaN, Infinity]) {
    const calls = [];
    const result = await new WebSearch({ async fetch(url) {
      calls.push(new URL(url));
      return { url, status: 200, headers: {}, body: Buffer.from(pages[0]) };
    } }).search('unbounded fixture', 3, requestedDays);
    assert.equal(result.success, true, result.output);
    assert.equal(calls[0].searchParams.get('q'), 'unbounded fixture');
    assert.equal(result.metadata.recencyDays, undefined);
  }
  for (let successIndex = 0; successIndex < pages.length; successIndex++) {
    const calls = [];
    const result = await new WebSearch({ async fetch(url) {
      const index = calls.length;
      calls.push(new URL(url));
      return { url, status: index === successIndex ? 200 : 503, headers: {}, body: Buffer.from(pages[index]) };
    } }).search('unbounded fixture');
    assert.equal(result.success, true, result.output);
    assert.equal(calls.length, successIndex + 1);
    for (const endpoint of calls) {
      assert.equal(endpoint.searchParams.get('q'), 'unbounded fixture');
      assert.equal(endpoint.searchParams.get('df'), null);
      assert.equal(endpoint.searchParams.get('filters'), null);
    }
  }
});
