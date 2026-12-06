'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { makeAgentTools } = require('../dist/main/tools/ToolDefinitions');
const { DesktopAgent } = require('../dist/main/tools/DesktopAgent');
const { ToolRegistry } = require('../dist/main/runtime/ToolRegistry');

test('advertised platform backends reject unavailable interpreters before execution', () => {
  const definitions = makeAgentTools(true, { shellSession: true });
  const registry = new ToolRegistry();
  for (const definition of definitions) registry.register({ ...definition, risk: 'low', execute: async () => ({ output: 'fixture', success: true }) });
  if (process.platform !== 'win32') {
    assert.throws(() => registry.validate('shell_execute', { tool_title: 'fixture', command: 'echo test', shell: 'powershell' }), /shell/);
    assert.throws(() => registry.validate('shell_session', { tool_title: 'fixture', action: 'open', shell: 'cmd' }), /shell/);
    assert.throws(() => registry.validate('desktop_control', { tool_title: 'fixture', action: 'observe', backend: 'native' }), /backend/);
    assert.doesNotThrow(() => registry.validate('desktop_control', { tool_title: 'fixture', action: 'list_windows', backend: 'chromium-cdp', cdpEndpoint: 'http://127.0.0.1:9222' }));
  }
  const read = definitions.find(tool => tool.name === 'file_read');
  assert.equal(read.parameters.max_length.maximum, 120000);
});

test('non-Windows native desktop startup reports platform support before touching helpers', { skip: process.platform === 'win32' }, async () => {
  const agent = new DesktopAgent();
  agent.stopIncompatibleHelper = async () => assert.fail('Unavailable backend must not touch another helper');
  await assert.rejects(agent.start(), /Native Windows desktop control is unavailable/);
});
