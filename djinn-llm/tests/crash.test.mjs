import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crashRuntime, effects } from './fixtures/crash-runtime.mjs';

for (const scenario of ['run-before-effect', 'run-after-effect', 'run-after-checkpoint', 'undo-before-effect', 'undo-after-effect', 'undo-after-checkpoint']) {
  test(`SIGKILL recovery: ${scenario}`, { timeout: 15000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'sybil-crash-'));
    const child = fork(fileURLToPath(new URL('./fixtures/crash-worker.mjs', import.meta.url)), [directory, scenario], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
      }
      await rm(directory, { recursive: true, force: true });
    });
    const checkpoint = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', () => reject(Error('Worker exited before the checkpoint')));
      child.once('message', message => message.type === 'checkpoint' ? resolve(message) : reject(Error(`Unexpected worker message: ${message.type}`)));
    });
    const exited = once(child, 'exit'); child.kill('SIGKILL');
    const [, signal] = await exited;
    assert.equal(signal, 'SIGKILL');

    const { agent, store } = crashRuntime(directory, scenario);
    const snapshot = await store.load(checkpoint.sessionId);
    assert.equal(snapshot.token, null, 'No token may survive acceptance of the interrupted interaction');
    const record = snapshot.active.history[0];
    assert.equal(record.id, checkpoint.executionId);
    const before = await effects(directory);
    const isUndo = scenario.startsWith('undo-');
    const checkpointed = scenario.endsWith('after-checkpoint');
    const hadEffect = !scenario.endsWith('before-effect');
    assert.equal(before.filter(entry => entry.operation === (isUndo ? 'undo' : 'run')).length, hadEffect ? 1 : 0);

    let continuation;
    if (checkpointed) {
      assert.equal(isUndo ? record.undo : record.status, 'completed');
      continuation = await agent.recover(checkpoint.sessionId);
    } else {
      assert.equal(isUndo ? record.undo : record.status, 'running');
      await assert.rejects(agent.recover(checkpoint.sessionId), error => error.code === 'RECOVERY_REQUIRED');
      // Failed recovery must not mutate the snapshot or invoke application logic.
      assert.deepEqual(await effects(directory), before);
      assert.equal((await store.load(checkpoint.sessionId)).token, null);
      continuation = isUndo
        ? await agent.recover(checkpoint.sessionId, { retryCompensation: true })
        : hadEffect
          ? await agent.recover(checkpoint.sessionId, { run: { action: 'complete', outcome: { type: 'next', step: 'finish', result: checkpoint.executionId } } })
          : await agent.recover(checkpoint.sessionId, { run: { action: 'retry' } });
    }
    assert.deepEqual(await effects(directory), before, 'Recovery itself must not run or undo work');
    const result = await agent.interact({ input: 'continue', token: continuation.token });
    assert.equal(result.status, 'completed');
    const after = await effects(directory);
    assert.equal(after.filter(entry => entry.operation === 'run').length, 1);
    assert.equal(after.filter(entry => entry.operation === 'undo').length, isUndo ? 1 : 0);
    assert.ok(after.every(entry => entry.id === checkpoint.executionId), 'Retries must preserve the idempotency key');
    const persisted = await store.load(checkpoint.sessionId);
    assert.equal(persisted.archive[0].history[0].status, 'completed');
    if (isUndo) assert.equal(persisted.archive[0].history[0].undo, 'completed');
  });
}
