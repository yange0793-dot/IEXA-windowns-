'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TinyFishClient } = require('../dist/main/tools/TinyFishClient');

const result = { title: 'Source', url: 'https://example.com/source', snippet: 'A source excerpt', site_name: 'Example' };
const page = { url: 'https://example.com/source', final_url: 'https://example.com/article', title: 'Article', text: '# Article\n\nBody.', status_code: 200 };
const json = (body, init) => new Response(JSON.stringify(body), init);

function fixture(response = () => json({ results: [result] }), options = {}) {
  const calls = [];
  const client = new TinyFishClient({
    apiKey: 'fixture-key',
    ...options,
    request: async (url, init) => { calls.push({ url: String(url), init }); return response(url, init); },
  });
  return { client, calls };
}

function configFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-tinyfish-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const original = process.env.TINYFISH_API_KEY;
  delete process.env.TINYFISH_API_KEY;
  t.after(() => {
    if (original === undefined) delete process.env.TINYFISH_API_KEY;
    else process.env.TINYFISH_API_KEY = original;
  });
  return { root, configFile: path.join(root, 'config.json') };
}

test('search uses the official GET contract and preserves ranked results and metadata', async () => {
  const body = { query: 'a & b', results: [result], total_results: 1, page: 1 };
  const { client, calls } = fixture(() => json(body));
  assert.deepEqual(await client.search('a & b', 2.9), body);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.search.tinyfish.ai/?query=a+%26+b&recency_minutes=2880');
  assert.equal(calls[0].init.method, 'GET');
  assert.deepEqual(calls[0].init.headers, { 'X-API-Key': 'fixture-key' });
  assert.equal(calls[0].init.body, undefined);
  assert.equal(calls[0].init.redirect, 'error');
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test('recency uses whole days, clamps positive values to 1..3650 days and omits nonpositive values', async () => {
  const { client, calls } = fixture();
  for (const [days, minutes] of [[undefined, null], [0, null], [-1, null], [0.2, '1440'], [1, '1440'], [3651, '5256000']]) {
    await client.search('query', days);
    assert.equal(new URL(calls.at(-1).url).searchParams.get('recency_minutes'), minutes);
  }
});

test('search allows empty result sets but rejects blank queries and malformed or credential-bearing results', async () => {
  assert.deepEqual(await fixture(() => json({ results: [] })).client.search('query'), { results: [] });
  const { client, calls } = fixture();
  await assert.rejects(client.search('  '), /query.*empty/i);
  assert.equal(calls.length, 0);
  for (const body of [{}, { results: {} }, { results: [null] }, { results: [{ ...result, snippet: 1 }] },
    { results: [{ ...result, url: 'https://user:secret@example.com/' }] }]) {
    await assert.rejects(fixture(() => json(body)).client.search('query'), /invalid|credentials/i);
  }
});

test('fetch sends the exact markdown POST contract and returns one page with its final URL', async () => {
  const { client, calls } = fixture(() => json({ results: [page], errors: [] }));
  assert.deepEqual(await client.fetch('example.com/source'), page);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.fetch.tinyfish.ai');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.redirect, 'error');
  assert.deepEqual(calls[0].init.headers, { 'X-API-Key': 'fixture-key', 'Content-Type': 'application/json' });
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    urls: ['https://example.com/source'], format: 'markdown', per_url_timeout_ms: 20000,
  });
});

test('optional search snippets and page titles or final URLs get defaults without losing valid content', async () => {
  const { snippet, ...withoutSnippet } = result;
  assert.equal((await fixture(() => json({ results: [withoutSnippet] })).client.search('query')).results[0].snippet, '');
  for (const optional of [{}, { title: null, final_url: null }]) {
    const body = { url: page.url, text: page.text, ...optional };
    assert.deepEqual(await fixture(() => json({ results: [body] })).client.fetch(page.url), {
      ...body, title: '', final_url: page.url,
    });
  }
});

test('fetch rejects disallowed targets before transport without resolving hostnames locally', async (t) => {
  t.mock.method(require('dns/promises'), 'lookup', async () => { throw new Error('Local DNS must not run'); });
  const { client, calls } = fixture(() => json({ results: [page], errors: [] }));
  for (const url of ['', 'http://example.com', 'ftp://example.com', 'file:///etc/passwd',
    'https://user:secret@example.com', 'localhost', 'https://sub.localhost.', 'https://printer.local',
    'https://127.0.0.1', 'https://0x7f000001', 'https://10.0.0.1', 'https://100.64.0.1',
    'https://169.254.169.254', 'https://172.16.0.1', 'https://192.168.1.1', 'https://198.18.0.1',
    'https://192.0.2.1', 'https://224.0.0.1', 'https://[::1]', 'https://[fe80::1]',
    'https://[fc00::1]', 'https://[::ffff:127.0.0.1]', 'https://[2001:db8::1]']) {
    await assert.rejects(client.fetch(url), /URL|HTTPS|public|credentials/i, url);
  }
  assert.equal(calls.length, 0);
  await client.fetch('https://example.com/source');
  await client.fetch('https://8.8.8.8/');
  await client.fetch('https://[2606:4700:4700::1111]/');
  assert.equal(calls.length, 3);
});

