'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadEndpoint, receivedReply } = require('../scripts/iexa-agent-client.cjs');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-native-client-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'endpoint.json');
  const endpoint = { version: 1, pid: process.pid, baseUrl: 'http://127.0.0.1:19840', token: 'fixture_credential_1234567890123', createdAt: new Date().toISOString() };
  fs.writeFileSync(file, JSON.stringify(endpoint), { mode: 0o600 });
  return { dir, file, endpoint };
}
test('accept owner-only endpoint and verify PID/listener binding', t => {
  const f = fixture(t); let checked = false;
  assert.deepEqual(loadEndpoint(f.file, { checkProcess(pid, url) { assert.equal(pid, process.pid); assert.equal(url, f.endpoint.baseUrl); checked = true; } }), f.endpoint);
  assert.equal(checked, true);
});
test('reject permissive discovery before credentials are used', t => {
  const f = fixture(t); fs.chmodSync(f.file, 0o644);
  assert.throws(() => loadEndpoint(f.file, { checkProcess() { assert.fail('must not check process'); } }), /permissions/);
});
test('reject discovery from another owner', t => {
  const f = fixture(t); assert.throws(() => loadEndpoint(f.file, { uid: process.getuid() + 1 }), /owner/);
});
test('reject symlink or multiply linked discovery', t => {
  const f = fixture(t); const link = path.join(f.dir, 'link'); fs.symlinkSync(f.file, link);
  assert.throws(() => loadEndpoint(link)); fs.unlinkSync(link); fs.linkSync(f.file, link);
  assert.throws(() => loadEndpoint(f.file), /type/);
});
test('reject nonexistent or different process', t => {
  const f = fixture(t);
  assert.throws(() => loadEndpoint(f.file, { checkProcess() { throw new Error('Process identity mismatch'); } }), /identity/);
});
test('reject invalid version, endpoint, token and PID', t => {
  const f = fixture(t);
  for (const patch of [{ version: 2 }, { pid: 0 }, { token: '' }, { token: undefined }, { baseUrl: 'http://example.com' }]) {
    fs.writeFileSync(f.file, JSON.stringify({ ...f.endpoint, ...patch }));
    assert.throws(() => loadEndpoint(f.file, { checkProcess() {} }));
  }
});
test('reply remains within the exact message turn and preserves Chinese', () => {
  const data = { messages: [
    { role: 'assistant', content: 'old' }, { role: 'user', content: '[Agent message exact]\nping' },
    { role: 'assistant', content: '中文原样往返：你好，通信。' }, { role: 'user', content: 'next prompt' },
    { role: 'assistant', content: 'not this reply' },
  ] };
  assert.equal(receivedReply(data, 'exact'), '中文原样往返：你好，通信。');
  assert.equal(receivedReply(data, 'missing'), undefined);
});
