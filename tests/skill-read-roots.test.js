'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PathSandbox } = require('../dist/main/security/PathSandbox');
const { FileTools } = require('../dist/main/tools/ToolExecutors');
const { ToolRuntime } = require('../dist/main/runtime/ToolRuntime');
const { AgentRuntime } = require('../dist/main/runtime/AgentRuntime');
const { SkillStore } = require('../dist/main/skills/SkillStore');

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-skill-read-roots-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const application = path.join(root, 'application');
  const skillsDir = path.join(application, 'skills');
  const skillDir = path.join(skillsDir, 'fixture-skill');
  const skillFile = path.join(skillDir, 'SKILL.md');
  const resource = path.join(skillDir, 'references', 'notes.txt');
  fs.mkdirSync(project);
  fs.mkdirSync(path.dirname(resource), { recursive: true });
  fs.writeFileSync(skillFile, '---\nname: fixture-skill\ndescription: Read the fixture skill.\n---\n# Fixture\nSKILL_READ_SENTINEL\n');
  fs.writeFileSync(resource, 'SKILL_RESOURCE_SENTINEL');
  fs.writeFileSync(path.join(project, 'local.txt'), 'PROJECT_SENTINEL');
  fs.writeFileSync(path.join(application, 'private.txt'), 'APPLICATION_PRIVATE_SENTINEL');
  return { root, project, application, skillsDir, skillDir, skillFile, resource };
}

function runtimeAt(f, extra = {}) {
  const reads = [];
  const runtime = new ToolRuntime({ workspaceDir: f.project, memoryDir: path.join(f.root, 'memory'),
    skillsDir: f.skillsDir, permissionMode: 'risk', ...extra });
  runtime.registerDefaults(file => reads.push(file));
  runtime.beginRun();
  let counter = 0;
  const run = (name, args) => runtime.execute(name, args, {
    signal: new AbortController().signal, sessionId: 'skill-read', toolCallId: `call-${++counter}`, workspaceDir: f.project,
  });
  return { runtime, run, reads };
}