test('fetch fails for partial errors, missing or empty text, malformed results and returned credentials', async () => {
  for (const body of [
    { results: [page], errors: [{ url: page.url, message: 'upstream failed' }] },
    { results: [] }, { results: [page, page] }, { results: [{ ...page, text: undefined }] },
    { results: [{ ...page, text: ' \n ' }] }, { results: [{ ...page, final_url: 'invalid' }] },
    { results: [{ ...page, url: 'https://user:secret@example.com/' }] },
    { results: [{ ...page, final_url: 'https://user:secret@example.com/' }] },
  ]) {
    const { client, calls } = fixture(() => json(body));
    await assert.rejects(client.fetch(page.url), /errors|text|invalid|credentials/i);
    assert.equal(calls.length, 1);
  }
});

test('fetch rejects page-level errors and non-success or malformed HTTP statuses', async () => {
  for (const extra of [
    { error: 'upstream failed' }, { errors: ['upstream failed'] },
    { status_code: 404 }, { status_code: 503 }, { status_code: 302 },
    { status_code: '200' }, { status_code: null }, { status_code: 99 }, { status_code: 600 },
  ]) {
    const { client, calls } = fixture(() => json({ results: [{ ...page, ...extra }], errors: [] }));
    await assert.rejects(client.fetch(page.url), /page.*errors|HTTP|status_code/i);
    assert.equal(calls.length, 1);
  }
  const { status_code, ...withoutStatus } = page;
  assert.deepEqual(await fixture(() => json({ results: [withoutStatus] })).client.fetch(page.url), withoutStatus);
  assert.equal((await fixture(() => json({ results: [{ ...page, status_code: 201 }] })).client.fetch(page.url)).status_code, 201);
});

test('explicit keys, including empty strings, override environment and CLI configuration', async (t) => {
  const { configFile } = configFixture(t);
  fs.writeFileSync(configFile, '{broken');
  process.env.TINYFISH_API_KEY = 'environment-key';
  const explicit = fixture(undefined, { apiKey: 'explicit-key', configFile });
  assert.equal(explicit.client.isConfigured(), true);
  await explicit.client.search('query');
  assert.equal(explicit.calls[0].init.headers['X-API-Key'], 'explicit-key');
  const empty = fixture(undefined, { apiKey: '', configFile });
  assert.equal(empty.client.isConfigured(), false);
  await assert.rejects(empty.client.search('query'), /API key.*not configured/);
  await assert.rejects(empty.client.fetch(page.url), /API key.*not configured/);
  assert.equal(empty.calls.length, 0);
  const environment = fixture(undefined, { apiKey: undefined, configFile });
  await environment.client.search('query');
  assert.equal(environment.calls[0].init.headers['X-API-Key'], 'environment-key');
});

test('canonical CLI configuration is read without copying credentials; absent keys remain unconfigured', async (t) => {
  const { root, configFile } = configFixture(t);
  const missing = fixture(undefined, { apiKey: undefined, configFile });
  assert.equal(missing.client.isConfigured(), false);
  await assert.rejects(missing.client.search('query'), /API key.*not configured/);
  assert.equal(missing.calls.length, 0);
  fs.mkdirSync(path.join(root, '.tinyfish'));
  const canonical = path.join(root, '.tinyfish/config.json');
  const text = JSON.stringify({ api_key: 'cli-fixture-key', other: 'preserved' });
  fs.writeFileSync(canonical, text);
  t.mock.method(os, 'homedir', () => root);
  const cli = fixture(undefined, { apiKey: undefined });
  assert.equal(cli.client.isConfigured(), true);
  await cli.client.search('query');
  assert.equal(cli.calls[0].init.headers['X-API-Key'], 'cli-fixture-key');
  assert.equal(fs.readFileSync(canonical, 'utf8'), text);
  const custom = fixture(undefined, { apiKey: undefined, configFile: canonical });
  assert.equal(custom.client.isConfigured(), true);
});

test('broken CLI JSON, invalid key types and filesystem errors are visible', async (t) => {
  const { root, configFile } = configFixture(t);
  const { client, calls } = fixture(undefined, { apiKey: undefined, configFile });
  for (const text of ['{broken', 'null', '[]', '{"api_key":123}']) {
    fs.writeFileSync(configFile, text);
    assert.throws(() => client.isConfigured(), /Invalid TinyFish configuration/);
    await assert.rejects(client.search('query'), /Invalid TinyFish configuration/);
  }
  for (const text of ['{}', '{"api_key":""}']) {
    fs.writeFileSync(configFile, text);
    assert.equal(client.isConfigured(), false);
  }
  const directory = fixture(undefined, { apiKey: undefined, configFile: root }).client;
  assert.throws(() => directory.isConfigured(), /Cannot read TinyFish configuration/);
  assert.equal(calls.length, 0);
});

