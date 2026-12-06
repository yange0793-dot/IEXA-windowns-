'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { IexaNativeApi } = require('./iexa-native-api.cjs');
const DEFAULT_WORKSPACE = path.join(os.homedir(), 'Library/Application Support/IEXA-WIN/workspace');

function verifyProcess(pid, baseUrl) {
  process.kill(pid, 0);
  const executable = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8', timeout: 3000 }).trim();
  if (!executable.endsWith('/Contents/MacOS/iExA')) throw new Error('Discovery PID is not an iExA process');
  const listeners = execFileSync('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8', timeout: 3000 });
  const u = new URL(baseUrl);
  if (!listeners.split('\n').includes(`n${u.hostname}:${u.port || '80'}`)) throw new Error('Discovery PID does not own the loopback listener');
}
function loadEndpoint(file, { checkProcess = verifyProcess, uid = process.getuid() } = {}) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const s = fs.fstatSync(fd);
    if (!s.isFile() || s.uid !== uid || (s.mode & 0o777) !== 0o600 || s.nlink !== 1 || s.size > 16384) throw new Error('Discovery file owner, permissions, type or size is invalid');
    const d = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (d.version !== 1 || !Number.isInteger(d.pid) || d.pid < 1 || !Number.isFinite(Date.parse(d.createdAt))) throw new Error('Invalid discovery metadata');
    // Use the adapter's strict loopback and credential validation before probing.
    new IexaNativeApi({ baseUrl: d.baseUrl, token: d.token });
    if (typeof d.token !== 'string' || !d.token) throw new Error('Missing discovery credential');
    checkProcess(d.pid, d.baseUrl);
    return d;
  } finally { fs.closeSync(fd); }
}
function connect(workspace = DEFAULT_WORKSPACE, options = {}) {
  const endpoint = loadEndpoint(path.join(workspace, '.iexa-agent-endpoint.json'));
  return { endpoint, client: new IexaNativeApi({ baseUrl: endpoint.baseUrl, token: endpoint.token, ...options }) };
}
function receivedReply(data, messageId) {
  const prefix = `[Agent message ${messageId}]\n`;
  const i = data.messages.findIndex(m => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(prefix));
  if (i < 0) return undefined;
  const subsequent = data.messages.slice(i + 1);
  const nextUser = subsequent.findIndex(m => m.role === 'user');
  return subsequent.slice(0, nextUser < 0 ? subsequent.length : nextUser)
    .filter(m => m.role === 'assistant').map(m => m.content || '').join('\n');
}
async function main(args = process.argv.slice(2)) {
  const [action, sessionId, value, messageId] = args;
  const { endpoint, client } = connect(process.env.IEXA_AGENT_WORKSPACE || DEFAULT_WORKSPACE);
  if (action === 'status') {
    const d = await client.session(sessionId);
    return { authenticated: true, pid: endpoint.pid, endpoint: endpoint.baseUrl, sessionId: d.session.id, messageCount: d.messages.length };
  }
  if (action === 'receipt') return client.receipt(sessionId, value);
  if (action === 'reply') return { sessionId, messageId: value, reply: receivedReply(await client.session(sessionId), value) };
  if (action === 'steer' || action === 'chat') {
    const result = await client.send({ sessionId, messageId, mode: action, message: value === '-' ? fs.readFileSync(0, 'utf8') : value });
    return { ...result, ...(action === 'chat' ? { reply: receivedReply(await client.session(sessionId), result.messageId) } : {}) };
  }
  throw new Error('Usage: native-client.cjs status SESSION | receipt|reply SESSION MESSAGE_ID | steer|chat SESSION TEXT_OR_DASH [MESSAGE_ID]');
}
if (require.main === module) main().then(d => console.log(JSON.stringify(d, null, 2))).catch(e => {
  // Never echo arbitrary server/credential content from parser or transport errors.
  console.error(JSON.stringify({ ok: false, code: e.code || 'NATIVE_CLIENT_ERROR', message: 'Native authenticated request failed; verify endpoint ownership, live PID and exact session. No automatic retry.' }));
  process.exitCode = 1;
});
module.exports = { loadEndpoint, connect, receivedReply, verifyProcess, DEFAULT_WORKSPACE };
