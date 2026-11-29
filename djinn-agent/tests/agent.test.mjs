import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DjinnError,
  DjinnLlm,
  JsonFileStore,
  LocalTool,
  Mcp,
  OpenAIModel,
  Toolbox,
  complete,
} from '@djinn-ai/llm';
import { Agent } from '../dist/index.js';

async function createTools() {
  const mcp = await Mcp.provide({
    url: 'https://mcp.example.com/rpc',
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.method === 'tools/list') {
        return Response.json({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              {
                name: 'get_repo_topics',
                description: 'List wiki topics for a repository',
                inputSchema: { type: 'object', properties: { repo: { type: 'string' } }, required: ['repo'], additionalProperties: false },
              },
              {
                name: 'read_topic',
                description: 'Read a wiki topic',
                inputSchema: { type: 'object', properties: { topic: { type: 'string' } }, required: ['topic'], additionalProperties: false },
              },
            ],
          },
        });
      }
      if (body.params.name === 'get_repo_topics') {
        if (body.params.arguments.repo === 'missing/repo') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id,
            result: { isError: true, content: [{ type: 'text', text: 'Repository not found' }] },
          });
        }
        return Response.json({ jsonrpc: '2.0', id: body.id, result: { topics: ['routing', 'middleware'] } });
      }
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { text: 'Express uses layered middleware.' } });
    },
  });

  const local = new LocalTool().register({
    name: 'word_count',
    description: 'Count words in text',
    command: process.execPath,
    args: ['-e', 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{const {text}=JSON.parse(d);process.stdout.write(JSON.stringify({words:text.trim().split(/\\s+/).length}));});'],
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
  });

  return new Toolbox([mcp, local]);
}

test('Agent chains multiple MCP + LocalTool calls and returns final answer with full trace', async () => {
  const toolbox = await createTools();
  const seenInputs = [];
  const replies = [
    { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'get_repo_topics', arguments: '{"repo":"expressjs/express"}' } }] } }] },
    { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'read_topic', arguments: '{"topic":"middleware"}' } }] } }] },
    { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'word_count', arguments: '{"text":"Express uses layered middleware."}' } }] } }] },
    { choices: [{ message: { content: 'Express uses layered middleware (4 words).' } }] },
  ];

  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      seenInputs.push(JSON.parse(body.messages[1].content));
      return Response.json(replies.shift());
    },
  });

  const agent = new Agent({
    model,
    toolbox,
    instructions: 'Investigate the repository and answer concisely.',
    maxTurns: 5,
  });

  const res = await agent.run({ input: 'How does express middleware work?' });
  assert.equal(res.ok, true);
  assert.equal(res.value.content, 'Express uses layered middleware (4 words).');
  assert.equal(res.value.turns, 4);
  assert.equal(res.value.trace.length, 3);
  assert.deepEqual(res.value.trace.map(t => t.tool), ['get_repo_topics', 'read_topic', 'word_count']);
  assert.deepEqual(res.value.trace[2].result, { ok: true, value: { words: 4 } });

  // Turn 1 gets raw input; Turn 2+ gets { input, toolHistory }
  assert.equal(seenInputs[0], 'How does express middleware work?');
  assert.equal(seenInputs[1].toolHistory.length, 1);
  assert.equal(seenInputs[3].toolHistory.length, 3);
});

test('Agent feeds MCP tool domain errors into history without silently retrying', async () => {
  const toolbox = await createTools();
  const seenInputs = [];
  const replies = [
    { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'get_repo_topics', arguments: '{"repo":"missing/repo"}' } }] } }] },
    { choices: [{ message: { content: 'That repository was not found.' } }] },
  ];

  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      seenInputs.push(JSON.parse(JSON.parse(init.body).messages[1].content));
      return Response.json(replies.shift());
    },
  });

  const agent = new Agent({ model, toolbox, instructions: 'Look up repo info.' });
  const res = await agent.run({ input: 'Check missing/repo' });

  assert.equal(res.ok, true);
  assert.equal(res.value.content, 'That repository was not found.');
  assert.equal(res.value.trace.length, 1);
  assert.equal(res.value.trace[0].result.ok, false);
  assert.equal(res.value.trace[0].result.problem.code, 'MCP_TOOL_ERROR');
  assert.match(seenInputs[1].toolHistory[0].error.message, /Repository not found/);
});

