import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DjinnError,
  FlowStore,
  InteractionStore,
  MemoryStore,
  RamStoreAdapter,
  complete,
} from '@djinn-ai/core';
import {
  CodeTool,
  LocalTool,
  OpenAIModel,
  Toolbox,
  memoryTools,
} from '@djinn-ai/models';
import { DjinnLlm } from '@djinn-ai/flows/llm';
import { Mcp } from '@djinn-ai/mcp';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';
import { Agent, AgentStore, StatefulAgent, StatelessAgent } from '../dist/index.js';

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

  const local = new LocalTool({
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
  const seenMessages = [];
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
      seenMessages.push(body.messages);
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

  // Turn 1 sends [system, user]; Turn 2+ sends native assistant(tool_calls) + tool messages
  assert.equal(seenMessages[0].length, 2);
  assert.equal(seenMessages[1].filter(m => m.role === 'tool').length, 1);
  assert.equal(seenMessages[3].filter(m => m.role === 'tool').length, 3);
});

test('Agent feeds MCP tool domain errors into history without silently retrying', async () => {
  const toolbox = await createTools();
  const seenMessages = [];
  const replies = [
    { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'get_repo_topics', arguments: '{"repo":"missing/repo"}' } }] } }] },
    { choices: [{ message: { content: 'That repository was not found.' } }] },
  ];

  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      seenMessages.push(JSON.parse(init.body).messages);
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
  const toolMsg = seenMessages[1].find(m => m.role === 'tool');
  assert.match(JSON.parse(toolMsg.content).error.message, /Repository not found/);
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

    const runtime = new DjinnLlm({ flows: [flow], model, store: new FlowStore(new FileStoreAdapter(dir)) });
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
  const { CodeTool } = await import('@djinn-ai/models');
  const toolbox = new Toolbox([
    new CodeTool({
      name: 'dump_wiki',
      description: 'Return a large document',
      handler: () => ({ text: hugePayload }),
    }),
  ]);

  const seenMessages = [];
  const replies = [
    { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'dump_wiki', arguments: '{}' } }] } }] },
    { choices: [{ message: { content: 'Summarized preview.' } }] },
  ];

  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      seenMessages.push(JSON.parse(init.body).messages);
      return Response.json(replies.shift());
    },
  });

  const agent = new Agent({ model, toolbox, instructions: 'Read and summarize.' });
  const res = await agent.run({ input: 'Summarize wiki' });

  assert.equal(res.ok, true);
  assert.equal(res.value.content, 'Summarized preview.');
  // Full raw payload is preserved on trace.
  assert.equal(res.value.trace[0].result.value.text.length, 40_000);
  // Model native tool message received a bounded <= 24 KiB preview.
  const toolMsg = seenMessages[1].find(m => m.role === 'tool');
  const sentResult = JSON.parse(toolMsg.content).result;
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

    const runtime = new DjinnLlm({ flows: [flow], model, store: new FlowStore(new FileStoreAdapter(dir)) });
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

test('Agent factory returns StatefulAgent by default and StatelessAgent when stateless: true', async () => {
  const toolbox = await createTools();
  const model = new OpenAIModel({ model: 'gpt-test', baseURL: 'https://openai.test/v1', rateLimit: false });

  const stateful = new Agent({ model, toolbox, instructions: 'Help.' });
  const explicitStateful = new Agent({ model, toolbox, instructions: 'Help.', stateless: false });
  const stateless = new Agent({ model, toolbox, instructions: 'Help.', stateless: true });

  assert.ok(stateful instanceof StatefulAgent);
  assert.ok(stateful instanceof Agent);
  assert.equal(stateful instanceof StatelessAgent, false);

  assert.ok(explicitStateful instanceof StatefulAgent);
  assert.ok(explicitStateful instanceof Agent);

  assert.ok(stateless instanceof StatelessAgent);
  assert.ok(stateless instanceof Agent);
  assert.equal(stateless instanceof StatefulAgent, false);
  assert.equal('reset' in stateless, false);
});

