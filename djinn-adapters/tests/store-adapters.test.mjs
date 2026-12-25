import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RamStoreAdapter } from '@djinn-ai/core';
import { FileStoreAdapter } from '../dist/file.js';
import { runStoreAdapterSuite } from '../../djinn-core/tests/store-contract.mjs';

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
