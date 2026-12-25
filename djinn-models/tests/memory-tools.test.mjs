import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore, RamStoreAdapter } from '@djinn-ai/core';
import { memoryTools } from '../dist/index.js';

test('memoryTools pinned id hides id from schema and supports remember, recall, search_memory, forget', async () => {
  const store = new MemoryStore(new RamStoreAdapter());
  const box = memoryTools(store, { id: 'user-42' });

  // id is hidden from LLM schemas when pinned
  for (const desc of box.list()) {
    assert.equal('id' in (desc.inputSchema.properties ?? {}), false);
  }

  const saved = await box.call('remember', { key: 'drink', value: 'Flat White', tags: ['preferences'] });
  assert.equal(saved.ok, true);
  await box.call('remember', { key: 'city', value: 'Curitiba', tags: ['profile'] });

  const byKey = await box.call('recall', { key: 'drink' });
  assert.equal(byKey.ok, true);
  assert.equal(byKey.value.found, true);
  assert.equal(byKey.value.entry.value, 'Flat White');

  const byTag = await box.call('recall', { tag: 'preferences' });
  assert.equal(byTag.ok, true);
  assert.equal(byTag.value.entries.length, 1);

  const all = await box.call('recall', {});
  assert.equal(all.ok, true);
  assert.equal(all.value.entries.length, 2);

  const searched = await box.call('search_memory', { term: 'white' });
  assert.equal(searched.ok, true);
  assert.deepEqual(searched.value.entries.map(e => e.key), ['drink']);

  const forgot = await box.call('forget', { key: 'drink' });
  assert.equal(forgot.ok, true);
  assert.equal(forgot.value.deleted, true);

  // Read-only view via Toolbox.enable()
  const readOnly = box.enable(['recall', 'search_memory']);
  assert.deepEqual(readOnly.list().map(t => t.name).sort(), ['recall', 'search_memory']);
});

test('memoryTools unpinned mode requires id and enforces allowedIds + prefix', async () => {
  const store = new MemoryStore(new RamStoreAdapter());
  const box = memoryTools(store, { allowedIds: ['org-1', 'org-2'], prefix: 'org_' });

  assert.deepEqual(
    box.list().map(t => t.name).sort(),
    ['org_forget', 'org_recall', 'org_remember', 'org_search_memory'],
  );

  const okWrite = await box.call('org_remember', { id: 'org-1', key: 'plan', value: 'enterprise', tags: ['billing'] });
  assert.equal(okWrite.ok, true);

  const denied = await box.call('org_recall', { id: 'org-secret', key: 'plan' });
  assert.equal(denied.ok, false);
  assert.equal(denied.problem.code, 'TOOL_EXECUTION_FAILED');
});
