import { Store, loadSeedRecords } from './lib/store.mjs';
import { createPolicy } from './lib/policy.mjs';
import { createApp } from './lib/app.mjs';

export async function createService({ records = null, file = null, clock = () => new Date() } = {}) {
  const store = new Store(records ?? await loadSeedRecords(), { file });
  const app = createApp(store, { clock });
  return { store, app, clock, policy: () => createPolicy(store, { clock }) };
}
