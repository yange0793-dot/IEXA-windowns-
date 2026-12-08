'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

const sourceModules = new Map();
function loadSource(filename) {
  filename = path.resolve(__dirname, '..', filename);
  if (sourceModules.has(filename)) return sourceModules.get(filename).exports;
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  sourceModules.set(filename, loaded);
  loaded.require = id => {
    if (id.startsWith('.')) {
      const target = path.resolve(path.dirname(filename), id);
      if (fs.existsSync(target + '.ts')) return loadSource(target + '.ts');
    }
    return Module.prototype.require.call(loaded, id);
  };
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    reportDiagnostics: true,
  });
  assert.equal((compiled.diagnostics || []).filter(item => item.category === ts.DiagnosticCategory.Error).length, 0);
  loaded._compile(compiled.outputText, filename);
  return loaded.exports;
}

const { AgentRuntime } = loadSource('src/main/runtime/AgentRuntime.ts');
const { SubAgentManager } = loadSource('src/main/runtime/SubAgentManager.ts');

test('a child with no main profile persists an empty identity and rejects a newly selected profile', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-subagent-profile-'));
  const calls = [];
  const provider = {
    name: 'profile-fixture',
    model: 'same-model',
    defaultMaxTokens: 1024,
    async *streamMessage() {
      calls.push('stream');
      yield { type: 'textDelta', text: 'completed on saved route' };
      yield { type: 'done', stopReason: 'endTurn' };
    },
  };
  const runtimes = [];
  async function createRuntime(profileId, profileName) {
    const runtime = new AgentRuntime({
      sessionId: 'profile-root',
      provider,
      profileId,
      profileName,
      workspaceDir: directory,
      memoryDir: path.join(directory, 'memory'),
      memoryEnabled: false,
      subAgentDir: path.join(directory, 'agents'),
    });
    runtimes.push(runtime);
    await runtime.initialize();
    return runtime;
  }
  t.after(async () => {
    for (const runtime of runtimes) runtime.cancel();
    for (const runtime of runtimes) await runtime.settleBackground();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const original = await createRuntime(undefined, 'Unassigned profile');
  const originalManager = original.getSubAgents();
  const created = originalManager.spawn('profile-root', 'save the inherited route');
  await original.settleBackground();
  assert.equal(originalManager.detail(created.id).status, 'completed');
  assert.equal(originalManager.detail(created.id).profileId, '');
  const archive = JSON.parse(fs.readFileSync(
    SubAgentManager.storePath(path.join(directory, 'agents'), 'profile-root'),
    'utf8',
  ));
  assert.equal(archive.agents[0].profileId, '');
  await originalManager.close('profile-root', created.id);
  assert.equal(calls.length, 1);

  const replacement = await createRuntime('selected-profile', 'Selected profile');
  const manager = replacement.getSubAgents();
  assert.equal(manager.resume('profile-root', created.id).status, 'idle');
  manager.send('profile-root', created.id, 'must not change profiles silently');
  await replacement.settleBackground();

  const failed = manager.detail(created.id);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /子代理原接入配置与当前选择不同/);
  assert.equal(failed.profileId, '', 'the archived route identity stays unchanged');
  assert.deepEqual(failed.pendingInputs, []);
  assert.equal(calls.length, 1, 'the replacement profile must receive no request');
});
