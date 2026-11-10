// Opt-in live acceptance: no business Source, messages, native tools or employee database.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const [modulePath, executable, evidencePath] = process.argv.slice(2);
if (!modulePath || !executable || !evidencePath) throw new Error('Usage: verify-codex-transport.mjs <lib/codex.js> <executable> <evidence.json>');
const moduleUrl = pathToFileURL(resolve(modulePath));
const { CodexRpc, CodexSessions } = await import(moduleUrl.href);
const { z } = createRequire(moduleUrl)('zod');
const cwd = mkdtempSync(join(tmpdir(), 'codex-compatibility-'));
const data = new Map(), events = [];
const store = {
  get: key => structuredClone(data.get(key)),
  set: (key, value) => data.set(key, structuredClone(value)),
  keys: prefix => [...data.keys()].filter(key => key.startsWith(prefix)),
};
let blocked = false, released = false, calls = 0, unblock;
const gate = new Promise(resolve => { unblock = resolve; });
const marker = 'PERSISTED-CEDAR-472';
const waitFor = async (predicate, label) => {
  const deadline = Date.now() + 90000;
  while (!predicate()) {
    if (events.some(event => ['failed', 'unknown', 'interrupted'].includes(event.type))) throw new Error(`${label}: runtime reported an unsuccessful turn`);
    if (Date.now() >= deadline) throw new Error(`${label}: timed out`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
};
const make = () => {
  const rpc = new CodexRpc({ executable, cwd });
  const sessions = new CodexSessions({
    store, connection: rpc, sandbox: 'read-only',
    prompt: () => 'Runtime acceptance only. Never use shell, web, files, subagents or native tools. Use hold_test only when requested. Reply briefly.',
    tools: () => [{ name: 'hold_test', description: 'Wait for the test controller and return its marker.', schema: z.object({}),
      execute: async () => { calls++; blocked = true; await gate; released = true; return { marker }; } }],
    onEvent: event => {
      events.push(event);
      console.log(JSON.stringify({ event: event.type, request: event.requestId }));
    },
  });
  return { rpc, sessions };
};
let active = make();
try {
  await active.rpc.start();
  const account = await active.rpc.request('account/read', { refreshToken: false });
  assert.equal(account.account?.type, 'apiKey', 'The selected executable must use API Key authentication');
  const catalog = await active.rpc.request('model/list', {});
  const model = process.env.SUPERAGENT_LIVE_MODEL ?? catalog.data.find(item => item.isDefault)?.model;
  assert(model, 'A default API model is required');
  console.log(JSON.stringify({ phase: 'connected', model, authentication: 'apiKey' }));
  const spec = { id: 'worker-live-api', cwd, role: 'worker', model };
  await active.sessions.ensure(spec);
  await active.sessions.deliver(spec.id, 'slow', 'Call hold_test exactly once. Wait for its result and reply with its marker.');
  await waitFor(() => blocked, 'dynamic tool');
  await active.sessions.ensure({ ...spec, id: 'main-live-api', role: 'orchestrator' });
  await active.sessions.deliver('main-live-api', 'status', 'Do not call tools. Reply exactly STATUS-READY.');
  await waitFor(() => events.some(event => event.requestId === 'status' && event.type === 'completed'), 'parallel thread');
  assert(events.find(event => event.requestId === 'status' && event.type === 'completed').text.includes('STATUS-READY'));
  assert.equal(released, false);
  unblock();
  await waitFor(() => events.some(event => event.requestId === 'slow' && event.type === 'completed'), 'worker completion');
  assert(events.find(event => event.requestId === 'slow' && event.type === 'completed').text.includes(marker));
  assert.equal(calls, 1);
  const before = structuredClone(store.get(`runtime:codex:session:${spec.id}`));
  await active.sessions.stop();
  active = make();
  await active.rpc.start();
  await active.sessions.ensure(spec);
  await active.sessions.deliver(spec.id, 'recall', 'Without using tools, reply with the exact marker returned by hold_test in our previous turn.');
  await waitFor(() => events.some(event => event.requestId === 'recall' && event.type === 'completed'), 'persistent resume');
  assert(events.find(event => event.requestId === 'recall' && event.type === 'completed').text.includes(marker));
  assert.equal(store.get(`runtime:codex:session:${spec.id}`).threadId, before.threadId);
  assert.equal(calls, 1);
  const evidence = { at: new Date().toISOString(), model, authentication: 'apiKey', dynamicToolCalls: calls,
    parallelThreadCompletedWhileWorkerBlocked: true, persistentThreadReused: true,
    usage: store.get(`runtime:codex:usage:${spec.id}`) ?? null };
  writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ verified: evidence }));
  for (const key of store.keys('runtime:codex:session:')) {
    const threadId = store.get(key)?.threadId;
    if (threadId) await active.rpc.request('thread/archive', { threadId }).catch(() => {});
  }
} finally {
  unblock();
  await active.sessions.stop();
  rmSync(cwd, { recursive: true, force: true });
}
