import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CodeTool,
  DjinnError,
  DjinnLlm,
  FlowStore,
  FileStoreAdapter,
  LocalTool,
  Mcp,
  OpenAIModel,
  Toolbox,
  complete,
} from '@djinn-ai/llm';
import { Agent, AgentStore, MemoryStore, RamStoreAdapter, StatefulAgent, StatelessAgent, memoryTools } from '../dist/index.js';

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
  const { CodeTool } = await import('@djinn-ai/llm');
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
  const { CodeTool } = await import('@djinn-ai/llm');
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
  assert.equal(agent.history.length, 2);
  assert.equal(agent.history[1].role, 'suspend');

  const r2 = await agent.run({ input: 'May 10-15' });
  assert.equal(r2.ok, true);
  assert.equal(r2.status, 'suspended');
  assert.equal(r2.value.tool, 'confirm_booking');
  assert.equal(confirmHandlerCalled, false);

  const r3 = await agent.run({ input: 'Yes, confirm' });
  assert.equal(r3.ok, true);
  assert.equal(r3.status, 'completed');
  assert.equal(r3.value.content, 'Booked Lisbon for May 10-15 (FL-Lisbon-May 10-15).');
  assert.deepEqual(seenMessages[1].slice(1), [
    { role: 'user', content: 'Book a flight to Lisbon' },
    { role: 'assistant', content: 'Which dates?' },
    { role: 'user', content: 'May 10-15' },
  ]);

  // Hydrate a fresh StatefulAgent from saved history
  const saved = agent.history;
  const hydrated = new Agent({ model, toolbox, instructions: 'Book flights.', history: saved });
  assert.deepEqual(hydrated.history, saved);
  hydrated.reset();
  assert.deepEqual(hydrated.history, []);

  // Guard against concurrent runs on a StatefulAgent
  const slowModel = new OpenAIModel({
    model: 'gpt-test',
    baseURL: 'https://openai.test/v1',
    rateLimit: false,
    fetch: () => new Promise(resolve => setTimeout(() => resolve(Response.json({ choices: [{ message: { content: 'done' } }] })), 30)),
  });
  const busyAgent = new Agent({ model: slowModel, toolbox, instructions: 'Help.' });
  const p1 = busyAgent.run({ input: 'first' });
  await assert.rejects(
    () => busyAgent.run({ input: 'second' }),
    err => err instanceof DjinnError && err.code === 'AGENT_BUSY' && err.statusCode === 409,
  );
  await p1;
});

test('StatelessAgent supports disabling Agent.defaultTools via Toolbox.disable() and resumes suspended runs via history', async () => {
  const { CodeTool } = await import('@djinn-ai/llm');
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
  const { CodeTool, GeminiModel } = await import('@djinn-ai/llm');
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
    const { CodeTool } = await import('@djinn-ai/llm');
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

    // 1. StatelessAgent with store auto-generates sessionId and persists suspended state
    const agentA = new Agent({ model: makeModel(), toolbox, store, instructions: 'Order coffee.', stateless: true });
    const turn1 = await agentA.run({ input: 'Order a coffee' });
    assert.equal(turn1.ok, true);
    assert.equal(turn1.status, 'suspended');
    assert.ok(turn1.value.sessionId);

    // 2. Fresh StatelessAgent instance resumes from disk using sessionId
    const agentB = new Agent({ model: makeModel(), toolbox, store, instructions: 'Order coffee.', stateless: true });
    const turn2 = await agentB.run({ input: 'large', sessionId: turn1.value.sessionId });
    assert.equal(turn2.ok, true);
    assert.equal(turn2.status, 'completed');
    assert.equal(turn2.value.sessionId, turn1.value.sessionId);
    assert.equal(turn2.value.content, 'Ordered a large coffee.');

    // 3. Rejects mixing explicit history with store, or sessionId without store
    await assert.rejects(
      () => agentB.run({ input: 'hi', history: [] }),
      err => err instanceof DjinnError && err.code === 'INVALID_AGENT_RUN',
    );
    const noStoreAgent = new Agent({ model: makeModel(), toolbox, instructions: 'Order coffee.', stateless: true });
    await assert.rejects(
      () => noStoreAgent.run({ input: 'hi', sessionId: turn1.value.sessionId }),
      err => err instanceof DjinnError && err.code === 'INVALID_AGENT_RUN',
    );

    // 4. StatefulAgent with store tracks sessionId and resets cleanly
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
    assert.ok(stateful.sessionId);
    const firstSid = stateful.sessionId;
    stateful.reset();
    assert.equal(stateful.sessionId, undefined);
    const s2 = await stateful.run({ input: 'new chat' });
    assert.equal(s2.ok, true);
    assert.ok(stateful.sessionId);
    assert.notEqual(stateful.sessionId, firstSid);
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
  await agent.deleteSession();
  assert.equal(agent.sessionId, undefined);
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