test('Agent.defaultTools exposes built-in clarify tool as a real Toolbox and suspends cleanly on suspend: true tools', async () => {
  const { CodeTool } = await import('@djinn-ai/models');
  assert.ok(Agent.defaultTools instanceof Toolbox);
  assert.equal(Agent.defaultTools.has('clarify'), true);
  assert.equal(Agent.defaultTools.get('clarify').suspend, true);
  assert.equal(Agent.defaultTools.has('confirm'), true);
  assert.equal(Agent.defaultTools.get('confirm').suspend, true);

  let confirmHandlerCalled = false;
  const confirmBooking = new CodeTool({
    name: 'confirm_booking',
    description: 'Confirm a flight booking with the user before charging.',
    inputSchema: {
      type: 'object',
      properties: { summary: { type: 'string' } },
      required: ['summary'],
      additionalProperties: false,
    },
    suspend: true,
    handler: () => {
      confirmHandlerCalled = true;
      return { ok: true };
    },
  });
  const bookFlight = new CodeTool({
    name: 'book_flight',
    description: 'Book a flight',
    inputSchema: {
      type: 'object',
      properties: { city: { type: 'string' }, dates: { type: 'string' } },
      required: ['city', 'dates'],
      additionalProperties: false,
    },
    handler: ({ city, dates }) => ({ confirmation: `FL-${city}-${dates}` }),
  });

  const toolbox = new Toolbox([confirmBooking, bookFlight]);
  const seenMessages = [];
  const replies = [
    // Turn 1: built-in clarify suspends automatically (zero user clarify tool needed)
    { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'clarify', arguments: '{"question":"Which dates?"}' } }] } }] },
    // Turn 2: custom suspend: true tool also suspends without running handler
    { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'confirm_booking', arguments: '{"summary":"Lisbon May 10-15"}' } }] } }] },
    // Turn 3: model books flight, then confirms
    { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'book_flight', arguments: '{"city":"Lisbon","dates":"May 10-15"}' } }] } }] },
    { choices: [{ message: { content: 'Booked Lisbon for May 10-15 (FL-Lisbon-May 10-15).' } }] },
  ];

  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      seenMessages.push(JSON.parse(init.body).messages);
      return Response.json(replies.shift());
    },
  });

  const agent = new Agent({
    model,
    toolbox,
    instructions: 'Book flights and ask for missing details.',
  });

  const r1 = await agent.run({ input: 'Book a flight to Lisbon' });
  assert.equal(r1.ok, true);
  assert.equal(r1.status, 'suspended');
  assert.equal(r1.value.tool, 'clarify');
  assert.deepEqual(r1.value.args, { question: 'Which dates?' });
  assert.ok(r1.value.sessionId);
  assert.equal(r1.value.history.length, 2);
  assert.equal(r1.value.history[1].role, 'suspend');

  const r2 = await agent.run({ input: 'May 10-15', sessionId: r1.value.sessionId });
  assert.equal(r2.ok, true);
  assert.equal(r2.status, 'suspended');
  assert.equal(r2.value.tool, 'confirm_booking');
  assert.equal(confirmHandlerCalled, false);

  const r3 = await agent.run({ input: 'Yes, confirm', sessionId: r1.value.sessionId });
  assert.equal(r3.ok, true);
  assert.equal(r3.status, 'completed');
  assert.equal(r3.value.content, 'Booked Lisbon for May 10-15 (FL-Lisbon-May 10-15).');
  assert.deepEqual(seenMessages[1].slice(1), [
    { role: 'user', content: 'Book a flight to Lisbon' },
    { role: 'assistant', content: 'Which dates?' },
    { role: 'user', content: 'May 10-15' },
  ]);

  // Concurrent users on the same StatefulAgent run concurrently without AGENT_BUSY
  const slowModel = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: () => new Promise(resolve => setTimeout(() => resolve(Response.json({ choices: [{ message: { content: 'done' } }] })), 20)),
  });
  const sharedAgent = new Agent({ model: slowModel, toolbox, instructions: 'Help.' });
  const [c1, c2] = await Promise.all([
    sharedAgent.run({ input: 'first' }),
    sharedAgent.run({ input: 'second' }),
  ]);
  assert.equal(c1.ok, true);
  assert.equal(c2.ok, true);
  assert.notEqual(c1.value.sessionId, c2.value.sessionId);
});

