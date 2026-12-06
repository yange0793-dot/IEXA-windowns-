'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { publishAgentEndpoint } = require('../resources/local-agent-endpoint.cjs');

function fixture(t) {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-agent-endpoint-'));
  t.after(() => fs.rmSync(workspaceDir, { recursive: true, force: true }));
  return { app: new EventEmitter(), workspaceDir, baseUrl: 'http://127.0.0.1:19840', token: 'authorized_local_fixture_token_12345' };
}

test('publishes the process endpoint with owner-only permissions and removes it on quit', t => {
  const args = fixture(t);
  const result = publishAgentEndpoint(args);
  const data = JSON.parse(fs.readFileSync(result.file, 'utf8'));
  assert.equal(data.pid, process.pid);
  assert.equal(data.baseUrl, args.baseUrl);
  assert.equal(data.token, args.token);
  assert.equal(fs.statSync(result.file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(args.workspaceDir), ['.iexa-agent-endpoint.json']);
  args.app.emit('will-quit');
  assert.equal(fs.existsSync(result.file), false);
});

test('the old process cannot delete a successor endpoint', t => {
  const args = fixture(t);
  const previous = publishAgentEndpoint({ ...args, pid: 1234 });
  const next = publishAgentEndpoint({ ...args, app: new EventEmitter(), pid: 1235, token: 'successor_local_fixture_token_12345' });
  previous.cleanup();
  assert.equal(JSON.parse(fs.readFileSync(next.file, 'utf8')).pid, 1235);
});

test('a stale permissive discovery file is replaced with owner-only permissions', t => {
  const args = fixture(t);
  const file = path.join(args.workspaceDir, '.iexa-agent-endpoint.json');
  fs.writeFileSync(file, '{}', { mode: 0o644 });
  publishAgentEndpoint(args);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('refuses nonlocal endpoints and malformed credentials before writing', t => {
  const args = fixture(t);
  for (const baseUrl of ['http://example.com:19840', 'http://127.0.0.1:19840/other', 'http://user:pass@127.0.0.1:19840']) {
    assert.throws(() => publishAgentEndpoint({ ...args, baseUrl }), /Invalid local Agent endpoint/);
  }
  assert.throws(() => publishAgentEndpoint({ ...args, token: 'short' }), /Invalid local Agent endpoint/);
  assert.deepEqual(fs.readdirSync(args.workspaceDir), []);
});
