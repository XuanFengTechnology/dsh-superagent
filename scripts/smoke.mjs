import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, SettingsSchema, Engine, record, SOURCE_PARTICIPANT_API, SOURCE_BACKENDS_API, routingPolicy, saveRoutingPolicy, isParticipant } from '../lib/extension.js';
import { Config } from '../lib/index.js';
const directory = mkdtempSync(join(tmpdir(), 'superagent-smoke-'));
let store;
try {
  if (SOURCE_PARTICIPANT_API !== 1 || !isParticipant({ human: false, participant: 'agent' }) || isParticipant({ human: false })) throw new Error('Agent participant contract missing');
  Config({ stateDir: directory, standalone: true });
  store = new Store(join(directory, 'orchestrator.sqlite'));
  store.saveSettings(SettingsSchema.parse({}));
  if (SOURCE_BACKENDS_API !== 1) throw new Error('Backend configuration contract missing');
  saveRoutingPolicy(store, 0, { image: 'dsh' }, 'smoke');
  store.set(record('smoke'), 'persisted');
  store.close(); store = new Store(join(directory, 'orchestrator.sqlite'));
  if (store.get(record('smoke')) !== 'persisted' || typeof Engine !== 'function') throw new Error('Runtime smoke failed');
  if (routingPolicy(store).routes.image !== 'dsh' || routingPolicy(store).revision !== 1) throw new Error('Routing persistence smoke failed');
  console.log(JSON.stringify({ smoke: 'passed', node: process.version, platform: process.platform, arch: process.arch }));
} finally { store?.close(); rmSync(directory, { recursive: true, force: true }); }