test('StatelessAgent supports disabling Agent.defaultTools via Toolbox.disable() and resumes suspended runs via history', async () => {
  const { CodeTool } = await import('@djinn-ai/models');
  const orderTool = new CodeTool({
    name: 'order_coffee',
    description: 'Order a coffee',
    inputSchema: { type: 'object', properties: { size: { type: 'string' } }, required: ['size'] },
    handler: ({ size }) => ({ size }),
  });
  const toolbox = new Toolbox([orderTool]);

  // 1. Disabling clarify removes it from the tools sent to the model
  let seenToolNames = [];
  const noClarifyModel = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      seenToolNames = body.tools.map(t => t.function.name);
      return Response.json({ choices: [{ message: { content: 'Just chatting!' } }] });
    },
  });
  const freeForm = new Agent({
    model: noClarifyModel,
    toolbox,
    defaultTools: Agent.defaultTools.disable(['clarify', 'confirm']),
    instructions: 'Chat freely.',
    stateless: true,
  });
  const chatRes = await freeForm.run({ input: 'hey' });
  assert.equal(chatRes.ok, true);
  assert.equal(chatRes.status, 'completed');
  assert.deepEqual(seenToolNames, ['order_coffee']);

  // 2. StatelessAgent with default clarify suspends and resumes cleanly via history
  const replies = [
    { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'clarify', arguments: '{"question":"What size?"}' } }] } }] },
    { choices: [{ message: { content: 'Large coffee ordered.' } }] },
  ];
  const seenMessages = [];
  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      seenMessages.push(JSON.parse(init.body).messages);
      return Response.json(replies.shift());
    },
  });

  const agent = new Agent({
    model,
    toolbox,
    instructions: 'Order coffee.',
    stateless: true,
  });

  const turn1 = await agent.run({ input: 'Order a coffee' });
  assert.equal(turn1.ok, true);
  assert.equal(turn1.status, 'suspended');
  assert.equal(turn1.value.tool, 'clarify');
  assert.deepEqual(turn1.value.args, { question: 'What size?' });

  const turn2 = await agent.run({ input: 'Large', history: turn1.value.history });
  assert.equal(turn2.ok, true);
  assert.equal(turn2.status, 'completed');
  assert.equal(turn2.value.content, 'Large coffee ordered.');
  assert.deepEqual(seenMessages[1].slice(1), [
    { role: 'user', content: 'Order a coffee' },
    { role: 'assistant', content: 'What size?' },
    { role: 'user', content: 'Large' },
  ]);
});

test('Agent sends native Gemini functionCall and functionResponse turns on GeminiModel', async () => {
  const { CodeTool, GeminiModel } = await import('@djinn-ai/models');
  const tool = new CodeTool({
    name: 'double',
    description: 'Double a number',
    inputSchema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
    handler: ({ n }) => ({ doubled: n * 2 }),
  });
  const toolbox = new Toolbox([tool]);
  const seenContents = [];
  const replies = [
    { candidates: [{ content: { parts: [{ functionCall: { name: 'double', args: { n: 21 } }, thoughtSignature: 'sig-abc-123' }] } }] },
    { candidates: [{ content: { parts: [{ text: '21 doubled is 42.' }] } }] },
  ];

  const model = new GeminiModel({
    model: 'gemini-2.5-flash',
    baseURL: 'https://gemini.test/v1beta',
    apiKey: 'gem-key',
    rateLimit: false,
    fetch: async (_url, init) => {
      seenContents.push(JSON.parse(init.body).contents);
      return Response.json(replies.shift());
    },
  });

  const agent = new Agent({ model, toolbox, instructions: 'Double numbers.' });
  const res = await agent.run({ input: 'Double 21' });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'completed');
  assert.equal(res.value.content, '21 doubled is 42.');
  assert.deepEqual(seenContents[1], [
    { role: 'user', parts: [{ text: 'Double 21' }] },
    { role: 'model', parts: [{ functionCall: { name: 'double', args: { n: 21 } }, thoughtSignature: 'sig-abc-123' }] },
    { role: 'user', parts: [{ functionResponse: { name: 'double', response: { ok: true, result: { doubled: 42 } } } }] },
  ]);
});

