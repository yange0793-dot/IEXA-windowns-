'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { AgentRuntime } = require('../dist/main/runtime/AgentRuntime');
const { McpManager } = require('../dist/main/mcp/McpManager');
const { ToolRuntime } = require('../dist/main/runtime/ToolRuntime');

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iexa-tool-boundaries-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('job output remains isolated by session and by stable job ID when protocol IDs repeat', () => {
  const source = fs.readFileSync(path.join(__dirname, '../dist/main/server.js'), 'utf8');
  const start = source.indexOf('const jobOutputs =');
  const end = source.indexOf('function createTurnJob(', start);
  assert.ok(start > 0 && end > start);
  const jobs = [
    { id: 'job_a_old', sessionId: 'A', toolId: 'call_same', toolName: 'shell_execute', title: 'A', status: 'completed' },
    { id: 'job_b', sessionId: 'B', toolId: 'call_same', toolName: 'shell_execute', title: 'B', status: 'completed' },
  ];
  const context = vm.createContext({ Buffer, loadJobs: () => jobs });
  vm.runInContext(source.slice(start, end), context);
  const bridge = vm.runInContext('jobBridge', context);
  const remember = context.rememberJobOutput;
  remember('call_same', 'A', 'shell_execute', 'OUTPUT_A_OLD', true);
  remember('call_same', 'B', 'shell_execute', 'OUTPUT_B_PRIVATE', true);
  jobs.push({ ...jobs[0], id: 'job_a_new' });
  remember('call_same', 'A', 'shell_execute', 'OUTPUT_A_NEW', true);
  assert.equal(bridge.output('A', 'job_a_old').output, 'OUTPUT_A_OLD');
  assert.equal(bridge.output('A', 'call_same').output, 'OUTPUT_A_NEW');
  assert.equal(bridge.output('B', 'call_same').output, 'OUTPUT_B_PRIVATE');
  assert.equal(bridge.output('A', 'job_b'), null);
  assert.equal(bridge.output('B', 'job_a_new'), null);
});

test('real child runtime can recover long output through its own job bridge', async t => {
  const root = temporary(t);
  fs.writeFileSync(path.join(root, 'large.txt'), 'HEAD\n' + 'x'.repeat(40000) + '\nCHILD_END');
  let childRecovered = false;
  const provider = { name: 'fixture', model: 'fixture', defaultMaxTokens: 1000,
    async *streamMessage(messages, system) {
      const results = messages.flatMap(message => message.parts).filter(part => part.type === 'toolResult');
      let call;
      if (system.includes('You are sub-agent')) {
        if (!results.length) call = { id: 'child_read', name: 'file_read', args: { path: 'large.txt', max_length: 120000 } };
        else if (!results.some(result => result.name === 'job_output')) {
          const saved = results[0].content.match(/job_output job_id=("(?:[^"\\]|\\.)*")/);
          assert.ok(saved, 'A child receives a recoverable stored ID');
          call = { id: 'child_recover', name: 'job_output', args: { job_id: JSON.parse(saved[1]), max_length: 120000 } };
        } else {
          const result = results.find(item => item.name === 'job_output');
          assert.equal(result.isError, false, result.content);
          assert.ok(result.content.length > 40000);
          assert.match(result.content, /CHILD_END/);
          childRecovered = true;
        }
      } else if (!results.length) call = { id: 'spawn', name: 'spawn_agent', args: { message: 'Read the local fixture and recover the full output.' } };
      else if (!results.some(result => result.name === 'wait_agent')) {
        call = { id: 'wait', name: 'wait_agent', args: { ids: [JSON.parse(results[0].content).id], timeout_ms: 2000 } };
      }
      if (call) {
        yield { type: 'toolCallComplete', ...call };
        yield { type: 'done', stopReason: 'toolUse' };
      } else {
        yield { type: 'textDelta', text: 'RECOVERED' };
        yield { type: 'done', stopReason: 'endTurn' };
      }
    },
  };
  const runtime = new AgentRuntime({ sessionId: 'root', provider, workspaceDir: root, memoryDir: path.join(root, 'memory'),
    memoryEnabled: false, permissionMode: 'full', subAgentDir: path.join(root, 'agents') });
  t.after(async () => { runtime.cancel(); await runtime.settleBackground(); });
  const noop = () => {};
  await runtime.run({ message: 'Delegate a tool output check.', tools: runtime.toolDefinitions(),
    callbacks: { onTextDelta: noop, onThinkingDelta: noop, onToolCallStart: noop, onToolInputDelta: noop,
      onToolCallComplete: noop, onToolResult: (_id, result) => assert.equal(result.success, true, result.output),
      onUsage: noop, onContext: noop, onDone: noop, onError: error => assert.fail(error), onCancelled: () => assert.fail('cancelled') } });
  await runtime.settleBackground();
  assert.equal(childRecovered, true);
  const manager = runtime.getSubAgents();
  const child = manager.list()[0];
  const bridge = manager.jobBridge(child.id);
  assert.ok(bridge.output(child.id, 'child_read').output.includes('CHILD_END'));
  assert.equal(bridge.output('another-child', 'child_read'), null);
  assert.deepEqual(bridge.list('another-child', 10), []);
});

