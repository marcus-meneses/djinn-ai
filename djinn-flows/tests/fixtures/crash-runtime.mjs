import { withIntent } from './routing.mjs';
import { routingContext, routingResponse } from './routing.mjs';
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DjinnLlm } from '../../dist/llm/index.js';
import { OpenAIModel } from '@djinn-ai/models';
import { FlowStore } from '@djinn-ai/core';
import { FileStoreAdapter } from '@djinn-ai/adapters/file';

export async function effects(directory) {
  const raw = await readFile(join(directory, 'effects.jsonl'), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return ''; throw error;
  });
  return raw.trim() ? raw.trim().split('\n').map(line => JSON.parse(line)) : [];
}

export function crashRuntime(directory, scenario, checkpoint = async () => {}) {
  const base = new FlowStore(new FileStoreAdapter(join(directory, 'sessions')));
  const pause = async (name, sessionId, executionId) => {
    if (scenario === name) await checkpoint({ sessionId, executionId });
  };
  // An application-defined, durable idempotency check for the simulated external API.
  const effect = async (operation, id) => {
    if (!(await effects(directory)).some(entry => entry.operation === operation && entry.id === id)) {
      await appendFile(join(directory, 'effects.jsonl'), `${JSON.stringify({ operation, id })}\n`);
    }
  };
  const undoScenario = scenario.startsWith('undo-');
  const main = { id: 'main', description: 'Work', initial: 'work', steps: {
    work: { instructions: 'Process the supplied test input.',
      async onExecute({ sessionId, executionId }) {
        await pause('run-before-effect', sessionId, executionId);
        await effect('run', executionId);
        await pause('run-after-effect', sessionId, executionId);
        return undoScenario ? { type: 'wait', resume: 'finish', instructions: 'Wait for continuation.', result: executionId } : { type: 'next', step: 'finish', result: executionId };
      },
      async onUndo({ sessionId, executionId }) {
        await pause('undo-before-effect', sessionId, executionId);
        await effect('undo', executionId);
        await pause('undo-after-effect', sessionId, executionId);
      },
    },
    finish: { instructions: 'Process the supplied test input.', onExecute: () => ({ type: 'complete', output: 'finished' }), onUndo() {} },
  } };
  const cancel = { id: 'cancel', description: 'Cancel work', initial: 'cancel', interrupts: { main: 'compensate' },
    steps: { cancel: { instructions: 'Process the supplied test input.', onExecute: () => ({ type: 'complete', output: 'canceled' }), onUndo() {} } } };
  const store = {
    exclusive: base.exclusive.bind(base), load: base.load.bind(base), delete: base.delete.bind(base),
    async save(session) {
      await base.save(session);
      const last = session.active?.history.at(-1);
      if (session.active?.flow === 'main' && last?.step === 'work' && last.status === 'completed') {
        if (session.phase === 'execution' && session.active.position === 'finish' && last.transition?.type === 'next') {
          await pause('run-after-checkpoint', session.id, last.id);
        }
        if (session.phase === 'compensation' && last.undo === 'completed') {
          await pause('undo-after-checkpoint', session.id, last.id);
        }
      }
    },
  };
  const agent = new DjinnLlm({
    model: new OpenAIModel({
      model: 'crash-test',
      baseURL: 'http://fixture.invalid/v1',
      rateLimit: false,
      fetch: withIntent(async (_url, request) => {
        const body = JSON.parse(request.body); const context = routingContext(body);
        const flow = context.input === 'interrupt' && context.activeFlow === 'main' ? 'cancel' : context.activeFlow ? null : 'main';
        return routingResponse(body, flow);
      }),
    }),
    flows: [main, cancel],
    store,
  });
  return { agent, store: base };
}
