'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { WebSearch, BrowserFetch } = require('../dist/main/tools/ToolExecutors');

const directNetwork = { fetch: async () => { throw new Error('Unexpected direct target request'); } };

test('web_search preserves its public interface while returning TinyFish ranked sources', async () => {
  const calls = [];
  const service = {
    isConfigured: () => true,
    search: async (...args) => {
      calls.push(args);
      return { total_results: 10, results: [
        { title: 'Official guide', url: 'https://example.com/guide', snippet: 'Current guide' },
        { title: 'Second result', url: 'https://example.org/news', snippet: 'News' },
      ] };
    },
  };
  const signal = new AbortController().signal;
  const result = await new WebSearch(directNetwork, service).search(' official guide ', 1, 7, signal);
  assert.equal(result.success, true);
  assert.deepEqual(calls, [['official guide', 7, signal]]);
  assert.equal(result.metadata.provider, 'tinyfish');
  assert.equal(result.metadata.totalResults, 10);
  assert.equal(result.metadata.results.length, 1);
  assert.equal(result.metadata.results[0].domain, 'example.com');
  assert.match(result.output, /Official guide[\s\S]*https:\/\/example.com\/guide/);
  assert.doesNotMatch(result.output, /Second result/);
});

test('an empty TinyFish search is a valid result and provider errors remain failures', async () => {
  const empty = new WebSearch(directNetwork, { isConfigured: () => true, search: async () => ({ results: [] }) });
  assert.equal((await empty.search('empty')).success, true);
  const broken = new WebSearch(directNetwork, { isConfigured: () => true, search: async () => { throw new Error('HTTP 401'); } });
  const result = await broken.search('query');
  assert.equal(result.success, false);
  assert.equal(result.error, 'TINYFISH_SEARCH_FAILED');
  assert.match(result.output, /HTTP 401/);
  assert.doesNotMatch(result.output, /Unexpected direct target/);
});

test('browser_fetch returns extracted Markdown, the final URL, and its existing output limit', async () => {
  const signal = new AbortController().signal;
  const calls = [];
  const service = {
    isConfigured: () => true,
    fetch: async (...args) => {
      calls.push(args);
      return { url: 'https://example.com', final_url: 'https://example.com/guide', title: 'Guide', text: 'abcdef' };
    },
  };
  const result = await new BrowserFetch(directNetwork, service).fetch('https://example.com', 3, signal);
  assert.equal(result.success, true);
  assert.deepEqual(calls, [['https://example.com', signal]]);
  assert.equal(result.metadata.provider, 'tinyfish');
  assert.equal(result.metadata.url, 'https://example.com/guide');
  assert.match(result.output, /URL: https:\/\/example.com\/guide/);
  assert.match(result.output, /abc\n\n\[Content truncated/);
  assert.match(result.output, /Extraction: successful/);
  assert.doesNotMatch(result.output, /Status:/);
  assert.doesNotMatch(result.output, /abcdef/);
});

test('browser_fetch shows the reported page status without inventing one for extracted content', async () => {
  const service = {
    isConfigured: () => true,
    fetch: async () => ({ url: 'https://example.com', final_url: 'https://example.com', title: 'Created', text: 'body', status_code: 201 }),
  };
  const result = await new BrowserFetch(directNetwork, service).fetch('https://example.com');
  assert.equal(result.success, true);
  assert.match(result.output, /Status: 201/);
  assert.equal(result.metadata.statusCode, 201);
});

test('browser_fetch reports TinyFish extraction errors without a direct-network retry', async () => {
  const service = { isConfigured: () => true, fetch: async () => { throw new Error('page_not_found'); } };
  const result = await new BrowserFetch(directNetwork, service).fetch('https://example.com/missing');
  assert.equal(result.success, false);
  assert.equal(result.error, 'TINYFISH_FETCH_FAILED');
  assert.match(result.output, /page_not_found/);
});

test('unconfigured TinyFish preserves the existing direct-network behavior', async () => {
  let requests = 0;
  const network = { fetch: async url => {
    requests++;
    return { url, status: 200, statusText: 'OK', headers: { 'content-type': 'text/plain' }, body: Buffer.from('Direct page') };
  } };
  const result = await new BrowserFetch(network, { isConfigured: () => false }).fetch('https://example.com');
  assert.equal(result.success, true);
  assert.equal(requests, 1);
  assert.match(result.output, /Direct page/);
});
