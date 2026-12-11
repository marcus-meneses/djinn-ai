import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStoreAdapter, RamStoreAdapter } from '../dist/index.js';
import { runStoreAdapterSuite } from './store-contract.mjs';

runStoreAdapterSuite('RamStoreAdapter', async () => ({
  adapter: new RamStoreAdapter(),
}));

runStoreAdapterSuite('FileStoreAdapter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'djinn-file-adapter-'));
  return {
    adapter: new FileStoreAdapter(dir),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
});