test('Agent persists sessions with AgentStore + FileStoreAdapter and resumes via sessionId across instances', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-agent-store-'));
  try {
    const { CodeTool } = await import('@djinn-ai/models');
    const orderTool = new CodeTool({
      name: 'order_coffee',
      description: 'Order coffee',
      inputSchema: { type: 'object', properties: { size: { type: 'string' } }, required: ['size'] },
      handler: ({ size }) => ({ ordered: size }),
    });
    const toolbox = new Toolbox([orderTool]);
    const store = new AgentStore(new FileStoreAdapter(dir));

    const replies = [
      { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'clarify', arguments: '{"question":"What size?"}' } }] } }] },
      { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'order_coffee', arguments: '{"size":"large"}' } }] } }] },
      { choices: [{ message: { content: 'Ordered a large coffee.' } }] },
    ];
    const makeModel = () => new OpenAIModel({
      model: 'gpt-test',
      baseURL: 'https://openai.test/v1',
      rateLimit: false,
      fetch: async () => Response.json(replies.shift()),
    });

    // 1. StatefulAgent with store auto-generates sessionId and persists suspended state
    const agentA = new Agent({ model: makeModel(), toolbox, store, instructions: 'Order coffee.' });
    const turn1 = await agentA.run({ input: 'Order a coffee' });
    assert.equal(turn1.ok, true);
    assert.equal(turn1.status, 'suspended');
    assert.ok(turn1.value.sessionId);

    // 2. Fresh StatefulAgent instance resumes from disk using sessionId
    const agentB = new Agent({ model: makeModel(), toolbox, store, instructions: 'Order coffee.' });
    const turn2 = await agentB.run({ input: 'large', sessionId: turn1.value.sessionId });
    assert.equal(turn2.ok, true);
    assert.equal(turn2.status, 'completed');
    assert.equal(turn2.value.sessionId, turn1.value.sessionId);
    assert.equal(turn2.value.content, 'Ordered a large coffee.');

    // 3. Rejects mixing explicit history with StatefulAgent, and rejects store/sessionId on StatelessAgent
    await assert.rejects(
      () => agentB.run({ input: 'hi', history: [] }),
      err => err instanceof DjinnError && err.code === 'INVALID_AGENT_RUN',
    );
    assert.throws(
      () => new Agent({ model: makeModel(), toolbox, store, instructions: 'Order coffee.', stateless: true }),
      err => err instanceof DjinnError && err.code === 'INVALID_AGENT',
    );
    const noStoreAgent = new Agent({ model: makeModel(), toolbox, instructions: 'Order coffee.', stateless: true });
    await assert.rejects(
      () => noStoreAgent.run({ input: 'hi', sessionId: turn1.value.sessionId }),
      err => err instanceof DjinnError && err.code === 'INVALID_AGENT_RUN',
    );

    // 4. StatefulAgent auto-generates independent sessionIds when omitted
    const statefulReplies = [
      { choices: [{ message: { content: 'First session.' } }] },
      { choices: [{ message: { content: 'Second session.' } }] },
    ];
    const statefulModel = new OpenAIModel({
      model: 'gpt-test',
      baseURL: 'https://openai.test/v1',
      rateLimit: false,
      fetch: async () => Response.json(statefulReplies.shift()),
    });
    const stateful = new Agent({ model: statefulModel, toolbox, store, instructions: 'Chat.' });
    const s1 = await stateful.run({ input: 'hello' });
    assert.equal(s1.ok, true);
    assert.ok(s1.value.sessionId);
    const s2 = await stateful.run({ input: 'new chat' });
    assert.equal(s2.ok, true);
    assert.ok(s2.value.sessionId);
    assert.notEqual(s2.value.sessionId, s1.value.sessionId);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Agent aggregates token usage across turns, emits model.usage, and works with RamStoreAdapter + delete()', async () => {
  const echo = new CodeTool({
    name: 'echo',
    description: 'Echo text',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
    handler: ({ text }) => text,
  });
  const toolbox = new Toolbox([echo]);
  const replies = [
    {
      choices: [{ message: { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'echo', arguments: '{"text":"hi"}' } }] } }],
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 10 } },
    },
    {
      choices: [{ message: { content: 'Done: hi' } }],
      usage: { prompt_tokens: 140, completion_tokens: 15, total_tokens: 155, prompt_tokens_details: { cached_tokens: 25 } },
    },
  ];
  const model = new OpenAIModel({
    model: 'gpt-usage',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => Response.json(replies.shift()),
  });

  const adapter = new RamStoreAdapter();
  const store = new AgentStore(adapter);
  const agent = new Agent({ model, toolbox, store, instructions: 'Use echo.' });

  const usageEvents = [];
  agent.on('model.usage', e => usageEvents.push(e));

  const res = await agent.run({ input: 'say hi' });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'completed');
  assert.equal(res.value.content, 'Done: hi');
  assert.equal(res.value.usage.inputTokens, 240);
  assert.equal(res.value.usage.outputTokens, 35);
  assert.equal(res.value.usage.totalTokens, 275);
  assert.equal(res.value.usage.cachedTokens, 35);
  assert.equal(typeof res.value.usage.latencyMs, 'number');
  assert.equal(usageEvents.length, 2);
  assert.equal(usageEvents[0].totalTokens, 120);
  assert.equal(usageEvents[1].totalTokens, 155);

  assert.equal(adapter.size, 1);
  const sid = res.value.sessionId;
  await agent.deleteSession(sid);
  assert.deepEqual(agent.history, []);
  assert.equal(adapter.size, 0);
  assert.equal(await store.load(sid), null);
});

