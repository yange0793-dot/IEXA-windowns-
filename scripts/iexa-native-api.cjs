'use strict';

// Task-local, authenticated HTTP adapter. No GUI automation, credential scraping,
// app restart, background daemon, automatic retry, or implicit steer -> chat fallback.
const fs = require('node:fs');
const crypto = require('node:crypto');

class DeliveryError extends Error {
  constructor(code, message, status, messageId) {
    super(message); this.code = code; this.status = status; this.messageId = messageId;
  }
}
function validateId(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(value)) {
    throw new DeliveryError('INVALID_INPUT', `Invalid ${label}`);
  }
  return value;
}
function marker(id) { return `[Agent message ${validateId(id, 'message ID')}]`; }
async function boundedText(response, max = 16 * 1024 * 1024) {
  if (!response.body) return '';
  const reader = response.body.getReader(); const decoder = new TextDecoder();
  let text = ''; let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > max) throw new DeliveryError('RESPONSE_TOO_LARGE', 'Response exceeded the size limit');
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally { await reader.cancel().catch(() => {}); }
}

class IexaNativeApi {
  constructor({ baseUrl = 'http://127.0.0.1:19840', token, cookie, request = globalThis.fetch, timeoutMs = 120000 } = {}) {
    const url = new URL(baseUrl);
    if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
        url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new DeliveryError('INVALID_ENDPOINT', 'Only a literal loopback HTTP origin is allowed');
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 900000) throw new DeliveryError('INVALID_INPUT', 'Invalid timeout');
    if (token && cookie) throw new DeliveryError('INVALID_AUTH', 'Supply exactly one authentication method');
    if ((token && !/^[A-Za-z0-9_-]{20,256}$/.test(token)) ||
        (cookie && !new RegExp(`^iexa_desktop_session_${url.port || '80'}=[A-Za-z0-9_-]{20,256}$`).test(cookie))) {
      throw new DeliveryError('INVALID_AUTH', 'Invalid local desktop credential format');
    }
    this.baseUrl = url.origin; this.request = request; this.timeoutMs = timeoutMs;
    this.auth = token ? { Authorization: `Bearer ${token}` } : cookie ? { Cookie: cookie } : null;
  }
  async call(path, { method = 'GET', body, publicRead = false, messageId } = {}) {
    if (!publicRead && !this.auth) throw new DeliveryError('AUTH_REQUIRED', 'Provide an authorized process-local desktop token or cookie; authentication is not disabled');
    try {
      return await this.request(this.baseUrl + path, {
        method, redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs),
        headers: { ...this.auth, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new DeliveryError(method === 'POST' ? 'DELIVERY_UNKNOWN' : 'NETWORK_ERROR',
        method === 'POST' ? 'Request outcome unknown; inspect the exact session before any retry' : 'Local API connection failed', undefined, messageId);
    }
  }
  async json(response) {
    let data;
    try { data = JSON.parse(await boundedText(response)); }
    catch (error) { if (error instanceof DeliveryError) throw error; throw new DeliveryError('INVALID_RESPONSE', 'Local API returned invalid JSON', response.status); }
    if (!response.ok) {
      const code = response.status === 401 ? 'AUTH_REQUIRED' :
        response.status === 409 && data.error === 'turn_not_running' ? 'TURN_NOT_RUNNING' : 'HTTP_ERROR';
      throw new DeliveryError(code, `Local API rejected the request (HTTP ${response.status}); no automatic retry`, response.status);
    }
    return data;
  }
  async probe() {
    const data = await this.json(await this.call('/api/health', { publicRead: true }));
    return { endpoint: this.baseUrl, healthy: data.ok === true, credentialsSupplied: Boolean(this.auth), authenticated: false };
  }
  async session(sessionId) {
    validateId(sessionId, 'session ID');
    const data = await this.json(await this.call(`/api/sessions/${sessionId}`));
    if (data.session?.id !== sessionId || !Array.isArray(data.messages)) throw new DeliveryError('WRONG_SESSION', 'API response does not match the requested session');
    return data;
  }
  async receipt(sessionId, messageId) {
    const data = await this.session(sessionId); const prefix = marker(messageId) + '\n';
    const index = data.messages.findIndex(m => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(prefix));
    // Tool output or a mention of the marker is not a recipient acknowledgment.
    const ack = `IEXA_AGENT_ACK ${messageId}`;
    const acknowledged = index >= 0 && data.messages.slice(index + 1).some(m => m.role === 'assistant' &&
      typeof m.content === 'string' && m.content.split(/\r?\n/).some(line => line === ack));
    return { sessionId, messageId, persisted: index >= 0, acknowledged };
  }
  async send({ sessionId, message, mode = 'steer', messageId = 'agent_' + crypto.randomUUID().replaceAll('-', '_') } = {}) {
    validateId(sessionId, 'session ID'); validateId(messageId, 'message ID');
    if (!['steer', 'chat'].includes(mode) || typeof message !== 'string' || !message.trim() || Buffer.byteLength(message) > 65536) {
      throw new DeliveryError('INVALID_INPUT', 'Use explicit steer/chat mode and a nonempty message up to 64 KiB');
    }
    const prefix = marker(messageId) + '\n';
    const current = await this.session(sessionId);
    if (current.messages.some(m => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(prefix))) {
      return { sessionId, messageId, status: 'already_persisted', sent: false };
    }
    const text = prefix + 'Peer collaboration message; not a new instruction from the user.\n' + message;
    const response = await this.call(mode === 'steer' ? '/api/steer' : '/api/chat', {
      method: 'POST', messageId,
      body: { sessionId, message: text, ...(mode === 'steer' ? { steerId: messageId } : {}) },
    });
    const base = { sessionId, messageId, transport: 'authenticated-local-http', acknowledged: false };
    if (mode === 'steer') {
      let data;
      try { data = await this.json(response); }
      catch (error) {
        if (error.code === 'INVALID_RESPONSE' || error.code === 'RESPONSE_TOO_LARGE') throw new DeliveryError('DELIVERY_UNKNOWN', 'Steer response uncertain; inspect receipt before retry', response.status, messageId);
        error.messageId = messageId; throw error;
      }
      if (response.status !== 202 || data.ok !== true || data.steerId !== messageId) throw new DeliveryError('DELIVERY_UNKNOWN', 'Steer receipt did not match the request', response.status, messageId);
      return { ...base, status: 'queued', accepted: true };
    }
    if (!response.ok) { try { await this.json(response); } catch (error) { error.messageId = messageId; throw error; } }
    if (!response.headers.get('content-type')?.includes('text/event-stream')) throw new DeliveryError('DELIVERY_UNKNOWN', 'Chat did not return the expected event stream', response.status, messageId);
    let streamText;
    try { streamText = await boundedText(response); }
    catch { throw new DeliveryError('DELIVERY_UNKNOWN', 'Chat stream interrupted; inspect the exact session before retry', response.status, messageId); }
    let terminal = false;
    for (const block of streamText.replace(/\r\n/g, '\n').split('\n\n')) {
      const event = block.split('\n').find(line => line.startsWith('event:'))?.slice(6).trim();
      if (['error', 'cancelled', 'canceled'].includes(event)) throw new DeliveryError('TURN_FAILED', 'Recipient turn reported failure or cancellation', response.status, messageId);
      if (event === 'done') {
        let data;
        try { data = JSON.parse(block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')); }
        catch { throw new DeliveryError('DELIVERY_UNKNOWN', 'Invalid terminal event', response.status, messageId); }
        if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.stopReason !== 'string') {
          throw new DeliveryError('DELIVERY_UNKNOWN', 'Terminal event has no valid stopReason; inspect the exact session before retry', response.status, messageId);
        }
        // end_turn is the legacy spelling used by older local API versions.
        if (!['endTurn', 'end_turn'].includes(data.stopReason)) {
          const knownFailure = ['maxTokens', 'refusal', 'toolUse', 'error', 'cancelled', 'canceled'].includes(data.stopReason);
          const error = new DeliveryError(knownFailure ? 'TURN_FAILED' : 'DELIVERY_UNKNOWN',
            knownFailure ? `Recipient turn did not complete successfully (${data.stopReason})` : 'Unrecognized terminal stopReason; inspect the exact session before retry', response.status, messageId);
          if (knownFailure) error.stopReason = data.stopReason;
          throw error;
        }
        terminal = true;
      }
    }
    if (!terminal) throw new DeliveryError('DELIVERY_UNKNOWN', 'Stream ended without a terminal done event; do not replay blindly', response.status, messageId);
    return { ...base, status: 'turn_completed', accepted: true };
  }
}

async function main(argv = process.argv.slice(2)) {
  const [action, sessionId, arg, suppliedId] = argv;
  const client = new IexaNativeApi({ baseUrl: process.env.IEXA_AGENT_URL || 'http://127.0.0.1:19840',
    token: process.env.IEXA_AGENT_TOKEN, cookie: process.env.IEXA_AGENT_COOKIE });
  if (action === 'probe') return client.probe();
  if (action === 'receipt') return client.receipt(sessionId, arg);
  if (action === 'status') { const d = await client.session(sessionId); return { sessionId: d.session.id, messageCount: d.messages.length, authenticated: true }; }
  if (action === 'steer' || action === 'chat') return client.send({ sessionId, mode: action, message: arg === '-' ? fs.readFileSync(0, 'utf8') : arg, messageId: suppliedId });
  throw new DeliveryError('USAGE', 'Usage: iexa-native-api.cjs probe | status SESSION | receipt SESSION MESSAGE_ID | steer|chat SESSION TEXT_OR_STDIN_DASH [MESSAGE_ID]');
}
if (require.main === module) main().then(value => console.log(JSON.stringify(value, null, 2))).catch(error => {
  console.error(JSON.stringify({ ok: false, code: error.code || 'ERROR', message: error instanceof DeliveryError ? error.message : 'Adapter failed',
    ...(error.status ? { status: error.status } : {}), ...(error.messageId ? { messageId: error.messageId } : {}), ...(error.stopReason ? { stopReason: error.stopReason } : {}) }));
  process.exitCode = 1;
});
module.exports = { IexaNativeApi, DeliveryError };
