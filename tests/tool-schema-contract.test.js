'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { OpenAIProvider } = require('../dist/main/providers/OpenAIProvider');
const { AnthropicProvider } = require('../dist/main/providers/AnthropicProvider');
const { GeminiProvider } = require('../dist/main/providers/GeminiProvider');
const { ToolRegistry } = require('../dist/main/runtime/ToolRegistry');
const { makeAgentTools } = require('../dist/main/tools/ToolDefinitions');

const tools = [
  ...makeAgentTools(false).filter(tool => ['desktop_control', 'todo_write', 'ask_user'].includes(tool.name)),
  {
    name: 'empty_contract', description: 'Explicitly empty object.', required: ['closed'],
    parameters: { closed: { type: 'object', description: 'No fields.', properties: {} } },
  },
  { name: 'no_arguments', description: 'No arguments.', parameters: {}, required: [] },
];
const config = {
  model: 'fixture-model', name: 'fixture', apiKey: 'fixture-key',
  baseURL: 'https://provider.invalid', thinkingLevel: 'off', userAgent: 'SchemaContract/1',
};
const variants = [
  {
    name: 'OpenAI Chat Completions', create: () => new OpenAIProvider(config),
    schemas: body => Object.fromEntries(body.tools.map(tool => [tool.function.name, tool.function.parameters])),
  },
  {
    name: 'OpenAI Responses', create: () => new OpenAIProvider({ ...config, apiMode: 'responses' }),
    schemas: body => Object.fromEntries(body.tools.map(tool => [tool.name, tool.parameters])),
  },
  {
    name: 'Anthropic Messages', create: () => new AnthropicProvider(config),
    schemas: body => Object.fromEntries(body.tools.map(tool => [tool.name, tool.input_schema])),
  },
];

async function serialize(t, provider, definitions = tools) {
  const previousRelay = process.env.IEXA_MIXROUTER_URL;
  delete process.env.IEXA_MIXROUTER_URL;
  t.after(() => {
    if (previousRelay === undefined) delete process.env.IEXA_MIXROUTER_URL;
    else process.env.IEXA_MIXROUTER_URL = previousRelay;
  });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = new Request(input, init);
    calls.push({ url: request.url, headers: request.headers, body: JSON.parse(await request.text()) });
    return new Response(
      'data: {"type":"response.completed","response":{"status":"completed"}}\n\n' +
      'data: {"type":"message_stop"}\n\n' +
      'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
  });
  const originalTools = JSON.stringify(definitions);
  const events = [];
  for await (const event of provider.streamMessage(
    [{ role: 'user', parts: [{ type: 'text', text: 'Use a tool.' }] }], 'system', definitions, 1024,
  )) events.push(event);
  assert.equal(calls.length, 1);
  assert.equal(events.at(-1).type, 'done');
  assert.equal(JSON.stringify(definitions), originalTools, 'serialization must not mutate registry definitions');
  assert.equal(calls[0].headers.get('user-agent'), config.userAgent);
  return calls[0];
}

function registry() {
  const value = new ToolRegistry();
  for (const tool of tools) value.register({
    ...tool, risk: 'low', parallelSafe: true, cancellable: false, requiresApproval: false,
    execute: async () => ({ success: true, output: 'unused' }),
  });
  return value;
}

