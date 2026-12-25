import { RamStoreAdapter } from '../dist/index.js';
import { runStoreAdapterSuite } from './store-contract.mjs';

runStoreAdapterSuite('RamStoreAdapter', async () => ({
  adapter: new RamStoreAdapter(),
}));