test('HTTP, invalid JSON, service errors and transport failures never trigger another request', async () => {
  for (const [response, error] of [
    [() => json({ error: 'unauthorized' }, { status: 401 }), /HTTP 401/],
    [() => new Response('', { status: 302 }), /HTTP 302/],
    [() => new Response('not JSON'), /invalid JSON/],
    [() => json(null), /expected an object/],
    [() => json({ results: [result], errors: ['service unavailable'] }), /service.*errors/i],
    [() => json({ results: [result], error: 'service unavailable' }), /service.*errors/i],
    [() => { throw new Error('transport failed'); }, /transport failed/],
  ]) {
    for (const operation of ['search', 'fetch']) {
      const { client, calls } = fixture(response);
      await assert.rejects(client[operation](operation === 'search' ? 'query' : page.url), error);
      assert.equal(calls.length, 1);
    }
  }
});

test('service diagnostics preserve short error codes or messages and redact only the active API key', async () => {
  for (const body of [
    { errors: [{ code: 'page_not_found', message: 'key fixture-key was rejected', ignored: { secret: 'never serialize' } }] },
    { error: { code: 'page_not_found', message: 'key fixture-key was rejected', ignored: 'never serialize' } },
    { errors: [{ error: 'page_not_found: fixture-key' }] },
    { error: 'page_not_found: fixture-key' },
  ]) {
    const { client, calls } = fixture(() => json(body));
    await assert.rejects(client.fetch(page.url), (error) => {
      assert.match(error.message, /page_not_found/);
      assert.doesNotMatch(error.message, /fixture-key|never serialize|\[object Object\]/);
      assert.match(error.message, /\[REDACTED\]/);
      return true;
    });
    assert.equal(calls.length, 1);
  }
});

test('pre-abort and cancellation during either API request reject explicitly', async () => {
  for (const operation of ['search', 'fetch']) {
    const controller = new AbortController();
    const reason = new Error('caller cancelled');
    const { client, calls } = fixture(() => { controller.abort(reason); return new Promise(() => {}); });
    const args = operation === 'search' ? ['query', undefined, controller.signal] : [page.url, controller.signal];
    await assert.rejects(client[operation](...args), (error) => error === reason);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.signal.aborted, true);
    await assert.rejects(client[operation](...args), (error) => error === reason);
    assert.equal(calls.length, 1);
  }
});

test('the fixed 30-second deadline covers stalled requests and response bodies', async (t) => {
  let timeout;
  t.mock.method(AbortSignal, 'timeout', (milliseconds) => {
    assert.equal(milliseconds, 30000);
    return timeout.signal;
  });
  for (const stalledBody of [false, true]) {
    timeout = new AbortController();
    let cancelled = false;
    const { client } = fixture(() => {
      if (!stalledBody) return new Promise(() => {});
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(Buffer.from('{"results":[')); },
        cancel() { cancelled = true; },
      }));
    });
    const pending = client.search('query');
    await new Promise((resolve) => setImmediate(resolve));
    timeout.abort(new DOMException('TinyFish timed out', 'TimeoutError'));
    await assert.rejects(pending, (error) => error.name === 'TimeoutError');
    assert.equal(cancelled, stalledBody);
  }
});

test('caller cancellation during response streaming cancels the reader instead of returning partial JSON', async () => {
  const caller = new AbortController();
  let cancelled = false;
  const { client } = fixture(() => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('{"results":[')); },
    cancel() { cancelled = true; },
  })));
  const pending = client.search('query', undefined, caller.signal);
  await new Promise((resolve) => setImmediate(resolve));
  caller.abort();
  await assert.rejects(pending, (error) => error.name === 'AbortError');
  assert.equal(cancelled, true);
});

test('responses are bounded by streamed bytes, including absent or understated Content-Length', async () => {
  for (const declared of [undefined, '1', String(8 * 1024 * 1024 + 1)]) {
    let cancelled = false;
    const { client } = fixture(() => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.alloc(4 * 1024 * 1024, 32));
        controller.enqueue(Buffer.alloc(4 * 1024 * 1024 + 1, 32));
      },
      cancel() { cancelled = true; },
    }), { headers: declared ? { 'content-length': declared } : {} }));
    await assert.rejects(client.search('query'), /8 MiB limit/);
    assert.equal(cancelled, true);
  }
});

test('exactly 8 MiB of valid JSON is accepted', async () => {
  const content = '{"results":[]}';
  const body = content + ' '.repeat(8 * 1024 * 1024 - Buffer.byteLength(content));
  assert.deepEqual(await fixture(() => new Response(body)).client.search('query'), { results: [] });
});
