'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const FILE = '.iexa-agent-endpoint.json';

function publishAgentEndpoint({ app, workspaceDir, baseUrl, token, pid = process.pid }) {
  const url = new URL(baseUrl);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash
    || !/^[A-Za-z0-9_-]{20,256}$/.test(token) || !Number.isInteger(pid) || pid < 1) {
    throw new Error('Invalid local Agent endpoint');
  }
  const target = path.join(workspaceDir, FILE);
  const temporary = `${target}.${pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  const endpoint = { version: 1, pid, baseUrl: url.origin, token, createdAt: new Date().toISOString() };
  try {
    fs.writeFileSync(temporary, JSON.stringify(endpoint) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  const cleanup = () => {
    try {
      const current = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (current.pid === pid && current.token === token) fs.unlinkSync(target);
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[IEXA] Local Agent endpoint cleanup failed');
    }
  };
  app.once('will-quit', cleanup);
  return { file: target, cleanup };
}

module.exports = { publishAgentEndpoint };