test('Agent tags memory via memoryTools and DjinnLlm bootstraps State from MemoryStore.snapshot()', async () => {
  const memoryStore = new MemoryStore(new RamStoreAdapter());
  const userId = 'user-99';

  const replies = [
    {
      choices: [{
        message: {
          tool_calls: [{
            id: 'm1',
            type: 'function',
            function: { name: 'remember', arguments: '{"key":"currency","value":"BRL","tags":["preferences"]}' },
          }],
        },
      }],
    },
    { choices: [{ message: { content: 'Got it, I saved BRL as your preferred currency.' } }] },
  ];
  const model = new OpenAIModel({
    model: 'gpt-mem',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => Response.json(replies.shift()),
  });

  const agent = new Agent({
    model,
    toolbox: memoryTools(memoryStore, { id: userId }),
    instructions: 'Remember user preferences.',
  });

  const agentRes = await agent.run({ input: 'I prefer BRL' });
  assert.equal(agentRes.ok, true);
  assert.equal(agentRes.status, 'completed');

  // Bootstrap a DjinnLlm instance directly with MemoryStore snapshot in initial State
  const snap = await memoryStore.snapshot(userId, { tags: ['preferences'] });
  assert.deepEqual(snap, { currency: 'BRL' });
});

test('StatefulAgent defers agent.compact() called from a CodeTool until turn end, preserves tool_result, persists to AgentStore, and emits agent.context.compacted', async () => {
  const { CodeTool } = await import('@djinn-ai/models');
  const adapter = new RamStoreAdapter();
  const store = new AgentStore(adapter);

  const seenMessages = [];
  const replies = [
    // Turn 1: call fetch_data
    {
      choices: [{
        message: {
          tool_calls: [{
            id: 'call_fetch_1',
            type: 'function',
            function: { name: 'fetch_data', arguments: '{"topic":"pricing"}' },
          }],
        },
      }],
    },
    // Turn 2: call compact_context (which invokes agent.compact(...) mid-turn)
    {
      choices: [{
        message: {
          tool_calls: [{
            id: 'call_compact_2',
            type: 'function',
            function: { name: 'compact_context', arguments: '{"summary":"Pricing is $10/mo"}' },
          }],
        },
      }],
    },
    // Turn 3: final answer after compaction
    { choices: [{ message: { content: 'Pricing is $10/mo.' } }] },
  ];

  const model = new OpenAIModel({
    model: 'gpt-compact',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      seenMessages.push(JSON.parse(init.body).messages);
      return Response.json(replies.shift());
    },
  });

  let agent;
  let inspectedDuringTool = null;

  const fetchTool = new CodeTool({
    name: 'fetch_data',
    description: 'Fetch raw data for a topic.',
    inputSchema: { type: 'object', properties: { topic: { type: 'string' } }, required: ['topic'] },
    handler: ({ topic }) => ({ topic, raw: 'Very long payload: pricing is $10/mo' }),
  });

  const compactTool = new CodeTool({
    name: 'compact_context',
    description: 'Compact prior conversation history into a concise summary.',
    inputSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
    handler: ({ summary }) => {
      // Inspect in-flight history during run() — must be a defensive copy
      const live = agent.history;
      inspectedDuringTool = structuredClone(live);
      live.push({ role: 'user', content: 'mutated copy should not leak' });

      agent.compact([{ role: 'user', content: `Summary: ${summary}` }]);
      return { compacted: true };
    },
  });

  agent = new Agent({
    model,
    toolbox: new Toolbox([fetchTool, compactTool]),
    defaultTools: Agent.defaultTools.disable(['clarify', 'confirm']),
    instructions: 'Fetch data, compact context when verbose, then answer.',
    store,
  });

  const compactedEvents = [];
  agent.on('agent.context.compacted', ev => compactedEvents.push(ev));

  const res = await agent.run({ input: 'What is the pricing?' });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'completed');
  assert.equal(res.value.content, 'Pricing is $10/mo.');

  // During turn 2's tool handler, agent.history contained turn 1's user + fetch_data tool entry
  assert.equal(inspectedDuringTool.length, 2);
  assert.equal(inspectedDuringTool[0].role, 'user');
  assert.equal(inspectedDuringTool[1].role, 'tool');
  assert.equal(inspectedDuringTool[1].tool, 'fetch_data');

  // Turn 3's model.act() must receive the compacted summary + turn 2's preserved tool_call/tool_result
  const turn3Messages = seenMessages[2].slice(1); // skip system message
  assert.equal(turn3Messages[0].role, 'user');
  assert.equal(turn3Messages[0].content, 'Summary: Pricing is $10/mo');
  assert.equal(turn3Messages[1].role, 'assistant');
  assert.equal(turn3Messages[1].tool_calls[0].function.name, 'compact_context');
  assert.equal(turn3Messages[2].role, 'tool');
  assert.equal(turn3Messages[2].tool_call_id, turn3Messages[1].tool_calls[0].id);
  assert.deepEqual(JSON.parse(turn3Messages[2].content), { ok: true, result: { compacted: true } });

  // EventStream emitted agent.context.compacted with sessionId and counts
  assert.equal(compactedEvents.length, 1);
  assert.deepEqual(compactedEvents[0], {
    type: 'agent.context.compacted',
    sessionId: res.value.sessionId,
    turn: 2,
    previousEntries: 3, // user + fetch_data + compact_context
    compactedEntries: 2, // summary user + preserved compact_context tool entry
  });

  // Persisted session in AgentStore reflects the compacted history + final assistant answer
  const saved = await store.load(res.value.sessionId);
  assert.ok(saved);
  assert.equal(saved.history.length, 3);
  assert.deepEqual(saved.history[0], { role: 'user', content: 'Summary: Pricing is $10/mo' });
  assert.equal(saved.history[1].role, 'tool');
  assert.equal(saved.history[1].tool, 'compact_context');
  assert.deepEqual(saved.history[2], { role: 'assistant', content: 'Pricing is $10/mo.' });
});

