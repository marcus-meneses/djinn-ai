import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DjinnEngine,
  Flow,
  FlowStore,
  FileStoreAdapter,
  Step,
} from '../dist/index.js';

test('Step.wait({ sensitive: true }) bypasses router and never persists raw input in snapshot or conversation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-sensitive-wait-'));
  try {
    const SECRET_PIN = 'SUPER-SECRET-994411';
    let selectCalls = 0;
    const seenInputs = [];

    const authFlow = {
      id: 'auth',
      description: 'Authenticate user',
      initial: 'ask_pin',
      steps: {
        ask_pin: {
          onExecute() {
            return Step.wait({
              resume: 'verify_pin',
              sensitive: true,
              output: 'Enter your secret PIN.',
            });
          },
          onUndo() {},
        },
        verify_pin: {
          onExecute(context) {
            seenInputs.push(context.input);
            if (context.input !== SECRET_PIN) {
              return Step.wait({
                resume: 'verify_pin',
                sensitive: true,
                output: 'Wrong PIN. Try again.',
              });
            }
            return Flow.complete({ output: 'Authenticated!' });
          },
          onUndo() {},
        },
      },
    };

    const store = new FlowStore(new FileStoreAdapter(dir));
    const engine = new DjinnEngine(
      {
        select: async () => {
          selectCalls++;
          return { type: 'flow', flow: 'auth' };
        },
        createStepExtras: () => ({}),
        createSubStepExtras: () => ({}),
      },
      { flows: [authFlow], store },
    );

    const turn1 = await engine.interact({ input: 'log me in' });
    assert.equal(turn1.status, 'waiting');
    assert.equal(selectCalls, 1);

    // Wrong PIN turn: router MUST NOT be called.
    const turn2 = await engine.interact({ input: 'WRONG-PIN-000', token: turn1.token });
    assert.equal(turn2.status, 'waiting');
    assert.equal(turn2.output, 'Wrong PIN. Try again.');
    assert.equal(selectCalls, 1);

    // Correct PIN turn: router MUST NOT be called.
    const turn3 = await engine.interact({ input: SECRET_PIN, token: turn2.token });
    assert.equal(turn3.status, 'completed');
    assert.equal(turn3.output, 'Authenticated!');
    assert.equal(selectCalls, 1);
    assert.deepEqual(seenInputs, ['WRONG-PIN-000', SECRET_PIN]);

    // Raw secret MUST NOT exist anywhere in the persisted session JSON file (input, history, or conversation).
    const rawSnapshot = await readFile(join(dir, `${turn3.sessionId}.json`), 'utf8');
    assert.equal(rawSnapshot.includes(SECRET_PIN), false);
    assert.equal(rawSnapshot.includes('WRONG-PIN-000'), false);

    const loaded = await store.load(turn3.sessionId);
    assert.ok(loaded.conversation.some(m => m.role === 'user' && m.content === '[redacted]'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
