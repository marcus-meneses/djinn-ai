import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DjinnLlm } from '../dist/llm/index.js';
import { OpenAIModel } from '@djinn-ai/models';

function memoryStore() {
  const sessions = new Map();
  return {
    exclusive: async (_id, op) => op(),
    load: async id => structuredClone(sessions.get(id) ?? null),
    save: async session => { sessions.set(session.id, structuredClone(session)); },
  };
}

const reply = content => Response.json({ choices: [{ message: { content } }] });
const route = name => Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name, arguments: '{}' } }] } }] });

test('router receives last 2 flow changes in recentFlows instead of full conversation transcript', async () => {
  const selectionContexts = [];
  const intentContexts = [];

  const smalltalk = {
    id: 'smalltalk',
    description: 'Casual talk.',
    initial: 'reply',
    steps: {
      reply: {
        instructions: 'Answer casually.',
        onExecute: () => ({ type: 'complete', output: 'I am doing well!' }),
        onUndo() {},
      },
    },
  };

  const reservation = {
    id: 'reservation',
    description: 'Book a table.',
    initial: 'ask_name',
    interrupts: { smalltalk: 'suspend' },
    steps: {
      ask_name: {
        instructions: 'Ask for guest name.',
        onExecute: () => ({ type: 'wait', resume: 'ask_time', instructions: 'Ask for reservation time.', output: 'What is your name?' }),
        onUndo() {},
      },
      ask_time: {
        instructions: 'Ask for reservation time.',
        onExecute: () => ({ type: 'wait', resume: 'confirm', instructions: 'Confirm booking.', output: 'What time?' }),
        onUndo() {},
      },
      confirm: {
        instructions: 'Confirm booking.',
        onExecute: ({ input }) => ({ type: 'complete', output: `Booked for ${input}` }),
        onUndo() {},
      },
    },
  };

  // Allow smalltalk to interrupt reservation
  smalltalk.interrupts = { reservation: 'suspend' };

  const agent = new DjinnLlm({
    model: new OpenAIModel({
      model: randomUUID(),
      baseURL: 'https://fixture.invalid/v1',
      rateLimit: false,
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (!body.tools) {
          intentContexts.push(JSON.parse(body.messages[1].content));
          return reply('processed intent');
        }
        const context = JSON.parse(body.messages[1].content);
        selectionContexts.push(context);
        if (context.input === 'Book a table') return route('select_reservation');
        if (context.input === 'How are you?') return route('select_smalltalk');
        return route('continue');
      },
    }),
    flows: [reservation, smalltalk],
    store: memoryStore(),
  });

  // Turn 1: Start reservation (idle)
  const t1 = await agent.interact({ input: 'Book a table' });
  assert.equal(t1.output, 'What is your name?');
  assert.equal(selectionContexts.length, 1);
  assert.deepEqual(selectionContexts[0].recentFlows, []);
  assert.equal(selectionContexts[0].activeFlow, null);
  assert.equal(selectionContexts[0].previousReply, null);

  // Turn 2: Smalltalk interruption while reservation is waiting at ask_time
  const t2 = await agent.interact({ input: 'How are you?', token: t1.token });
  assert.equal(t2.output, 'I am doing well!');
  assert.equal(selectionContexts.length, 2);
  assert.deepEqual(selectionContexts[1].recentFlows, []);
  assert.equal(selectionContexts[1].activeFlow, 'reservation');
  assert.equal(selectionContexts[1].stepInstructions, 'Ask for reservation time.');
  assert.equal(selectionContexts[1].previousReply, 'What is your name?');

  // Turn 3: User answers the reservation name question after smalltalk completed
  // Smalltalk completed in Turn 2, archiving smalltalk and restoring reservation to activeFlow.
  const t3 = await agent.interact({ input: 'Marcus', token: t2.token });
  assert.equal(t3.output, 'What time?');
  assert.equal(selectionContexts.length, 3);
  assert.equal(selectionContexts[2].activeFlow, 'reservation');
  assert.deepEqual(selectionContexts[2].recentFlows, [
    { flow: 'smalltalk', status: 'completed' },
  ]);
  assert.equal(selectionContexts[2].previousReply, 'I am doing well!');

  // Turn 4: Next step in reservation
  const t4 = await agent.interact({ input: '7 PM', token: t3.token });
  assert.equal(t4.output, 'Booked for 7 PM');
  assert.equal(selectionContexts.length, 4);
  assert.equal(selectionContexts[3].activeFlow, 'reservation');
  assert.deepEqual(selectionContexts[3].recentFlows, [
    { flow: 'smalltalk', status: 'completed' },
  ]);
  assert.equal(selectionContexts[3].previousReply, 'What time?');
});

test('recentFlows is strictly capped at the last 2 flow transitions', async () => {
  const selectionContexts = [];
  const quickFlow = (id, output) => ({
    id,
    description: `Flow ${id}`,
    initial: 'run',
    steps: { run: { instructions: `Run ${id}`, onExecute: () => ({ type: 'complete', output }), onUndo() {} } },
  });

  const flows = [
    quickFlow('f1', 'done 1'),
    quickFlow('f2', 'done 2'),
    quickFlow('f3', 'done 3'),
    quickFlow('f4', 'done 4'),
  ];

  const agent = new DjinnLlm({
    model: new OpenAIModel({
      model: randomUUID(),
      baseURL: 'https://fixture.invalid/v1',
      rateLimit: false,
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body);
        if (!body.tools) return reply('intent');
        const context = JSON.parse(body.messages[1].content);
        selectionContexts.push(context);
        return route(`select_${context.input}`);
      },
    }),
    flows,
    store: memoryStore(),
  });

  const r1 = await agent.interact({ input: 'f1' });
  const r2 = await agent.interact({ input: 'f2', token: r1.token });
  const r3 = await agent.interact({ input: 'f3', token: r2.token });
  await agent.interact({ input: 'f4', token: r3.token });

  assert.equal(selectionContexts.length, 4);
  // Turn 1: empty
  assert.deepEqual(selectionContexts[0].recentFlows, []);
  // Turn 2: after f1 completed
  assert.deepEqual(selectionContexts[1].recentFlows, [{ flow: 'f1', status: 'completed' }]);
  // Turn 3: after f1 and f2 completed
  assert.deepEqual(selectionContexts[2].recentFlows, [
    { flow: 'f1', status: 'completed' },
    { flow: 'f2', status: 'completed' },
  ]);
  // Turn 4: only the last 2 (f2 and f3), f1 was pruned!
  assert.deepEqual(selectionContexts[3].recentFlows, [
    { flow: 'f2', status: 'completed' },
    { flow: 'f3', status: 'completed' },
  ]);
});