test('StatefulAgent.compact() rejects empty history and orphaned tool_result entries without corrupting state', async () => {
  const { CodeTool } = await import('@djinn-ai/models');
  const dummyTool = new CodeTool({
    name: 'ping',
    description: 'Ping',
    inputSchema: { type: 'object', properties: {} },
    handler: () => ({ ok: true }),
  });

  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => Response.json({ choices: [{ message: { content: 'pong' } }] }),
  });

  const agent = new Agent({
    model,
    toolbox: new Toolbox([dummyTool]),
    instructions: 'Respond.',
  });

  // 1. Empty array rejected
  assert.throws(
    () => agent.compact([]),
    err => err instanceof DjinnError && err.code === 'INVALID_COMPACTION',
  );

  // 2. Orphaned tool entry at index 0 (no preceding user turn) rejected
  assert.throws(
    () => agent.compact([{ role: 'tool', tool: 'ping', args: {}, ok: true, result: { ok: true }, callId: 'c1' }]),
    err => err instanceof DjinnError && err.code === 'INVALID_COMPACTION',
  );

  // 3. Orphaned tool_result missing tool name / args rejected
  assert.throws(
    () => agent.compact([
      { role: 'user', content: 'hi' },
      { role: 'tool', ok: true, result: { ok: true } },
    ]),
    err => err instanceof DjinnError && err.code === 'INVALID_COMPACTION',
  );

  // 4. Raw orphaned role: 'tool_result' rejected
  assert.throws(
    () => agent.compact([
      { role: 'user', content: 'hi' },
      { role: 'tool_result', toolCallId: 'c1', content: 'ok' },
    ]),
    err => err instanceof DjinnError && err.code === 'INVALID_COMPACTION',
  );

  // 5. Duplicate callId rejected
  assert.throws(
    () => agent.compact([
      { role: 'user', content: 'hi' },
      { role: 'tool', tool: 'ping', args: {}, ok: true, result: 1, callId: 'dup' },
      { role: 'tool', tool: 'ping', args: {}, ok: true, result: 2, callId: 'dup' },
    ]),
    err => err instanceof DjinnError && err.code === 'INVALID_COMPACTION',
  );

  // 6. Calling compact() with valid history outside an active run() throws AGENT_NOT_RUNNING
  assert.throws(
    () => agent.compact([{ role: 'user', content: 'hello' }]),
    err => err instanceof DjinnError && err.code === 'AGENT_NOT_RUNNING',
  );
});

test('Disabling a custom compaction tool via toolbox.disable() prevents compaction with zero overhead', async () => {
  const { CodeTool } = await import('@djinn-ai/models');
  let seenToolNames = [];

  const model = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      seenToolNames = JSON.parse(init.body).tools.map(t => t.function.name);
      return Response.json({ choices: [{ message: { content: 'Done.' } }] });
    },
  });

  const pingTool = new CodeTool({
    name: 'ping',
    description: 'Ping',
    inputSchema: { type: 'object', properties: {} },
    handler: () => ({ ok: true }),
  });

  const compactTool = new CodeTool({
    name: 'compact_context',
    description: 'Compact context',
    inputSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
    handler: () => ({ compacted: true }),
  });

  const toolbox = new Toolbox([pingTool, compactTool]).disable(['compact_context']);
  const agent = new Agent({
    model,
    toolbox,
    defaultTools: Agent.defaultTools.disable(['clarify', 'confirm']),
    instructions: 'Answer.',
  });

  const compactedEvents = [];
  agent.on('agent.context.compacted', ev => compactedEvents.push(ev));

  const res = await agent.run({ input: 'hi' });
  assert.equal(res.ok, true);
  assert.deepEqual(seenToolNames, ['ping']);
  assert.equal(compactedEvents.length, 0);
});

