import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DjinnError,
  DjinnLlm,
  GeminiModel,
  JsonFileStore,
  LocalTool,
  Mcp,
  OpenAIModel,
  Toolbox,
} from '../dist/index.js';

async function createSampleToolbox() {
  const mcp = await Mcp.provide({
    url: 'https://mcp.example.com/weather',
    apiKey: 'secret-mcp-key',
    fetch: async () => Response.json({
      jsonrpc: '2.0',
      id: '1',
      result: {
        tools: [
          {
            name: 'get_weather',
            description: 'Fetch weather for a city',
            inputSchema: {
              type: 'object',
              properties: { city: { type: 'string' } },
              required: ['city'],
              additionalProperties: false,
            },
          },
          {
            name: 'admin_reset',
            description: 'Reset weather cache',
          },
        ],
      },
    }),
  });
  const localTools = new LocalTool().register({
    name: 'read_file',
    description: 'Read a local file',
    command: 'cat',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
  });
  return { mcp, localTools, toolbox: new Toolbox([mcp.enable(['get_weather']), localTools]) };
}

test('Toolbox composes Mcp and LocalTool (including scoped instances), rejects raw Tool instances and duplicates, and has no enable/disable', async () => {
  const { mcp, toolbox } = await createSampleToolbox();
  assert.equal('enable' in toolbox, false);
  assert.equal('disable' in toolbox, false);
  assert.equal(toolbox.has('get_weather'), true);
  assert.equal(toolbox.has('admin_reset'), false);
  assert.equal(toolbox.has('read_file'), true);
  assert.equal(toolbox.has('missing'), false);
  assert.deepEqual(toolbox.list().map(item => item.name), ['get_weather', 'read_file']);
  assert.equal(toolbox.describe('get_weather').name, 'get_weather');
  assert.equal('apiKey' in toolbox.describe('get_weather'), false);
  assert.equal('command' in toolbox.describe('read_file'), false);

  // Raw inner Tool instances cannot be passed directly to Toolbox — only via mcp.enable([...]).
  assert.throws(
    () => new Toolbox([mcp.get('get_weather')]),
    (error) => error instanceof DjinnError && error.code === 'INVALID_TOOLBOX' && error.statusCode === 400,
  );

  const colliding = new LocalTool().register({
    name: 'get_weather',
    description: 'Duplicate name',
    command: 'echo',
  });
  assert.throws(
    () => toolbox.use(colliding),
    (error) => error instanceof DjinnError && error.code === 'TOOL_EXISTS' && error.statusCode === 409,
  );
  assert.throws(
    () => toolbox.describe('nope'),
    (error) => error instanceof DjinnError && error.code === 'TOOL_NOT_FOUND' && error.statusCode === 404,
  );
});

test('OpenAIModel.act selects a tool with Ajv-validated args, supports direct answers, and normalizes errors', async () => {
  const { toolbox } = await createSampleToolbox();
  let lastBody;

  const responses = [
    // 1. Valid tool call
    { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] } }] },
    // 2. Direct answer
    { choices: [{ message: { content: '<think>no tool needed</think>Paris is in France.' } }] },
    // 3. Invalid arguments (extra field violates additionalProperties: false)
    { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris","extra":1}' } }] } }] },
    // 4. Unknown / disabled tool
    { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'admin_reset', arguments: '{}' } }] } }] },
    // 5. Plain text when requireTool: true
    { choices: [{ message: { content: 'I will just answer' } }] },
  ];

  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      lastBody = JSON.parse(init.body);
      return Response.json(responses.shift());
    },
  });

  const toolRes = await model.act({ instructions: 'Help the user.', input: 'Weather in Paris?', toolbox });
  assert.deepEqual(toolRes, { ok: true, value: { type: 'tool', name: 'get_weather', args: { city: 'Paris' } } });
  assert.equal(lastBody.tool_choice, 'auto');
  assert.equal(lastBody.tools.length, 2);

  const answerRes = await model.act({ instructions: 'Help the user.', input: 'Where is Paris?', toolbox });
  assert.deepEqual(answerRes, { ok: true, value: { type: 'answer', content: 'Paris is in France.' } });

  const badArgs = await model.act({ instructions: 'Help.', input: 'Paris?', toolbox });
  assert.equal(badArgs.ok, false);
  assert.equal(badArgs.problem.code, 'MODEL_ARGUMENTS_INVALID');

  const disabledTool = await model.act({ instructions: 'Help.', input: 'Reset cache', toolbox });
  assert.equal(disabledTool.ok, false);
  assert.equal(disabledTool.problem.code, 'MODEL_TOOL_NOT_PERMITTED');

  const missingTool = await model.act({ instructions: 'Pick a tool.', input: 'hi', toolbox, requireTool: true });
  assert.equal(lastBody.tool_choice, 'required');
  assert.equal(missingTool.ok, false);
  assert.equal(missingTool.problem.code, 'MODEL_TOOL_CALL_MISSING');
});

