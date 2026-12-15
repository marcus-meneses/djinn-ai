import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DjinnEngine,
  DjinnError,
  Flow,
  FlowStore,
  FileStoreAdapter,
  InteractionStore,
  RamStoreAdapter,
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

test('Step.wait({ sensitive: true, escapeOn }) escapes retry loop on matching keyword/pattern while keeping non-matches shielded', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-core-sensitive-escape-'));
  try {
    const adapter = new FileStoreAdapter(dir);
    const store = new FlowStore(adapter);
    const interactions = new InteractionStore(new RamStoreAdapter());
    let selectCalls = 0;
    const routedInputs = [];
    let cancelled = false;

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
              escapeOn: {
                keywords: ['cancel', 'help'],
                patterns: ['^never\\s*mind$'],
              },
              output: 'Enter your secret PIN (or type cancel).',
            });
          },
          onUndo() {},
        },
        verify_pin: {
          onExecute(context) {
            if (context.input !== '994411') {
              return Step.wait({
                resume: 'verify_pin',
                sensitive: true,
                escapeOn: {
                  keywords: ['cancel', 'help'],
                  patterns: ['^never\\s*mind$'],
                },
                output: 'Wrong PIN. Try again or type cancel.',
              });
            }
            return Flow.complete({ output: 'Authenticated!' });
          },
          onCancel() {
            cancelled = true;
            return { output: 'Authentication cancelled.' };
          },
          onUndo() {},
        },
      },
    };

    const cancelFlow = {
      id: 'cancel_auth',
      description: 'Cancel active flow',
      initial: 'done',
      interrupts: { auth: 'compensate' },
      steps: {
        done: {
          onExecute() {
            return Flow.complete({ output: 'Cancelled by user.' });
          },
        },
      },
    };

    const createEngine = () => new DjinnEngine(
      {
        select: async ctx => {
          selectCalls++;
          routedInputs.push(ctx.input);
          if (ctx.input === 'log me in') return { type: 'flow', flow: 'auth' };
          return { type: 'flow', flow: 'cancel_auth' };
        },
        createStepExtras: () => ({}),
        createSubStepExtras: () => ({}),
      },
      { flows: [authFlow, cancelFlow], store, interactions },
    );

    const engine1 = createEngine();
    const t1 = await engine1.interact({ input: 'log me in' });
    assert.equal(t1.status, 'waiting');
    assert.equal(selectCalls, 1);

    // Non-matching wrong PIN stays shielded (no router call, redacted in snapshot & interactions).
    const t2 = await engine1.interact({ input: 'WRONG-SECRET-777', token: t1.token });
    assert.equal(t2.status, 'waiting');
    assert.equal(selectCalls, 1);

    // Survives cold reload from disk (JSON-serializable escapeOn).
    const engine2 = createEngine();
    const t3 = await engine2.interact({ input: '  NEVER MIND  ', token: t2.token });
    assert.equal(t3.status, 'completed');
    assert.equal(t3.output, 'Cancelled by user.');
    assert.equal(selectCalls, 2);
    assert.deepEqual(routedInputs, ['log me in', '  NEVER MIND  ']);
    assert.equal(cancelled, true);

    const rawSnapshot = await readFile(join(dir, `${t3.sessionId}.json`), 'utf8');
    assert.equal(rawSnapshot.includes('WRONG-SECRET-777'), false);

    const transcript = await interactions.list(t3.sessionId);
    const secretTurn = transcript.find(e => e.sensitive === true);
    assert.ok(secretTurn);
    assert.equal(secretTurn.content, '[REDACTED]');
    assert.equal(transcript.some(e => e.content === '  NEVER MIND  '), true);

    // Keyword escape check on a fresh session.
    const t4 = await engine2.interact({ input: 'log me in' });
    const t5 = await engine2.interact({ input: 'CANCEL', token: t4.token });
    assert.equal(t5.status, 'completed');
    assert.equal(t5.output, 'Cancelled by user.');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Step.wait fails fast on invalid escapeOn regex or non-sensitive escapeOn', () => {
  assert.throws(
    () => Step.wait({
      resume: 'verify',
      sensitive: true,
      escapeOn: { patterns: ['[unclosed'] },
    }),
    err => err instanceof DjinnError && err.code === 'INVALID_TRANSITION' && err.statusCode === 400,
  );

  assert.throws(
    () => Step.wait({
      resume: 'verify',
      sensitive: true,
      escapeOn: { keywords: [''] },
    }),
    err => err instanceof DjinnError && err.code === 'INVALID_TRANSITION' && err.statusCode === 400,
  );

  assert.throws(
    () => Step.wait({
      resume: 'verify',
      instructions: 'Wait for reply',
      escapeOn: { keywords: ['cancel'] },
    }),
    err => err instanceof DjinnError && err.code === 'INVALID_TRANSITION' && err.statusCode === 400,
  );
});