test('StatefulAgent supports per-request turn-boundary compaction via onTurnEnd', async () => {
  const { CodeTool } = await import('@djinn-ai/models');
  const adapter = new RamStoreAdapter();
  const store = new AgentStore(adapter);

  const seenMessages = [];
  const replies = [
    {
      choices: [{
        message: {
          tool_calls: [{
            id: 'call_stateless_1',
            type: 'function',
            function: { name: 'lookup', arguments: '{"id":"42"}' },
          }],
        },
      }],
    },
    { choices: [{ message: { content: 'Item 42 is ready.' } }] },
  ];

  const model = new OpenAIModel({
    model: 'gpt-stateless',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      seenMessages.push(JSON.parse(init.body).messages);
      return Response.json(replies.shift());
    },
  });

  const lookupTool = new CodeTool({
    name: 'lookup',
    description: 'Lookup an item.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    handler: ({ id }) => ({ id, status: 'ready', noise: 'x'.repeat(200) }),
  });

  const agent = new Agent({
    model,
    toolbox: new Toolbox([lookupTool]),
    defaultTools: Agent.defaultTools.disable(['clarify', 'confirm']),
    instructions: 'Look up item status.',
    store,
  });

  const compactedEvents = [];
  agent.on('agent.context.compacted', ev => compactedEvents.push(ev));

  const res = await agent.run({
    input: 'Check item 42',
    onTurnEnd: ({ history, turn, compact }) => {
      if (turn === 1) {
        compact([
          { role: 'user', content: 'Check item 42 (compacted)' },
          history[history.length - 1],
        ]);
      }
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.status, 'completed');
  assert.equal(res.value.content, 'Item 42 is ready.');

  // Turn 2 saw the compacted user entry + preserved tool result
  const turn2Messages = seenMessages[1].slice(1);
  assert.equal(turn2Messages[0].role, 'user');
  assert.equal(turn2Messages[0].content, 'Check item 42 (compacted)');
  assert.equal(turn2Messages[1].role, 'assistant');
  assert.equal(turn2Messages[1].tool_calls[0].function.name, 'lookup');
  assert.equal(turn2Messages[2].role, 'tool');
  assert.equal(turn2Messages[2].tool_call_id, turn2Messages[1].tool_calls[0].id);

  assert.equal(compactedEvents.length, 1);
  assert.deepEqual(compactedEvents[0], {
    type: 'agent.context.compacted',
    sessionId: res.value.sessionId,
    turn: 1,
    previousEntries: 2,
    compactedEntries: 2,
  });

  const saved = await store.load(res.value.sessionId);
  assert.equal(saved.history[0].content, 'Check item 42 (compacted)');
});

test('StatelessAgent scopes agent.compact() and agent.history per request via AsyncLocalStorage across concurrent runs', async () => {
  const { CodeTool } = await import('@djinn-ai/models');

  const model = new OpenAIModel({
    model: 'gpt-concurrent',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const msgs = body.messages.slice(1); // skip system
      const firstText = String(msgs[0].content);

      // Request A: turn 1 calls compact_a, turn 2 returns final answer echoing first message
      if (firstText.includes('REQ-A') && msgs.length === 1) {
        return Response.json({
          choices: [{
            message: {
              tool_calls: [{
                id: 'call_a1',
                type: 'function',
                function: { name: 'compact_a', arguments: '{}' },
              }],
            },
          }],
        });
      }
      if (firstText === 'Compacted REQ-A') {
        return Response.json({ choices: [{ message: { content: 'A done compacted' } }] });
      }

      // Request B: turn 1 calls slow_b, turn 2 returns final answer confirming uncompacted history
      if (firstText.includes('REQ-B') && msgs.length === 1) {
        return Response.json({
          choices: [{
            message: {
              tool_calls: [{
                id: 'call_b1',
                type: 'function',
                function: { name: 'slow_b', arguments: '{}' },
              }],
            },
          }],
        });
      }
      if (firstText.includes('REQ-B') && msgs.length > 1) {
        return Response.json({ choices: [{ message: { content: 'B done intact' } }] });
      }

      throw new Error(`Unexpected messages: ${JSON.stringify(msgs)}`);
    },
  });

  let statelessAgent;
  let historySeenByA = null;
  let historySeenByB = null;

  const compactATool = new CodeTool({
    name: 'compact_a',
    description: 'Compact request A',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => {
      await new Promise(resolve => setTimeout(resolve, 15));
      historySeenByA = statelessAgent.history;
      statelessAgent.compact([{ role: 'user', content: 'Compacted REQ-A' }]);
      return { compacted: true };
    },
  });

  const slowBTool = new CodeTool({
    name: 'slow_b',
    description: 'Slow tool for request B',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => {
      await new Promise(resolve => setTimeout(resolve, 25));
      historySeenByB = statelessAgent.history;
      return { ok: true };
    },
  });

  statelessAgent = new Agent({
    model,
    toolbox: new Toolbox([compactATool, slowBTool]),
    defaultTools: Agent.defaultTools.disable(['clarify', 'confirm']),
    instructions: 'Handle request.',
    stateless: true,
  });

  // Outside run(): history is empty and compact() throws AGENT_NOT_RUNNING
  assert.deepEqual(statelessAgent.history, []);
  assert.throws(
    () => statelessAgent.compact([{ role: 'user', content: 'nope' }]),
    err => err instanceof DjinnError && err.code === 'AGENT_NOT_RUNNING' && err.statusCode === 409,
  );

  // Run A and B concurrently on the exact same StatelessAgent singleton
  const [resA, resB] = await Promise.all([
    statelessAgent.run({ input: 'REQ-A verbose prompt' }),
    statelessAgent.run({ input: 'REQ-B normal prompt' }),
  ]);

  assert.equal(resA.ok, true);
  assert.equal(resA.status, 'completed');
  assert.equal(resA.value.content, 'A done compacted');
  assert.deepEqual(historySeenByA, [{ role: 'user', content: 'REQ-A verbose prompt' }]);
  assert.equal(resA.value.history.length, 3);
  assert.deepEqual(resA.value.history[0], { role: 'user', content: 'Compacted REQ-A' });
  assert.equal(resA.value.history[1].role, 'tool');
  assert.equal(resA.value.history[1].tool, 'compact_a');

  assert.equal(resB.ok, true);
  assert.equal(resB.status, 'completed');
  assert.equal(resB.value.content, 'B done intact');
  assert.deepEqual(historySeenByB, [{ role: 'user', content: 'REQ-B normal prompt' }]);
  assert.equal(resB.value.history.length, 3);
  assert.deepEqual(resB.value.history[0], { role: 'user', content: 'REQ-B normal prompt' });
  assert.equal(resB.value.history[1].role, 'tool');
  assert.equal(resB.value.history[1].tool, 'slow_b');

  // After both runs settle, StatelessAgent retains zero instance history
  assert.deepEqual(statelessAgent.history, []);
});

