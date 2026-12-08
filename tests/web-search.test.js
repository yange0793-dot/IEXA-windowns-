const {test}=require('node:test'),assert=require('node:assert/strict');const {WebSearch}=require('../dist/main/tools/ToolExecutors');
const fake=(handler)=>new WebSearch({fetch:async input=>handler(input)});
test('web search parses ranked results and returns source metadata without executing result URLs',async()=>{const search=fake(input=>({url:input,status:200,statusText:'OK',headers:{'content-type':'text/html'},body:Buffer.from('<li class=\"b_algo\"><h2><a href=\"https://example.com/a\">A title</a></h2><p>A snippet</p></li><li class=\"b_algo\"><h2><a href=\"https://example.org/b\">B title</a></h2><p>B snippet</p></li>')}));const result=await search.search('codex',2);assert.equal(result.success,true);assert.match(result.output,/A title/);assert.equal(result.metadata.results.length,2);assert.equal(result.metadata.results[0].domain,'example.com');});
test('web search discards result URLs containing embedded credentials',async()=>{const search=fake(input=>({url:input,status:200,statusText:'OK',headers:{'content-type':'text/html'},body:Buffer.from('<li class="b_algo"><h2><a href="https://user:pass@example.com/private">Credential</a></h2><p>secret</p></li><li class="b_algo"><h2><a href="https://example.org/public">Public</a></h2><p>ok</p></li>')}));const result=await search.search('credentials',8);assert.equal(result.success,true);assert.equal(result.metadata.results.length,1);assert.equal(result.metadata.results[0].domain,'example.org');assert.doesNotMatch(result.output,/user:pass|Credential/);});
test('web search fails over providers when first source is blocked',async()=>{let calls=0;const search=fake(input=>{calls++;return{url:input,status:calls===1?403:200,statusText:'Blocked',headers:{'content-type':'text/html'},body:Buffer.from(calls>1?'<li class=\"b_algo\"><h2><a href=\"https://example.com\">Fallback Result</a></h2><p>Fallback</p></li>':'')}});const result=await search.search('fallback');assert.equal(result.success,true);assert.ok(calls>=2);assert.match(result.output,/Fallback/);assert.match(result.output,/HTTP 403/);assert.deepEqual(result.metadata.failures,['html.duckduckgo.com: HTTP 403']);});
test('web search rejects empty queries and honors cancellation',async()=>{const search=fake(()=>({url:'',status:200,statusText:'OK',headers:{},body:Buffer.from('')}));assert.equal((await search.search('')).success,false);const controller=new AbortController();controller.abort();const result=await search.search('query',8,undefined,controller.signal);assert.equal(result.success,false);});

test('DuckDuckGo protocol-relative redirects return the decoded source URL', async () => {
  const calls = [];
  const search = fake(input => {
    calls.push(input);
    return {
    url: input,
    status: input.includes('duckduckgo.com') ? 200 : 403,
    statusText: 'OK',
    headers: { 'content-type': 'text/html' },
    body: Buffer.from([
      '<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.iana.org%2Fdomains%2Freserved&amp;rut=recorded">IANA-managed Reserved Domains</a>',
      '<a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.iana.org%2Fdomains%2Freserved">These <b>domains</b> are maintained for documentation purposes.</a>',
      '<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fuser%3Apass%40example.com">Invalid credentials</a>',
      '<a class="result__snippet">Must be discarded</a>',
      '<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=javascript%3Aalert(1)">Invalid protocol</a>',
      '<a class="result__snippet">Must be discarded</a>',
    ].join('\n')),
    };
  });
  const result = await search.search('IANA reserved example domains', 3);
  assert.equal(result.success, true, result.output);
  assert.equal(result.metadata.provider, 'html.duckduckgo.com');
  assert.equal(calls.length, 1, 'the verified provider is tried before fallback sources');
  assert.deepEqual(result.metadata.results, [{
    title: 'IANA-managed Reserved Domains',
    url: 'https://www.iana.org/domains/reserved',
    domain: 'www.iana.org',
    snippet: 'These domains are maintained for documentation purposes.',
  }]);
});