test('native MCP schema allows a required nullable value and rejects missing or invalid values', async t => {
  const root = temporary(t);
  const script = path.join(root, 'mcp.cjs');
  const schema = { type: 'object', properties: { value: { type: ['string', 'null'], enum: ['ok', null] } },
    required: ['value'], additionalProperties: false };
  fs.writeFileSync(script, `
const readline=require('node:readline');
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);if(m.id===undefined)return;
 const result=m.method==='initialize'?{serverInfo:{name:'fixture'}}:
 m.method==='tools/list'?{tools:[{name:'nullable',description:'Nullable fixture',inputSchema:${JSON.stringify(schema)}}]}:
 m.method==='resources/list'?{resources:[]}:
 {content:[{type:'text',text:JSON.stringify(m.params.arguments)}]};
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');
});`);
  const manager = new McpManager(path.join(root, 'mcp.json'));
  const server = manager.add({ name: 'fixture', transport: 'stdio', command: process.execPath, args: [script], enabled: true });
  t.after(() => manager.disconnect(server.id));
  const connected = await manager.connect(server.id);
  assert.equal(connected.status, 'connected');
  const runtime = new ToolRuntime({ workspaceDir: root, memoryDir: path.join(root, 'memory'), permissionMode: 'full' });
  runtime.registerDynamicTool({ name: 'mcp_nullable', description: 'Nullable MCP fixture', parameters: {},
    required: [], inputSchema: connected.tools[0].inputSchema }, async (args, context) => {
    const result = await manager.callTool(server.id, 'nullable', args, context.signal);
    return { success: true, output: result.content[0].text };
  });
  runtime.beginRun();
  let index = 0;
  const run = args => runtime.execute('mcp_nullable', args, {
    sessionId: 'fixture', toolCallId: `call_${++index}`, workspaceDir: root, signal: new AbortController().signal,
  });
  assert.equal((await run({ value: null })).output, '{"value":null}');
  assert.equal((await run({ value: 'ok' })).success, true);
  assert.equal((await run({})).success, false);
  assert.equal((await run({ value: 5 })).success, false);
  assert.equal((await run({ value: 'ok', extra: true })).success, false);
});

test('desktop transport timeout survives the managed control wrapper', async () => {
  const { DesktopControlSession } = require('../dist/main/tools/desktop/DesktopControlSession');
  const { DesktopControlScheduler } = require('../dist/main/tools/desktop/DesktopControlScheduler');
  const session = new DesktopControlSession(async () => ({
    success: false, timedOut: true, output: 'fixture transport timed out',
  }), new DesktopControlScheduler());
  const result = await session.execute({ action: 'list_windows' }, undefined, { owner: 'fixture' });
  assert.equal(result.success, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.cancelled, false);
  assert.match(result.output, /fixture transport timed out/);
});

test('native agent discovery is published only after renderer cookie initialization succeeds', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../electron-entry.js'), 'utf8');
  const ts = require('typescript');
  const tree = ts.createSourceFile('entry.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const startup = ['setDesktopSessionCookie', 'startBackendServer'].map(name => {
    const fn = tree.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
    assert.ok(fn, name + ' is present in the desktop entry');
    return fn.getText(tree);
  }).join('\n');
  let published = false, cookieStarted = false, release;
  const cookie = new Promise(resolve => { release = resolve; });
  const server = {};
  const context = vm.createContext({
    __dirname: '/', path, PORT: 12345, LOOPBACK_HOST: '127.0.0.1', server: null,
    console: { log() {}, warn() {}, error() {} }, app: {}, setTimeout, clearTimeout,
    workspaceFile: name => '/fixture/' + name,
    session: { defaultSession: { cookies: { set: () => { cookieStarted = true; return cookie; } } } },
    require: name => name.includes('local-agent-endpoint') ? { publishAgentEndpoint: () => { published = true; } } : {
      startServer: async () => server, getServerCredentials: () => ({ token: 'fixture', cookieName: 'cookie' }),
    },
  });
  vm.runInContext(startup, context);
  const pending = context.startBackendServer();
  try {
    await Promise.resolve();
    assert.equal(cookieStarted, true);
    assert.equal(context.server, server, 'shutdown owns the server while authentication is pending');
    assert.equal(published, false, 'discovery waits for desktop authentication');
  } finally {
    release();
    await pending;
  }
  assert.equal(published, true);
});