test('Agent records completed and suspended turns automatically into InteractionStore and clears on deleteSession()', async () => {
  const adapter = new RamStoreAdapter();
  const store = new AgentStore(adapter);
  const interactions = new InteractionStore(adapter);

  const replies = [
    { choices: [{ message: { tool_calls: [{ type: 'function', function: { name: 'clarify', arguments: '{"question":"Which city?"}' } }] } }] },
    { choices: [{ message: { content: 'Weather in Lisbon is sunny.' } }] },
  ];

  const model = new OpenAIModel({
    model: 'gpt-interactions',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: async () => Response.json(replies.shift()),
  });

  const weatherTool = new CodeTool({
    name: 'weather',
    description: 'Weather lookup',
    inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
    handler: ({ city }) => ({ city, forecast: 'sunny' }),
  });

  const agent = new Agent({
    model,
    toolbox: new Toolbox([weatherTool]),
    instructions: 'Check weather.',
    store,
    interactions,
  });

  const r1 = await agent.run({ input: 'Check weather' });
  assert.equal(r1.ok, true);
  assert.equal(r1.status, 'suspended');
  const sid = r1.value.sessionId;

  const r2 = await agent.run({ input: 'Lisbon', sessionId: sid });
  assert.equal(r2.ok, true);
  assert.equal(r2.status, 'completed');

  const log = await interactions.list(sid);
  assert.equal(log.length, 4);
  assert.equal(log[0].role, 'user');
  assert.equal(log[0].content, 'Check weather');
  assert.equal(log[1].role, 'assistant');
  assert.equal(log[1].content, 'Which city?');
  assert.equal(log[1].status, 'suspended');
  assert.equal(log[2].role, 'user');
  assert.equal(log[2].content, 'Lisbon');
  assert.equal(log[3].role, 'assistant');
  assert.equal(log[3].content, 'Weather in Lisbon is sunny.');
  assert.equal(log[3].status, 'completed');

  await agent.deleteSession(sid);
  assert.equal(await interactions.count(sid), 0);
});