for (const variant of variants) {
  test(`${variant.name} serializes closed schemas matching registry validation and keeps batch actions open`, async t => {
    const { body, headers } = await serialize(t, variant.create());
    const schemas = variant.schemas(body);
    for (const tool of tools) {
      assert.equal(schemas[tool.name].type, 'object');
      assert.equal(schemas[tool.name].additionalProperties, false, `${tool.name} top-level arguments`);
      assert.deepEqual(schemas[tool.name].required, tool.required);
    }
    const desktop = schemas.desktop_control.properties;
    const todos = schemas.todo_write.properties.todos.items;
    const question = schemas.ask_user.properties.questions.items;
    assert.equal(desktop.target.additionalProperties, false);
    assert.equal(todos.additionalProperties, false);
    assert.equal(question.additionalProperties, false);
    assert.equal(question.properties.options.items.additionalProperties, false);
    assert.equal(schemas.empty_contract.properties.closed.additionalProperties, false);
    assert.deepEqual(schemas.no_arguments.properties, {});
    assert.deepEqual(todos.required, ['content', 'status']);
    assert.deepEqual(todos.properties.status.enum, ['pending', 'in_progress', 'completed']);
    assert.equal(Object.hasOwn(desktop.actions.items, 'properties'), false);
    assert.equal(Object.hasOwn(desktop.actions.items, 'additionalProperties'), false);
    assert.equal(Object.hasOwn(desktop.action, 'additionalProperties'), false);
    assert.equal(Object.hasOwn(desktop.actions, 'additionalProperties'), false);

    const runtime = registry();
    const batch = {
      tool_title: 'Batch', action: 'batch', target: { name: 'Save', role: 'button' },
      actions: [{ action: 'click', target: { name: 'Save', extra: { values: [1, true, null] } } }],
    };
    assert.doesNotThrow(() => runtime.validate('desktop_control', structuredClone(batch)));
    assert.doesNotThrow(() => runtime.validate('todo_write', { todos: [{ content: 'Task', status: 'pending' }] }));
    assert.doesNotThrow(() => runtime.validate('ask_user', {
      tool_title: 'Ask', questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }] }],
    }));
    assert.doesNotThrow(() => runtime.validate('empty_contract', { closed: {} }));
    assert.doesNotThrow(() => runtime.validate('no_arguments', {}));
    for (const [name, args, expected] of [
      ['desktop_control', { ...batch, unknown: true }, /Unknown argument: unknown/],
      ['desktop_control', { ...batch, target: { name: 'Save', unknown: true } }, /Unknown argument: target\.unknown/],
      ['todo_write', { todos: [{ content: 'Task', status: 'pending', unknown: true }] }, /Unknown argument: todos\[0\]\.unknown/],
      ['ask_user', { tool_title: 'Ask', questions: [{ question: 'Proceed?', options: [{ label: 'Yes', unknown: true }] }] },
        /Unknown argument: questions\[0\]\.options\[0\]\.unknown/],
      ['empty_contract', { closed: { unknown: true } }, /Unknown argument: closed\.unknown/],
      ['no_arguments', { unknown: true }, /Unknown argument: unknown/],
    ]) assert.throws(() => runtime.validate(name, structuredClone(args)), expected);

    assert.equal(body.model, config.model);
    if (variant.name === 'Anthropic Messages') {
      assert.equal(headers.get('x-api-key'), config.apiKey);
      assert.equal(headers.get('anthropic-version'), '2023-06-01');
    } else {
      assert.equal(headers.get('authorization'), `Bearer ${config.apiKey}`);
    }
  });
}

test('Gemini serialization retains its existing types and omits closure throughout the shared helper', async t => {
  const { body } = await serialize(t, new GeminiProvider(config));
  const declarations = body.tools[0].functionDeclarations;
  const schemas = Object.fromEntries(declarations.map(tool => [tool.name, tool.parameters]));
  assert.equal(JSON.stringify(declarations).includes('"additionalProperties"'), false);
  assert.equal(schemas.desktop_control.type, 'object');
  assert.equal(schemas.desktop_control.properties.target.type, 'OBJECT');
  assert.equal(schemas.desktop_control.properties.target.properties.name.type, 'string');
  assert.equal(schemas.todo_write.properties.todos.type, 'ARRAY');
  assert.equal(schemas.todo_write.properties.todos.items.type, 'object');
  assert.deepEqual(schemas.todo_write.properties.todos.items.required, ['content', 'status']);
  assert.deepEqual(schemas.empty_contract.properties.closed.properties, {});
  assert.deepEqual(schemas.no_arguments.properties, {});
});

const rawSchema = {
  type: 'object', properties: {
    value: { type: ['string', 'null'], enum: ['ok', null] },
    items: { type: 'array', items: { anyOf: [{ type: 'number' }, { type: 'string' }] } },
  }, required: ['value'], additionalProperties: false,
};
const rawTool = { name: 'mcp_native', description: 'Native external JSON Schema', parameters: {}, required: [], inputSchema: rawSchema };
for (const variant of variants) {
  test(`${variant.name} preserves external JSON Schema without wrapping or dropping fields`, async t => {
    const { body } = await serialize(t, variant.create(), [rawTool]);
    assert.deepEqual(variant.schemas(body).mcp_native, rawSchema);
  });
}
test('Gemini carries an external tool through parametersJsonSchema', async t => {
  const { body } = await serialize(t, new GeminiProvider(config), [rawTool]);
  const tool = body.tools[0].functionDeclarations[0];
  assert.deepEqual(tool.parametersJsonSchema, rawSchema);
  assert.equal(Object.hasOwn(tool, 'parameters'), false);
});