test('Agent enforces maxTurns and AbortSignal cleanly', async () => {
  const toolbox = await createTools();
  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => Response.json({
      choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'get_repo_topics', arguments: '{"repo":"expressjs/express"}' } }] } }],
    }),
  });

  const agent = new Agent({ model, toolbox, instructions: 'Loop.', maxTurns: 2 });
  const maxed = await agent.run({ input: 'go' });
  assert.equal(maxed.ok, false);
  assert.equal(maxed.problem.code, 'AGENT_MAX_TURNS');
  assert.equal(maxed.turns, 2);
  assert.equal(maxed.trace.length, 2);

  const controller = new AbortController();
  controller.abort();
  const aborted = await agent.run({ input: 'go', signal: controller.signal });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.problem.code, 'AGENT_ABORTED');
  assert.equal(aborted.turns, 0);
});

test('Agent runs cleanly inside a DjinnLlm step using context.model and context.signal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-agent-step-'));
  try {
    const toolbox = await createTools();
    let actCalls = 0;

    const model = new OpenAIModel({
      model: 'gpt-test',
      baseURL: 'https://openai.test/v1',
      rateLimit: false,
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (!body.tools) {
          return Response.json({ choices: [{ message: { content: 'research repo' } }] });
        }
        if (body.tools.some(t => t.function.name === 'select_research')) {
          return Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'select_research', arguments: '{}' } }] } }] });
        }
        actCalls++;
        if (actCalls === 1) {
          return Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'read_topic', arguments: '{"topic":"routing"}' } }] } }] });
        }
        return Response.json({ choices: [{ message: { content: 'Done researching routing.' } }] });
      },
    });

    const flow = {
      id: 'research',
      description: 'Research a repo using tools',
      initial: 'run_agent',
      steps: {
        run_agent: {
          async onExecute(context) {
            const agent = new Agent({
              model: context.model,
              toolbox,
              instructions: 'Use tools to answer.',
            });
            const outcome = await agent.run({ input: context.input, signal: context.signal });
            assert.equal(outcome.ok, true);
            return complete({ output: outcome.value.content, result: { turns: outcome.value.turns } });
          },
          onUndo() {},
        },
      },
    };

    const runtime = new DjinnLlm({ flows: [flow], model, store: new JsonFileStore(dir) });
    const res = await runtime.interact({ input: 'Tell me about routing' });
    assert.equal(res.status, 'completed');
    assert.equal(res.output, 'Done researching routing.');
    assert.equal(actCalls, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Agent rejects invalid constructor and run options up front', async () => {
  const toolbox = await createTools();
  const model = new OpenAIModel({ model: 'gpt-test', baseURL: 'https://openai.test/v1', rateLimit: false });

  assert.throws(() => new Agent({ model: {}, toolbox, instructions: 'hi' }), e => e instanceof DjinnError && e.code === 'INVALID_AGENT');
  assert.throws(() => new Agent({ model, toolbox: new Toolbox(), instructions: 'hi' }), e => e instanceof DjinnError && e.code === 'INVALID_TOOLBOX');
  assert.throws(() => new Agent({ model, toolbox, instructions: '   ' }), e => e instanceof DjinnError && e.code === 'INVALID_AGENT');
  assert.throws(() => new Agent({ model, toolbox, instructions: 'hi', maxTurns: 0 }), e => e instanceof DjinnError && e.code === 'INVALID_AGENT');
  assert.throws(() => new Agent({ model, toolbox, instructions: 'hi', maxToolResultBytes: 0 }), e => e instanceof DjinnError && e.code === 'INVALID_AGENT');
});

test('Agent truncates oversized tool results in model toolHistory to 24 KiB by default while keeping full trace', async () => {
  const hugePayload = 'x'.repeat(40_000);
  const { CodeTool } = await import('@djinn-ai/llm');
  const toolbox = new Toolbox([
    new CodeTool().register({
      name: 'dump_wiki',
      description: 'Return a large document',
      handler: () => ({ text: hugePayload }),
    }),
  ]);

  const seenInputs = [];
  const replies = [
    { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'dump_wiki', arguments: '{}' } }] } }] },
    { choices: [{ message: { content: 'Summarized preview.' } }] },
  ];

  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      seenInputs.push(JSON.parse(JSON.parse(init.body).messages[1].content));
      return Response.json(replies.shift());
    },
  });

  const agent = new Agent({ model, toolbox, instructions: 'Read and summarize.' });
  const res = await agent.run({ input: 'Summarize wiki' });

  assert.equal(res.ok, true);
  assert.equal(res.value.content, 'Summarized preview.');
  // Full raw payload is preserved on trace.
  assert.equal(res.value.trace[0].result.value.text.length, 40_000);
  // Model toolHistory received a bounded <= 24 KiB preview.
  const sentResult = seenInputs[1].toolHistory[0].result;
  assert.equal(sentResult.truncated, true);
  assert.ok(sentResult.originalBytes > 40_000);
  assert.ok(Buffer.byteLength(sentResult.preview, 'utf8') <= 24 * 1024);
});

