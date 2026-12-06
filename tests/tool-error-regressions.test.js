'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ToolRuntime } = require('../dist/main/runtime/ToolRuntime');
const { compactToolResultForContext } = require('../dist/main/agent/AgentLoop');

function fixture(t, permissionMode = 'full', extra = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-error-regression-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtime = new ToolRuntime({ workspaceDir: root, memoryDir: path.join(root, 'memory'), permissionMode, ...extra });
  runtime.registerDefaults();
  runtime.beginRun();
  let counter = 0;
  return { root, runtime, run: (name, args) => runtime.execute(name, args, {
    signal: new AbortController().signal, sessionId: 'fixture', toolCallId: `call_${++counter}`, workspaceDir: root,
  }) };
}

test('file_stat checks missing paths, directories and binaries without pretending a read succeeded', async t => {
  const { root, run } = fixture(t);
  const absent = await run('file_stat', { path: 'new/nested.txt' });
  assert.equal(absent.success, true, absent.output);
  assert.equal(absent.executionStatus, 'completed');
  assert.deepEqual(JSON.parse(absent.output), { path: path.join(root, 'new/nested.txt'), exists: false });
  assert.equal(fs.existsSync(path.join(root, 'new')), false);
  fs.mkdirSync(path.join(root, 'folder'));
  fs.writeFileSync(path.join(root, 'bytes.bin'), Buffer.from([0, 255, 1]));
  assert.equal(JSON.parse((await run('file_stat', { path: 'folder' })).output).type, 'directory');
  const binary = JSON.parse((await run('file_stat', { path: 'bytes.bin' })).output);
  assert.equal(binary.exists, true);
  assert.equal(binary.size, 3);
  const missingRead = await run('file_read', { path: 'absent.txt' });
  assert.equal(missingRead.success, false, 'an actual missing read remains a failure');
});

test('file_stat retains path and approval boundaries in plan and ask modes', async t => {
  for (const permissionMode of ['plan', 'ask']) {
    const { run } = fixture(t, permissionMode, { permissionResolver: async () => assert.fail('Read-only metadata needs no approval') });
    assert.equal((await run('file_stat', { path: 'missing.txt' })).success, true);
    assert.equal((await run('file_stat', { path: '../outside.txt' })).success, false);
  }
});

test('dismissed question is cancelled rather than failed', async t => {
  const { run } = fixture(t, 'full', { questionResolver: async () => null });
  const result = await run('ask_user', { confirm: 'Choose a target' });
  assert.equal(result.success, false);
  assert.equal(result.executionStatus, 'cancelled');
  assert.equal(result.cancelled, true);
});

test('compacted output names the stored ID and job_output pages survive intact', () => {
  const output = 'start\n' + '0123456789'.repeat(5000) + '\nTypeError: missing node\nend';
  const compacted = compactToolResultForContext(output, 'shell_execute', 'call_saved');
  assert.ok(compacted.length < output.length);
  assert.match(compacted, /job_output job_id="call_saved"/);
  assert.match(compacted, /TypeError: missing node/);
  const page = output.slice(14000, 32000) + '\n[next offset=32000]';
  assert.equal(compactToolResultForContext(page, 'job_output', 'call_read'), page);
});

