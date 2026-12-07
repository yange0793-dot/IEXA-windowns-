import { ProviderError } from './ProviderError';
import { modelRequestHeaders } from './RequestHeaders';
import { decodeDiagnostic } from '../encoding/DiagnosticDecoder';

export const STREAM_RETRY_DELAYS_MS = [2000, 5000, 10000];

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const value = error as { name?: string; code?: string };
  return value.name === 'AbortError' || value.code === 'ABORT_ERR' || value.code === 'PROVIDER_ABORTED';
}

export function throwIfAborted(signal?: AbortSignal | null): void {
  if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
}

/** Reject on cancellation and remove the listener on every settlement path. */
export function abortableSleep(delayMs: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    throwIfAborted(signal);
    const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); resolve(); };
    const abort = () => {
      clearTimeout(timer); signal?.removeEventListener('abort', abort);
      reject(signal?.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    };
    const timer = setTimeout(finish, delayMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

/** Inspect a small error envelope before retrying; never drain an unlimited body. */
async function readRetryDiagnostic(response: Response, signal?: AbortSignal | null): Promise<Buffer | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let length = 0;
  let complete = false;
  const deadline = Date.now() + 1000;
  try {
    while (Date.now() < deadline) {
      const { done, value } = await readWithTimeout(reader, Math.max(1, deadline - Date.now()), signal || undefined);
      if (done) { complete = true; return Buffer.concat(chunks, length); }
      if (value) {
        length += value.byteLength;
        if (length > 64 * 1024) return undefined;
        chunks.push(value);
      }
    }
  } catch {
    throwIfAborted(signal);
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return undefined;
}

export async function fetchWithRetry(
  input: string | URL | Request,
  init: RequestInit & { userAgent?: string },
  attempts = STREAM_RETRY_DELAYS_MS.length + 1,
): Promise<Response> {
  const signal = init.signal === undefined && typeof Request !== 'undefined' && input instanceof Request ? input.signal : init.signal;
  throwIfAborted(signal);
  if (!Number.isSafeInteger(attempts) || attempts < 1) throw new RangeError('attempts must be a positive integer');
  const inheritedHeaders = init.headers === undefined && typeof Request !== 'undefined' && input instanceof Request ? input.headers : init.headers;
  const { userAgent, ...fetchInit } = init;
  const requestInit = { ...fetchInit, headers: modelRequestHeaders(inheritedHeaders, userAgent) };
  let relayRequest: Request | undefined;
  const relayURL = process.env.IEXA_MIXROUTER_URL?.trim();
  if (relayURL) {
    const relay = new URL(relayURL);
    if (relay.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(relay.hostname)
        || relay.username || relay.password || relay.search || relay.hash
        || !['', '/'].includes(relay.pathname)) {
      throw new Error('IEXA_MIXROUTER_URL must be a loopback HTTP origin');
    }
    const inputURL = input instanceof Request ? input.url : String(input);
    const method = init.method || (input instanceof Request ? input.method : 'GET');
    // Profiles already targeting MixRouter must pass through it only once.
    if (method.toUpperCase() === 'POST' && new URL(inputURL).origin !== relay.origin) {
      const original = new Request(input, requestInit);
      relayRequest = new Request(new URL('/v1/passthrough', relay), original);
      relayRequest.headers.delete('host');
      relayRequest.headers.delete('content-length');
      relayRequest.headers.set('x-mixrouter-upstream', original.url);
      relayRequest.headers.set('x-mixrouter-client', 'iexa');
    }
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    throwIfAborted(signal);
    try {
      const response = relayRequest ? await fetch(relayRequest.clone()) : await fetch(input, requestInit);
      if (signal?.aborted) {
        void response.body?.cancel().catch(() => {});
        throwIfAborted(signal);
      }
      if (response.ok || !isRetryableStatus(response.status) || attempt === attempts - 1) return response;
      const body = await readRetryDiagnostic(response, signal);
      if (body) {
        const charset = response.headers.get('content-type')?.match(/charset\s*=\s*["']?([^\s;"']+)/i)?.[1];
        const error = ProviderError.http(response.status, decodeDiagnostic(body, charset));
        if (!error.retryable) {
          // The adapter still owns HTTP errors and must receive the original
          // envelope after transport classification consumed its body.
          return new Response(Uint8Array.from(body), {
            status: response.status, statusText: response.statusText, headers: response.headers,
          });
        }
        lastError = error;
      } else {
        lastError = new Error(`HTTP ${response.status}`);
      }
    } catch (error) {
      throwIfAborted(signal);
      if (!ProviderError.from(error).retryable || attempt === attempts - 1) throw error;
      lastError = error;
    }
    await abortableSleep(STREAM_RETRY_DELAYS_MS[Math.min(attempt, STREAM_RETRY_DELAYS_MS.length - 1)], signal);
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError || 'request failed'));
}

// Reasoning models can spend several minutes between SSE frames while doing
// hidden work. A 45s idle cutoff aborts a healthy stream and truncates the
// visible thinking block. Keep a generous transport watchdog for genuinely
// dead connections; the caller's AbortSignal still remains the hard cancel.
export const STREAM_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

export async function readWithTimeout<T>(
  reader: ReadableStreamDefaultReader<T>,
  timeoutMs = STREAM_IDLE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<{ done: boolean; value?: T }> {
  throwIfAborted(signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    const result = await Promise.race([
      new Promise<never>((_, reject) => {
        abort = () => {
          reject(signal?.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
          void reader.cancel(signal?.reason).catch(() => {});
        };
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      }),
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`stream idle timeout after ${timeoutMs}ms`));
          void reader.cancel('stream idle timeout').catch(() => {});
        }, timeoutMs);
      }),
    ]);
    throwIfAborted(signal);
    return result;
  } finally {
    if (abort) signal?.removeEventListener('abort', abort);
    if (timer) clearTimeout(timer);
  }
}

/** SSE framing independent of byte boundaries; also accepts a plain JSON error body. */
export async function* readSSEFrames(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal): AsyncGenerator<{ data: string; event: string }> {
  const decoder = new TextDecoder();
  let buffer = '';
  let event = '';
  let data: string[] = [];
  let json = '';
  const line = (text: string): { data: string; event: string } | undefined => {
    if (!text) {
      const frame = data.length ? { data: data.join('\n'), event } : undefined;
      data = []; event = '';
      return frame;
    }
    if (text.startsWith('event:')) event = text.slice(6).trim();
    else if (text.startsWith('data:')) data.push(text.slice(5).replace(/^ /, ''));
    else if (json || text.trimStart().startsWith('{')) json += text + '\n';
    return undefined;
  };
  while (true) {
    const { done, value } = await readWithTimeout(reader, STREAM_IDLE_TIMEOUT_MS, signal);
    buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
    // Keep a trailing CR pending: it may be half of a split CRLF delimiter.
    let match: RegExpExecArray | null;
    while ((match = /\r\n|\n|\r(?!$)/.exec(buffer))) {
      const frame = line(buffer.slice(0, match.index));
      buffer = buffer.slice(match.index + match[0].length);
      if (frame) { throwIfAborted(signal); yield frame; }
    }
    if (done) {
      if (buffer) { const frame = line(buffer.replace(/\r$/, '')); if (frame) yield frame; }
      const frame = line('');
      if (frame) yield frame;
      if (json.trim()) yield { data: json.trim(), event: '' };
      return;
    }
    if (buffer.length + json.length + data.reduce((sum, text) => sum + text.length, 0) > 8 * 1024 * 1024) {
      throw new ProviderError('INVALID_STREAM', 'Provider SSE frame exceeds size limit', false);
    }
  }
}