test('GeminiModel.act sanitizes schema for Gemini, validates args locally, and works inside DjinnLlm steps', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-llm-act-'));
  try {
    const { toolbox } = await createSampleToolbox();
    let actRequestBody;

    const model = new GeminiModel({
      model: 'gemini-2.5-flash',
      baseURL: 'https://gemini.test/v1beta',
      apiKey: 'gem-key',
      rateLimit: false,
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (body.tools) {
          const decls = body.tools[0].functionDeclarations;
          if (decls.some(d => d.name === 'select_assist')) {
            return Response.json({ candidates: [{ content: { parts: [{ functionCall: { name: 'select_assist', args: {} } }] } }] });
          }
          actRequestBody = body;
          return Response.json({
            candidates: [{ content: { parts: [{ functionCall: { name: 'read_file', args: { path: 'README.md' } } }] } }],
          });
        }
        return Response.json({ candidates: [{ content: { parts: [{ text: 'read file' }] } }] });
      },
    });

    const flow = {
      id: 'assist',
      description: 'Assist with files or weather',
      initial: 'decide',
      steps: {
        decide: {
          instructions: 'Choose the right tool for the user.',
          async onExecute(context) {
            assert.ok(context.signal instanceof AbortSignal);
            assert.equal(context.signal.aborted, false);
            const decision = await context.model.act({
              instructions: 'Pick a tool if needed.',
              input: context.input,
              toolbox,
            });
            return { type: 'complete', output: decision };
          },
          onUndo() {},
        },
      },
    };

    const runtime = new DjinnLlm({
      flows: [flow],
      model,
      store: new JsonFileStore(dir),
    });

    const result = await runtime.interact({ input: 'Read README.md' });
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.output, {
      ok: true,
      value: { type: 'tool', name: 'read_file', args: { path: 'README.md' } },
    });

    assert.ok(actRequestBody.systemInstruction.parts[0].text.includes('Choose the right tool for the user.'));
    assert.ok(actRequestBody.systemInstruction.parts[0].text.includes('Pick a tool if needed.'));
    assert.equal('additionalProperties' in actRequestBody.tools[0].functionDeclarations[0].parameters, false);
    assert.equal(actRequestBody.toolConfig.functionCallingConfig.mode, 'AUTO');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('LlmModel.act rejects empty or non-Toolbox values up front as programming error', async () => {
  const { mcp, localTools } = await createSampleToolbox();
  const model = new OpenAIModel({ model: 'gpt-test', baseURL: 'https://openai.test/v1', rateLimit: false });
  await assert.rejects(
    () => model.act({ instructions: 'Help', input: 'hi', toolbox: new Toolbox() }),
    (error) => error instanceof DjinnError && error.code === 'INVALID_TOOLBOX',
  );
  await assert.rejects(
    () => model.act({ instructions: 'Help', input: 'hi', toolbox: [mcp.enable(['get_weather']), localTools] }),
    (error) => error instanceof DjinnError && error.code === 'INVALID_TOOLBOX',
  );
  await assert.rejects(
    () => model.act({ instructions: 'Help', input: 'hi', toolbox: {} }),
    (error) => error instanceof DjinnError && error.code === 'INVALID_TOOLBOX',
  );
});