function directoryLink(target, link) {
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

test('application skill documents are readable in plan, risk and ask project modes', async t => {
  const f = fixture(t);
  for (const permissionMode of ['plan', 'risk', 'ask']) {
    const { run, reads } = runtimeAt(f, { permissionMode,
      permissionResolver: async () => assert.fail('read-only skill access needs no approval'),
    });
    const result = await run('file_read', { path: f.skillFile });
    assert.equal(result.success, true, `${permissionMode}: ${result.output}`);
    assert.match(result.output, /SKILL_READ_SENTINEL/);
    assert.deepEqual(reads, [fs.realpathSync.native(f.skillFile)]);
    const resource = await run('file_read', { path: f.resource });
    assert.equal(resource.success, true, resource.output);
    assert.match(resource.output, /SKILL_RESOURCE_SENTINEL/);
    const stat = await run('file_stat', { path: f.skillFile });
    assert.equal(stat.success, true, stat.output);
    assert.equal(JSON.parse(stat.output).type, 'file');
    assert.equal((await run('file_read', { path: 'local.txt' })).success, true);
  }
});

test('skill grants never expand writes, edits, sibling reads or model-supplied policy', async t => {
  const f = fixture(t);
  const { run } = runtimeAt(f);
  const original = fs.readFileSync(f.skillFile, 'utf8');
  const denied = [
    ['file_write', { path: f.skillFile, content: 'overwrite' }],
    ['file_write', { path: path.join(f.skillDir, 'created', 'new.txt'), content: 'escape', create_dirs: true }],
    ['file_edit', { path: f.skillFile, old_string: 'SKILL_READ_SENTINEL', new_string: 'replaced' }],
    ['file_read', { path: path.join(f.application, 'private.txt') }],
    ['file_read', { path: path.join(f.skillsDir, '..', 'private.txt') }],
    ['file_read', { path: path.join(f.application, 'private.txt'), readOnlyRoots: [f.application] }],
  ];
  for (const [name, args] of denied) {
    const result = await run(name, args);
    assert.equal(result.success, false, `${name}: ${result.output}`);
    assert.doesNotMatch(result.output, /APPLICATION_PRIVATE_SENTINEL/);
  }
  assert.equal(fs.readFileSync(f.skillFile, 'utf8'), original);
  assert.equal(fs.existsSync(path.join(f.skillDir, 'created')), false);
  assert.equal((await run('file_write', { path: 'new.txt', content: 'project write' })).success, true);
  assert.equal((await run('file_edit', { path: 'new.txt', old_string: 'project', new_string: 'allowed' })).success, true);
  assert.equal(fs.readFileSync(path.join(f.project, 'new.txt'), 'utf8'), 'allowed write');
});

test('selected project roots stay explicit while skill roots remain read-only', async t => {
  const f = fixture(t);
  const selected = path.join(f.root, 'selected');
  fs.mkdirSync(selected);
  fs.writeFileSync(path.join(selected, 'allowed.txt'), 'SELECTED_SENTINEL');
  const { run } = runtimeAt(f, { pathMode: 'selected-roots', selectedRoots: [selected] });
  assert.equal((await run('file_read', { path: f.skillFile })).success, true);
  assert.equal((await run('file_read', { path: path.join(selected, 'allowed.txt') })).success, true);
  assert.equal((await run('file_read', { path: path.join(f.project, 'local.txt') })).success, false);
  assert.equal((await run('file_write', { path: path.join(selected, 'new.txt'), content: 'selected write' })).success, true);
  assert.equal((await run('file_write', { path: f.skillFile, content: 'forbidden' })).success, false);
});

test('direct FileTools enforce read-only roots even when their supplied policy says writable=false', async t => {
  const f = fixture(t);
  const files = new FileTools({ readOnlyRoots: [f.skillsDir], writable: false });
  assert.equal((await files.readFile(f.skillFile, f.project)).success, true);
  assert.equal((await files.stat(f.skillFile, f.project)).success, true);
  assert.equal((await files.writeFile(f.skillFile, 'forbidden', f.project)).success, false);
  assert.equal((await files.editFile(f.skillFile, 'SKILL_READ_SENTINEL', 'forbidden', f.project)).success, false);
  assert.match(fs.readFileSync(f.skillFile, 'utf8'), /SKILL_READ_SENTINEL/);
});

test('sync and async sandbox access require an explicit read operation for extra roots', async t => {
  const f = fixture(t);
  const sandbox = new PathSandbox();
  const policy = { workspaceDir: f.project, readOnlyRoots: [f.skillsDir] };
  const input = path.join(f.skillDir, '.', 'references', '..', 'SKILL.md');
  const read = { ...policy, writable: false };
  assert.deepEqual(await sandbox.resolve(input, read), sandbox.resolveSync(input, read));
  assert.equal(sandbox.resolveSync(input, read).path, fs.realpathSync.native(f.skillFile));
  for (const extra of [{}, { writable: true }]) {
    assert.throws(() => sandbox.resolveSync(input, { ...policy, ...extra }), error => error.code === 'PATH_OUTSIDE');
    await assert.rejects(sandbox.resolve(input, { ...policy, ...extra }), error => error.code === 'PATH_OUTSIDE');
  }
});

test('normalized configured roots allow aliases but reject symlink escape and root retargeting', async t => {
  const f = fixture(t);
  const alias = path.join(f.application, 'skill-alias');
  directoryLink(f.skillsDir, alias);
  const { run } = runtimeAt(f, { skillsDir: alias });
  const aliasedFile = path.join(alias, 'fixture-skill', 'SKILL.md');
  assert.equal((await run('file_read', { path: aliasedFile })).success, true);
  directoryLink(f.application, path.join(f.skillDir, 'escape'));
  assert.equal((await run('file_read', { path: path.join(f.skillDir, 'escape', 'private.txt') })).success, false);
  const moved = path.join(f.application, 'original-skills');
  fs.renameSync(f.skillsDir, moved);
  directoryLink(f.application, f.skillsDir);
  const retargeted = await run('file_read', { path: path.join(f.skillsDir, 'private.txt') });
  assert.equal(retargeted.success, false);
  assert.doesNotMatch(retargeted.output, /APPLICATION_PRIVATE_SENTINEL/);
});

test('internal application records stay blocked lexically and through aliases under skill roots', async t => {
  const f = fixture(t);
  const internal = path.join(f.skillsDir, '.iexa-config');
  fs.mkdirSync(internal);
  fs.writeFileSync(path.join(internal, 'secret.txt'), 'INTERNAL_SECRET_SENTINEL');
  directoryLink(internal, path.join(f.skillDir, 'internal-alias'));
  const { run } = runtimeAt(f);
  for (const target of [path.join(internal, 'secret.txt'), path.join(f.skillDir, 'internal-alias', 'secret.txt')]) {
    const result = await run('file_read', { path: target });
    assert.equal(result.success, false);
    assert.match(result.output, /Internal application paths/);
    assert.doesNotMatch(result.output, /INTERNAL_SECRET_SENTINEL/);
  }
  assert.throws(() => runtimeAt(f, { skillsDir: internal }), /Internal application paths/);
});

test('full permission and later downgrade preserve their existing project boundaries', async t => {
  const f = fixture(t);
  const { runtime, run } = runtimeAt(f, { permissionMode: 'full' });
  const target = path.join(f.application, 'private.txt');
  assert.equal((await run('file_read', { path: target })).success, true);
  assert.equal((await run('file_write', { path: target, content: 'full write' })).success, true);
  runtime.setPermissionMode('risk');
  assert.equal((await run('file_read', { path: target })).success, false);
  assert.equal((await run('file_read', { path: f.skillFile })).success, true);
  assert.equal((await run('file_write', { path: f.skillFile, content: 'forbidden' })).success, false);
});

test('real AgentRuntime skill assembly loads application skills in an external project', async t => {
  const f = fixture(t);
  const store = new SkillStore(f.application);
  const fragment = store.skillPromptFragment();
  assert.ok(fragment.includes(f.skillFile.replace(/\\/g, '/')));
  let received = false;
  const provider = { name: 'fixture', model: 'fixture', defaultMaxTokens: 1024,
    async *streamMessage(messages) {
      const result = messages.flatMap(message => message.parts).find(part => part.type === 'toolResult');
      if (!result) {
        yield { type: 'toolCallComplete', id: 'read-skill', name: 'file_read', args: { path: store.skillMdPath('fixture-skill') } };
        yield { type: 'done', stopReason: 'toolUse' };
      } else {
        assert.equal(result.isError, false, result.content);
        assert.match(result.content, /SKILL_READ_SENTINEL/);
        received = true;
        yield { type: 'textDelta', text: 'SKILL_LOADED' };
        yield { type: 'done', stopReason: 'endTurn' };
      }
    },
  };
  const runtime = new AgentRuntime({ sessionId: 'project-skill', provider, workspaceDir: f.project,
    memoryDir: path.join(f.root, 'memory'), memoryEnabled: false, permissionMode: 'risk', skillsDir: store.getSkillsDir(),
    skillFragment: fragment, onSkillRead: file => { const id = store.skillIdFromPath(file); if (id) store.recordUse(id); },
  });
  t.after(async () => { runtime.cancel(); await runtime.settleBackground(); });
  const noop = () => {};
  await runtime.run({ message: 'Read the fixture skill.', tools: runtime.toolDefinitions(), callbacks: {
    onTextDelta: noop, onThinkingDelta: noop, onToolCallStart: noop, onToolInputDelta: noop, onToolCallComplete: noop,
    onToolResult: (_id, result) => assert.equal(result.success, true, result.output),
    onUsage: noop, onContext: noop, onDone: noop, onError: error => assert.fail(error), onCancelled: () => assert.fail('cancelled'),
  } });
  assert.equal(received, true);
  assert.equal(store.get('fixture-skill').useCount, 1);
});
