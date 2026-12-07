import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStoreAdapter, MemoryStoreAdapter } from '../dist/index.js';
import { runStoreAdapterSuite } from './store-contract.mjs';

runStoreAdapterSuite('MemoryStoreAdapter', async () => ({
  adapter: new MemoryStoreAdapter(),
}));

runStoreAdapterSuite('FileStoreAdapter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-file-adapter-'));
  return {
    adapter: new FileStoreAdapter(dir),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
});
