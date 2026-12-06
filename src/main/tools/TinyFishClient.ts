import { readFileSync } from 'fs';
import { isIP } from 'net';
import * as os from 'os';
import { join } from 'path';
import { isPublicIp } from '../security/NetworkPolicy';

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export interface TinyFishSearchResult {
  title: string;
  url: string;
  snippet: string;
  [key: string]: unknown;
}

export interface TinyFishSearchResponse {
  results: TinyFishSearchResult[];
  [key: string]: unknown;
}

export interface TinyFishPage {
  url: string;
  final_url: string;
  title: string;
  text: string;
  status_code?: number;
  [key: string]: unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function returnedUrl(value: unknown): string {
  if (typeof value !== 'string') throw new Error('TinyFish returned an invalid URL.');
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error('TinyFish returned an invalid URL.'); }
  if (url.username || url.password) throw new Error('TinyFish returned a URL containing credentials.');
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('TinyFish returned an invalid URL protocol.');
  return value;
}

function targetUrl(input: string): string {
  const value = input.trim();
  let url: URL;
  try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`); }
  catch { throw new Error('Invalid TinyFish fetch URL.'); }
  if (url.protocol !== 'https:') throw new Error('TinyFish fetch requires an HTTPS URL.');
  if (url.username || url.password) throw new Error('TinyFish fetch URL must not contain credentials.');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
      (isIP(host) && !isPublicIp(host))) {
    throw new Error('TinyFish fetch requires a public target URL.');
  }
  return url.toString();
}

export class TinyFishClient {
  private readonly explicitApiKey: string | undefined;
  private readonly configFile: string;
  private readonly request: typeof globalThis.fetch;

  constructor(options: { apiKey?: string; configFile?: string; request?: typeof globalThis.fetch } = {}) {
    this.explicitApiKey = options.apiKey;
    this.configFile = options.configFile ?? join(os.homedir(), '.tinyfish', 'config.json');
    this.request = options.request ?? globalThis.fetch;
  }

  isConfigured(): boolean { return Boolean(this.apiKey()); }

  private apiKey(): string {
    if (this.explicitApiKey !== undefined) return this.explicitApiKey.trim();
    const environmentKey = process.env.TINYFISH_API_KEY?.trim();
    if (environmentKey) return environmentKey;
    let text: string;
    try { text = readFileSync(this.configFile, 'utf8'); }
    catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return '';
      throw new Error(`Cannot read TinyFish configuration at ${this.configFile} (${code || 'read failed'}).`);
    }
    let config: unknown;
    try { config = JSON.parse(text); }
    catch { throw new Error(`Invalid TinyFish configuration at ${this.configFile}: expected valid JSON.`); }
    if (!isObject(config) || (config.api_key !== undefined && typeof config.api_key !== 'string')) {
      throw new Error(`Invalid TinyFish configuration at ${this.configFile}: api_key must be a string.`);
    }
    return typeof config.api_key === 'string' ? config.api_key.trim() : '';
  }

  async search(query: string, recencyDays?: number, signal?: AbortSignal): Promise<TinyFishSearchResponse> {
    if (!query.trim()) throw new Error('TinyFish search query must not be empty.');
    const url = new URL('https://api.search.tinyfish.ai');
    url.searchParams.set('query', query);
    if (recencyDays !== undefined && recencyDays > 0) {
      url.searchParams.set('recency_minutes', String(Math.min(3650, Math.max(1, Math.floor(recencyDays))) * 1440));
    }
    const data = await this.json(url.toString(), { method: 'GET' }, signal);
    if (!Array.isArray(data.results)) throw new Error('Invalid TinyFish search response: results must be an array.');
    const results = data.results.map((item): TinyFishSearchResult => {
      if (!isObject(item) || typeof item.title !== 'string' || typeof (item.snippet ?? '') !== 'string') {
        throw new Error('Invalid TinyFish search result: a title, URL and optional string snippet are required.');
      }
      return { ...item, title: item.title, url: returnedUrl(item.url), snippet: (item.snippet ?? '') as string };
    });
    return { ...data, results };
  }

  async fetch(url: string, signal?: AbortSignal): Promise<TinyFishPage> {
    const target = targetUrl(url);
    const data = await this.json('https://api.fetch.tinyfish.ai', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ urls: [target], format: 'markdown', per_url_timeout_ms: 20000 }),
    }, signal);
    const page = Array.isArray(data.results) && data.results.length === 1 ? data.results[0] : undefined;
    if (!isObject(page) || typeof (page.title ?? '') !== 'string' || typeof page.text !== 'string' || !page.text.trim()) {
      throw new Error('Invalid TinyFish fetch response: a single page with text is required.');
    }
    if (page.error || (page.errors !== undefined && (!Array.isArray(page.errors) || page.errors.length > 0))) {
      throw new Error('TinyFish page extraction returned errors.');
    }
    if (page.status_code !== undefined) {
      if (typeof page.status_code !== 'number' || !Number.isInteger(page.status_code) || page.status_code < 100 || page.status_code > 599) {
        throw new Error('Invalid TinyFish page status_code.');
      }
      if (page.status_code < 200 || page.status_code >= 300) throw new Error(`TinyFish page returned HTTP ${page.status_code}.`);
    }
    return {
      ...page, url: returnedUrl(page.url), final_url: returnedUrl(page.final_url ?? page.url),
      title: (page.title ?? '') as string, text: page.text,
    };
  }

  private async json(url: string, options: RequestInit, callerSignal?: AbortSignal): Promise<Record<string, unknown>> {
    const apiKey = this.apiKey();
    if (!apiKey) throw new Error('TinyFish API key is not configured. Set TINYFISH_API_KEY or configure the TinyFish CLI.');
    const timeout = AbortSignal.timeout(30000);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    signal.throwIfAborted();
    let abort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      const response = await Promise.race([this.request(url, {
        ...options,
        headers: { 'X-API-Key': apiKey, ...options.headers },
        redirect: 'error',
        signal,
      }), cancelled]);
      signal.throwIfAborted();
      const reader = response.body?.getReader();
      try {
        if (!response.ok) throw new Error(`TinyFish HTTP ${response.status} ${response.statusText}`.trim());
        if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) throw new Error('TinyFish response exceeds the 8 MiB limit.');
        if (!reader) throw new Error('TinyFish returned an empty JSON response.');
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        for (;;) {
          const { done, value } = await Promise.race([reader.read(), cancelled]);
          signal.throwIfAborted();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > MAX_RESPONSE_BYTES) throw new Error('TinyFish response exceeds the 8 MiB limit.');
          chunks.push(value);
        }
        let data: unknown;
        try { data = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')); }
        catch { throw new Error('TinyFish returned invalid JSON.'); }
        if (!isObject(data)) throw new Error('TinyFish returned an invalid JSON response: expected an object.');
        if (data.error || (data.errors !== undefined && (!Array.isArray(data.errors) || data.errors.length > 0))) {
          const errors = [data.error, ...(Array.isArray(data.errors) ? data.errors : [data.errors])];
          const details = errors.filter(Boolean).slice(0, 3).flatMap((item) => {
            const fields = isObject(item) ? [item.code, item.error, item.message] : [item];
            return fields.filter((field) => typeof field === 'string' || (typeof field === 'number' && Number.isFinite(field)));
          });
          const detail = details.join('; ').replaceAll(apiKey, '[REDACTED]').replace(/\s+/g, ' ').trim().slice(0, 300);
          throw new Error(`TinyFish service returned errors${detail ? `: ${detail}` : '.'}`);
        }
        return data;
      } finally {
        if (reader) {
          void reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      }
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }
}
