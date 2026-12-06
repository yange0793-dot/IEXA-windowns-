'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { SkillStore } = require('../dist/main/skills/SkillStore');
const { SessionManager } = require('../dist/main/session/SessionManager');
const { JsonStore } = require('../dist/main/persistence/JsonStore');
const { HttpError } = require('../dist/main/api/HttpServer');

const filename = path.join(__dirname, '../src/main/server.ts');
const source = fs.readFileSync(filename, 'utf8');
const tree = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
assert.equal(tree.parseDiagnostics.length, 0, 'the current server source must parse');

function declaration(name) {
  const statement = tree.statements.find(node =>
    (ts.isFunctionDeclaration(node) && node.name?.text === name)
    || (ts.isVariableStatement(node) && node.declarationList.declarations.some(item =>
      ts.isIdentifier(item.name) && item.name.text === name)));
  assert.ok(statement, `missing server declaration ${name}`);
  return statement.getText(tree);
}

function load(names, bindings) {
  const context = vm.createContext(bindings);
  const compiled = ts.transpileModule(names.map(declaration).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  vm.runInContext(compiled, context, { filename: 'server-activation-fixture.js' });
  return context;
}

function directory(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-server-activation-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function skillDocument(name, body) {
  return `---\nname: ${name}\ndescription: Offline activation fixture\nversion: 1.0.0\n---\n\n${body}\n`;
}

function skillFixture(t) {
  const root = directory(t);
  const skillStore = new SkillStore(root);
  skillStore.importFromContent(skillDocument('seed-skill', 'SEED_BODY'));
  const trusted = skillStore.importFromContent(skillDocument('trusted-skill', 'TRUSTED_BODY_BEFORE'));
  skillStore.setSystemPrompt(trusted.id, true);
  const profile = { id: 'fixture', provider: 'custom', model: 'offline', apiKey: 'fixture-only' };
  const sessions = ['active', 'idle', 'descendants'].map(id => ({ id, modelBinding: { profileId: profile.id } }));
  const runtimes = [];
  class RuntimeFixture {
    constructor(config) { this.config = config; this.background = false; runtimes.push(this); }
    registerDynamicTool() {}
    hasBackgroundWork() { return this.background; }
    isNaturalChat() { return this.config.naturalChat; }
    workspaceRoot() { return this.config.workspaceDir; }
    cancel() { assert.fail('skill refresh must not cancel a live runtime'); }
  }
  const context = load([
    'invalidateAgentForNextTurn', 'invalidateAllAgentsForNextTurn',
    'finishPendingAgentInvalidation', 'getOrCreateAgent',
  ], {
    path, HttpError, skillStore, AgentRuntime: RuntimeFixture,
    console: { log() {} },
    WORKSPACE_DIR: root, MEMORY_DIR: path.join(root, '.iexa-memory'),
    NATURE_MEMORY_DIR: path.join(root, '.iexa-nature-memory'), TRACES_DIR: path.join(root, 'traces'),
    agentCache: new Map(), agentRouteSignatures: new WeakMap(),
    runningSessionIds: new Set(), pendingAgentInvalidation: new Set(),
    loadSettings: () => ({ profiles: [profile] }),
    loadSessionStore: () => ({ sessions }), loadSessionStoreStrict: () => ({ sessions }),
    profileForSession: () => profile, sessionProjectRoot: () => null,
    profileSupportsFastMode: () => false, profileLikelySupportsVision: () => false,
    getThinkingLevel: () => 'medium', getPermissionMode: () => 'risk', clampThinkingLevel: value => value,
    getContextCompactionLimit: () => undefined, getContextCompactionThreshold: () => 0.8,
    effectiveContextWindow: () => 128000, DEFAULT_COMPACTION_THRESHOLD_RATIO: 0.8,
    refreshSessionContextUsage() {},
    ProviderFactory: { create: () => ({
      name: 'fixture', model: 'offline',
      streamMessage() { assert.fail('activation checks must never call a model'); },
    }) },
    pluginManager: { systemPromptFragment: () => ({ text: '' }), toolProtocols: () => [] },
    soulStore: { load: () => ({ metadata: {}, body: '' }) },
    shellSessions: {}, jobBridge: {}, goalStore: {}, botStore: {}, taskScheduler: {},
    appSettingsToolDefinition: { name: 'app_settings' },
  });
  return { root, trusted, context, runtimes };
}

test('server skill writes refresh idle and deferred runtimes before their next turn', t => {
  const { root, context, runtimes } = skillFixture(t);
  const active = context.getOrCreateAgent('active', false);
  const idle = context.getOrCreateAgent('idle', false);
  const descendants = context.getOrCreateAgent('descendants', false);
  assert.equal(context.getOrCreateAgent('idle', false), idle, 'the fixture must first exercise a cache hit');
  context.runningSessionIds.add('active');
  descendants.background = true;

  const written = path.join(root, 'skills', 'new-skill', 'SKILL.md');
  fs.mkdirSync(path.dirname(written));
  fs.writeFileSync(written, skillDocument('new-skill', 'NEW_SKILL_BODY'));
  assert.ok(!active.config.skillFragment.includes('new-skill'));
  active.config.onSkillWrite(written);

  assert.equal(context.agentCache.has('idle'), false, 'idle cached catalogs must be discarded');
  assert.equal(context.agentCache.get('active'), active, 'the current turn must remain alive');
  assert.equal(context.agentCache.get('descendants'), descendants, 'live descendants must remain alive');
  assert.equal(context.pendingAgentInvalidation.has('active'), true);
  assert.equal(context.pendingAgentInvalidation.has('descendants'), true);
  assert.throws(() => context.getOrCreateAgent('descendants', false), error => error.status === 409);
  assert.ok(!active.config.skillFragment.includes('new-skill'), 'a live turn keeps its original envelope');

  const nextIdle = context.getOrCreateAgent('idle', false);
  assert.notEqual(nextIdle, idle);
  assert.ok(nextIdle.config.skillFragment.includes('new-skill'));
  assert.ok(nextIdle.config.skillFragment.includes(written.replace(/\\/g, '/')));
  context.runningSessionIds.delete('active');
  descendants.background = false;
  for (const [id, previous] of [['active', active], ['descendants', descendants]]) {
    context.finishPendingAgentInvalidation(id);
    const next = context.getOrCreateAgent(id, false);
    assert.notEqual(next, previous);
    assert.ok(next.config.skillFragment.includes('new-skill'));
    assert.equal(context.pendingAgentInvalidation.has(id), false);
  }
  assert.equal(runtimes.length, 6);
});

test('server skill edits replace trusted prompt bodies and ordinary file writes retain the cache', t => {
  const { root, trusted, context } = skillFixture(t);
  const before = context.getOrCreateAgent('idle', false);
  assert.ok(before.config.systemSkillFragment.includes('TRUSTED_BODY_BEFORE'));
  before.config.onSkillWrite(path.join(root, 'skills', 'notes.txt'));
  assert.equal(context.getOrCreateAgent('idle', false), before);

  fs.writeFileSync(trusted.skillPath, skillDocument(trusted.name, 'TRUSTED_BODY_AFTER'));
  before.config.onSkillWrite(trusted.skillPath);
  const after = context.getOrCreateAgent('idle', false);
  assert.notEqual(after, before);
  assert.ok(after.config.systemSkillFragment.includes('TRUSTED_BODY_AFTER'));
  assert.ok(!after.config.systemSkillFragment.includes('TRUSTED_BODY_BEFORE'));
});

async function jobFixture(t) {
  const root = directory(t);
  const sessions = path.join(root, 'sessions');
  fs.mkdirSync(sessions);
  const store = new SessionManager(sessions);
  const now = Date.now();
  const outputs = {
    a: 'A_HEAD\n' + 'saved alpha evidence\n'.repeat(4000) + 'A_TAIL',
    b: 'B_HEAD\n' + 'saved beta evidence\n'.repeat(4000) + 'B_TAIL',
  };
  const jobs = [
    { id: 'job-a', sessionId: 'session-a', toolId: 'same-call', toolName: 'file_read', outputPreview: outputs.a.slice(0, 320) },
    { id: 'job-b', sessionId: 'session-b', toolId: 'same-call', toolName: 'file_read', outputPreview: outputs.b.slice(0, 320) },
    { id: 'job-missing', sessionId: 'session-a', toolId: 'not-saved', toolName: 'file_read', outputPreview: 'preview is not the full record' },
    { id: 'job-empty', sessionId: 'session-a', toolId: 'empty-output', toolName: 'file_read' },
    { id: 'job-failed', sessionId: 'session-a', toolId: 'failed-output', toolName: 'shell_execute' },
  ].map(job => ({ ...job, kind: 'tool', title: 'Saved fixture', status: 'completed',
    createdAt: now, finishedAt: now, success: true }));
  const jobsFile = path.join(root, '.iexa-jobs.json');
  new JsonStore(jobsFile, () => []).saveSync(jobs);
  await store.save('session-a', [{ role: 'assistant', content: 'answer', timestamp: now, toolCalls: [
    { id: 'same-call', name: 'shell_execute', args: {}, result: { success: true, output: 'wrong tool name' } },
    { id: 'same-call', name: 'file_read', args: {}, result: { success: true, output: outputs.a } },
    { id: 'empty-output', name: 'file_read', args: {}, result: { success: true, output: '' } },
    { id: 'failed-output', name: 'shell_execute', args: {}, result: { success: false, output: 'saved failure details' } },
  ] }]);
  await store.save('session-b', [{ role: 'assistant', content: 'other answer', timestamp: now, toolCalls: [
    { id: 'same-call', name: 'file_read', args: {}, result: { success: true, output: outputs.b } },
  ] }]);

  function open() {
    const reads = [];
    const reader = new SessionManager(sessions);
    const context = load([
      'jobsCache', 'JOB_RETENTION_MS', 'JOB_RETENTION_PER_SESSION', 'JOB_RETENTION_TOTAL', 'LIVE_JOB_STATUSES',
      'pruneJobs', 'loadJobs', 'loadMessages', 'normalizeLegacyUsage', 'jobSummary',
      'JOB_OUTPUT_MAX_ENTRIES', 'JOB_OUTPUT_MAX_BYTES', 'JOB_OUTPUT_MAX_CHARS',
      'jobOutputs', 'jobOutputBytes', 'rememberJobOutput', 'jobBridge',
    ], {
      JsonStore, Buffer, JOBS_FILE: jobsFile,
      messageStore: { loadSync(id) { reads.push(id); return reader.loadSync(id); } },
    });
    return { context, reads, bridge: vm.runInContext('jobBridge', context),
      cache: vm.runInContext('jobOutputs', context) };
  }
  return { open, outputs };
}

test('server job output recovers complete persisted results after cache eviction and restart', async t => {
  const { open, outputs } = await jobFixture(t);
  const warm = open();
  warm.context.rememberJobOutput('same-call', 'session-a', 'file_read', outputs.a, true);
  assert.equal(warm.bridge.output('session-a', 'job-a').output, outputs.a);
  assert.deepEqual(warm.reads, [], 'the warm cache still avoids disk reads');
  warm.cache.clear();
  const recovered = warm.bridge.output('session-a', 'job-a');
  assert.equal(recovered.recorded, true);
  assert.equal(recovered.output, outputs.a);
  assert.ok(recovered.output.length > 320);
  assert.ok(recovered.job.preview.length <= 240);

  const restarted = open();
  assert.equal(restarted.cache.size, 0);
  assert.ok(restarted.bridge.list('session-a', 20).some(job => job.id === 'job-a'));
  const restored = restarted.bridge.output('session-a', 'same-call');
  assert.equal(restored.recorded, true);
  assert.equal(restored.output, outputs.a);
  assert.deepEqual(restarted.reads, ['session-a']);
});

test('server job output isolates sessions even when saved tool IDs collide', async t => {
  const { open, outputs } = await jobFixture(t);
  const { bridge, cache, reads } = open();
  assert.equal(bridge.output('session-a', 'job-b'), null);
  assert.equal(bridge.output('session-b', 'job-a'), null);
  assert.equal(bridge.output('unknown-session', 'same-call'), null);
  assert.deepEqual(reads, [], 'unauthorized jobs must not read any transcript');

  cache.set(JSON.stringify(['session-a', 'job-a']), { sessionId: 'session-b', output: 'foreign cache record' });
  assert.equal(bridge.output('session-a', 'job-a').output, outputs.a);
  assert.equal(bridge.output('session-b', 'same-call').output, outputs.b);
  assert.deepEqual(reads, ['session-a', 'session-b']);
});

test('server job output distinguishes missing evidence from empty and failed saved results', async t => {
  const { open } = await jobFixture(t);
  const { bridge } = open();
  const missing = bridge.output('session-a', 'job-missing');
  assert.equal(missing.recorded, false);
  assert.equal(missing.output, '');
  const empty = bridge.output('session-a', 'job-empty');
  assert.equal(empty.recorded, true);
  assert.equal(empty.output, '');
  const failed = bridge.output('session-a', 'job-failed');
  assert.equal(failed.recorded, true);
  assert.equal(failed.output, 'saved failure details');
});