test('Agent.on() emits turn, tool, and text.delta events during normal run() and ignores throwing listeners', async () => {
  const toolbox = await createTools();
  const makeModel = () => {
    const replies = [
      { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'get_repo_topics', arguments: '{"repo":"expressjs/express"}' } }] } }] },
      { choices: [{ message: { content: 'Found topics: routing, middleware.' } }] },
    ];
    return new OpenAIModel({
      model: 'gpt-test',
      baseURL: 'https://openai.test/v1',
      rateLimit: false,
      fetch: async () => Response.json(replies.shift()),
    });
  };

  const agent = new Agent({ model: makeModel(), toolbox, instructions: 'Look up topics.' });
  const events = [];
  const tools = [];
  agent.on('*', event => events.push(event.type));
  agent.on('agent.tool.start', e => tools.push(`start:${e.tool}`));
  agent.on('agent.tool.end', e => tools.push(`end:${e.tool}:${e.ok}`));
  agent.on('text.delta', () => {
    throw new Error('listener boom');
  });

  const result = await agent.run({ input: 'Topics for express?' });

  assert.equal(result.ok, true);
  assert.equal(result.value.content, 'Found topics: routing, middleware.');
  assert.deepEqual(events, [
    'agent.turn.start',
    'agent.tool.start',
    'agent.tool.end',
    'agent.turn.end',
    'agent.turn.start',
    'text.delta',
    'agent.turn.end',
  ]);
  assert.deepEqual(tools, ['start:get_repo_topics', 'end:get_repo_topics:true']);
});

test('Agent forwards stream events through DjinnLlm.on() via context.emit during normal interact()', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-agent-stream-step-'));
  try {
    const toolbox = await createTools();
    let actCalls = 0;
    const model = new OpenAIModel({
      model: 'gpt-test',
      baseURL: 'https://openai.test/v1',
      rateLimit: false,
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (!body.tools) {
          return Response.json({ choices: [{ message: { content: 'research repo' } }] });
        }
        if (body.tools.some(t => t.function.name === 'select_research')) {
          return Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'select_research', arguments: '{}' } }] } }] });
        }
        actCalls++;
        if (actCalls === 1) {
          return Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'read_topic', arguments: '{"topic":"routing"}' } }] } }] });
        }
        return Response.json({ choices: [{ message: { content: 'Streamed agent answer.' } }] });
      },
    });

    const flow = {
      id: 'research',
      description: 'Research repo',
      initial: 'run_agent',
      steps: {
        run_agent: {
          async onExecute(context) {
            const agent = new Agent({ model: context.model, toolbox, instructions: 'Answer.' });
            const outcome = await agent.run({
              input: context.input,
              signal: context.signal,
              onEvent: context.emit,
            });
            assert.equal(outcome.ok, true);
            return complete({ output: outcome.value.content });
          },
          onUndo() {},
        },
      },
    };

    const runtime = new DjinnLlm({ flows: [flow], model, store: new JsonFileStore(dir) });
    const events = [];
    runtime.on('*', event => events.push(event.type));

    const result = await runtime.interact({ input: 'Routing?' });

    assert.equal(result.status, 'completed');
    assert.equal(result.output, 'Streamed agent answer.');
    assert.deepEqual(events, [
      'flow.selected',
      'step.start',
      'agent.turn.start',
      'agent.tool.start',
      'agent.tool.end',
      'agent.turn.end',
      'agent.turn.start',
      'text.delta',
      'agent.turn.end',
      'step.end',
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Agent.on("text.delta") streams real incremental SSE token chunks from model.act()', async () => {
  const toolbox = await createTools();
  const encoder = new TextEncoder();
  const sse = chunks => new Response(
    new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(encoder.encode(c));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

  let turn = 0;
  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      assert.equal(JSON.parse(init.body).stream, true);
      turn++;
      if (turn === 1) {
        return sse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"type":"function","function":{"name":"get_repo_topics","arguments":"{\\"repo\\":\\"expressjs/express\\"}"}}]}}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      }
      return sse([
        'data: {"choices":[{"delta":{"content":"Express "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"has "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"routing."}}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });

  const agent = new Agent({ model, toolbox, instructions: 'Answer.' });
  const deltas = [];
  agent.on('text.delta', e => deltas.push(e.text));

  const res = await agent.run({ input: 'Topics?' });
  assert.equal(res.ok, true);
  assert.equal(res.value.content, 'Express has routing.');
  assert.deepEqual(deltas, ['Express ', 'has ', 'routing.']);
});
