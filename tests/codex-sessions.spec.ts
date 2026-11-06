import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CodexSessions, type CodexSessionOptions } from '../src/runtime/codex-sessions.ts'
import type { RuntimeActivity, RuntimeEvent, RuntimeStore } from '../src/runtime/ports.ts'
import { FakeCodex } from './fixtures/codex.ts'
const stopping: CodexSessions[] = []
afterEach(async () => { for (const sessions of stopping.splice(0)) await sessions.stop() })
function harness(data = new Map<string, unknown>(), rpc = new FakeCodex(), authorize?: CodexSessionOptions['authorize'], reasoningEffort?: CodexSessionOptions['reasoningEffort']) {
  const store: RuntimeStore = { get: <T>(key: string) => structuredClone(data.get(key)) as T | undefined,
    set: (key, value) => { data.set(key, structuredClone(value)) }, keys: prefix => [...data.keys()].filter(key => key.startsWith(prefix)) }
  const events: RuntimeEvent[] = [], activity: RuntimeActivity[] = [], write = vi.fn(async (args: unknown) => ({ saved: z.object({ value: z.string() }).parse(args).value }))
  const sessions = new CodexSessions({ store, connection: rpc, sandbox: 'workspace-write', prompt: () => 'Keep task scope.',
    authorize, reasoningEffort, tools: () => [{ name: 'write_once', description: 'Test write', schema: z.object({ value: z.string() }), execute: write }], onEvent: event => { events.push(event) }, onActivity: event => { activity.push(event) } })
  stopping.push(sessions)
  const spec = { id: 'worker-a', cwd: process.cwd(), role: 'worker' as const, model: 'test-model' }
  return { sessions, rpc, data, events, activity, write, spec, store }
}
it('publishes only public progress for the active native turn without persisting private tool data', async () => {
  const h = harness(); await h.sessions.ensure(h.spec); await h.sessions.deliver('worker-a', 'one', 'PRIVATE_SENTINEL')
  const notify = (method: string, turnId: string, type: string, status?: string) => h.rpc.emit('notification', { method, params: { threadId: 'thread-1', turnId, item: { type, status, output: 'PRIVATE_SENTINEL' } } })
  notify('item/started', 'turn-1', 'reasoning')
  notify('item/started', 'other-turn', 'commandExecution')
  notify('item/started', 'turn-1', 'webSearch')
  notify('item/completed', 'turn-1', 'webSearch', 'completed')
  h.rpc.call('thread-1', 'write_once', { value: 'PRIVATE_SENTINEL' }, 'tool')
  await vi.waitFor(() => expect(h.rpc.replies.get('tool')?.success).toBe(true))
  h.rpc.finish('thread-1', 'turn-1')
  expect(h.activity.map(item => item.phase)).toEqual(['working', 'searching', 'tool_done', 'running', 'tool_done', 'done'])
  expect(h.activity.every(item => item.sessionId === 'worker-a' && item.requestId === 'one' && item.turnId === 'turn-1')).toBe(true)
  expect(JSON.stringify(h.activity)).not.toContain('PRIVATE_SENTINEL')
})
it.each([undefined, 'xhigh'] as const)('applies reasoning effort %s to every turn after thread reuse and restart', async effort => {
  const h = harness(undefined, undefined, undefined, effort)
  await h.sessions.ensure(h.spec); await h.sessions.deliver(h.spec.id, 'first', 'First')
  h.rpc.finish('thread-1', 'turn-1')
  await h.sessions.deliver(h.spec.id, 'followup', 'Follow up'); h.rpc.finish('thread-1', 'turn-2')
  await h.sessions.stop()
  const rpc = new FakeCodex(); rpc.threads = h.rpc.threads
  const restored = harness(h.data, rpc, undefined, effort)
  await restored.sessions.ensure(h.spec); await restored.sessions.deliver(h.spec.id, 'restart', 'After restart')
  expect(rpc.calls.some(call => call.method === 'thread/start')).toBe(false)
  const turns = [...h.rpc.calls, ...rpc.calls].filter(call => call.method === 'turn/start')
  expect(turns).toHaveLength(3)
  for (const call of turns) expect(call.params.collaborationMode.settings).toMatchObject({ model: h.spec.model, reasoning_effort: effort ?? null })
})
it('reuses the persistent thread and serializes followups while other sessions keep running', async () => {
  const h = harness(); await h.sessions.ensure(h.spec)
  await h.sessions.deliver('worker-a', 'one', 'First input')
  const second = h.sessions.deliver('worker-a', 'two', 'Continue with this change')
  await h.sessions.ensure({ ...h.spec, id: 'orchestrator', role: 'orchestrator' }); await h.sessions.deliver('orchestrator', 'three', 'Status query')
  expect(h.rpc.calls.filter(call => call.method === 'turn/start')).toHaveLength(2)
  h.rpc.finish('thread-1', 'turn-1')
  await second
  expect(h.rpc.threads.get('thread-1')!.turns).toHaveLength(2)
  expect(h.rpc.calls.filter(call => call.method === 'thread/start')).toHaveLength(2)
  await h.sessions.deliver('worker-a', 'two', 'Continue with this change')
  expect(h.rpc.calls.filter(call => call.method === 'turn/start')).toHaveLength(3)
  await expect(h.sessions.deliver('worker-a', 'two', 'Different content')).rejects.toThrow('different content')
})
it('reconciles a lost start response from persisted history without submitting the input again', async () => {
  const h = harness(); await h.sessions.ensure(h.spec); h.rpc.loseStart = true
  await expect(h.sessions.deliver('worker-a', 'one', 'Generate once')).rejects.toThrow('Response lost')
  expect(h.sessions.status('worker-a')).toBe('unknown')
  const next = new FakeCodex(); next.threads = h.rpc.threads
  const restored = harness(h.data, next); await restored.sessions.ensure(h.spec)
  expect(restored.sessions.status('worker-a')).toBe('running')
  next.finish('thread-1', 'turn-1', 'completed', 'Artifact is ready')
  await restored.sessions.deliver('worker-a', 'one', 'Generate once')
  expect(next.calls.some(call => call.method === 'turn/start')).toBe(false)
  expect(restored.events.find(event => event.type === 'completed')?.text).toBe('Artifact is ready')
})
it('holds unknown submissions with no matching history instead of silently re-executing', async () => {
  const h = harness(); await h.sessions.ensure(h.spec); h.rpc.loseStart = true
  await expect(h.sessions.deliver('worker-a', 'one', 'External write')).rejects.toThrow()
  h.rpc.threads.get('thread-1')!.turns = []
  await h.sessions.reconcile('worker-a')
  expect(h.sessions.status('worker-a')).toBe('unknown')
  await expect(h.sessions.deliver('worker-a', 'one', 'External write')).rejects.toThrow('operator reconciliation')
  expect(h.rpc.calls.filter(call => call.method === 'turn/start')).toHaveLength(1)
})
it('deduplicates tool receipts, rechecks scope, and refuses a conflicting repeated call ID', async () => {
  const h = harness(); await h.sessions.ensure(h.spec); await h.sessions.deliver('worker-a', 'one', 'Write')
  h.rpc.call('thread-1', 'write_once', { value: 'first' }, 'same')
  await vi.waitFor(() => expect(h.rpc.replies.get('same')?.success).toBe(true))
  h.rpc.replies.delete('same'); h.rpc.call('thread-1', 'write_once', { value: 'first' }, 'same')
  await vi.waitFor(() => expect(h.rpc.replies.get('same')?.success).toBe(true)); expect(h.write).toHaveBeenCalledTimes(1)
  h.rpc.call('thread-1', 'write_once', { value: 'changed' }, 'same')
  await vi.waitFor(() => expect(h.rpc.replies.get('same')?.success).toBe(false)); expect(h.write).toHaveBeenCalledTimes(1)
  h.rpc.finish('thread-1', 'turn-1')
  h.rpc.call('thread-1', 'write_once', { value: 'late' }, 'late')
  await vi.waitFor(() => expect(h.rpc.replies.get('late')?.success).toBe(false)); expect(h.write).toHaveBeenCalledTimes(1)
})
it('checks authorization again when a queued input finally reaches the executor', async () => {
  const h = harness(); await h.sessions.ensure(h.spec); await h.sessions.deliver('worker-a', 'one', 'Long work')
  let allowed = true
  const next = h.sessions.deliver('worker-a', 'two', 'New action', () => { if (!allowed) throw new Error('Authorization revoked') })
  const rejected = expect(next).rejects.toThrow('Authorization revoked'); allowed = false
  h.rpc.finish('thread-1', 'turn-1'); await rejected
  expect(h.rpc.calls.filter(call => call.method === 'turn/start')).toHaveLength(1)
})
it('does not confuse a failed native turn with completed business work', async () => {
  const h = harness(); await h.sessions.ensure(h.spec); await h.sessions.deliver('worker-a', 'one', 'Do work')
  h.rpc.finish('thread-1', 'turn-1', 'failed')
  expect(h.events.some(event => event.type === 'failed')).toBe(true)
  expect(h.events.some(event => event.type === 'completed')).toBe(false)
})
it('preserves usage evidence independently of task completion', async () => {
  const h = harness(); await h.sessions.ensure(h.spec)
  h.rpc.emit('notification', { method: 'thread/tokenUsage/updated', params: { threadId: 'thread-1', tokenUsage: { total: { inputTokens: 1200, cachedInputTokens: 800 } } } })
  expect(h.data.get('runtime:codex:usage:worker-a')).toEqual({ total: { inputTokens: 1200, cachedInputTokens: 800 } })
  expect(h.events).toHaveLength(0)
})
it('retains a confirmed turn when its start response is lost after the notification', async () => {
  const h = harness(); await h.sessions.ensure(h.spec); h.rpc.earlyAccepted = true; h.rpc.loseStart = true
  await h.sessions.deliver('worker-a', 'one', 'Only once')
  await vi.waitFor(() => expect(h.sessions.status('worker-a')).toBe('running'))
  expect(h.events.some(event => event.type === 'unknown')).toBe(false)
  expect(h.rpc.calls.filter(call => call.method === 'turn/start')).toHaveLength(1)
})
it('retries a failed resume instead of mistaking loaded metadata for a connected session', async () => {
  const h = harness(); await h.sessions.ensure(h.spec); await h.sessions.deliver('worker-a', 'one', 'Work')
  const rpc = new FakeCodex(); rpc.threads = h.rpc.threads; rpc.failResume = true
  const restored = harness(h.data, rpc)
  await expect(restored.sessions.ensure(h.spec)).rejects.toThrow('resume failure')
  await restored.sessions.ensure(h.spec)
  expect(rpc.calls.filter(call => call.method === 'thread/resume')).toHaveLength(2)
})
it('stores notices without waking a model and records when a current prompt reaches it', async () => {
  const h = harness(); await h.sessions.ensure(h.spec)
  h.sessions.notice('worker-a', 'policy', 'Updated scope')
  expect(h.sessions.noticePending('worker-a', 'policy')).toBe(true)
  expect(h.rpc.calls.some(call => call.method === 'turn/start')).toBe(false)
  await h.sessions.deliver('worker-a', 'one', 'Work')
  expect(h.sessions.noticePending('worker-a', 'policy')).toBe(false)
  expect(h.rpc.calls.find(call => call.method === 'turn/start')!.params.collaborationMode.settings.developer_instructions).toContain('Updated scope')
})
it('cancels an expired queued input and lets the next authorized input proceed', async () => {
  const h = harness(undefined, undefined, (_session, request) => request === 'stale' ? 'cancel' : undefined)
  await h.sessions.ensure(h.spec); await h.sessions.deliver('worker-a', 'one', 'Long work')
  const stale = expect(h.sessions.deliver('worker-a', 'stale', 'Expired work')).rejects.toThrow('authorization expired')
  const fresh = h.sessions.deliver('worker-a', 'fresh', 'Authorized work')
  h.rpc.finish('thread-1', 'turn-1'); await stale; await fresh
  expect(h.rpc.calls.filter(call => call.method === 'turn/start')).toHaveLength(2)
})
it('imports completed native image bytes once and exposes verified task-local artifacts', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'codex-artifact-test-')), h = harness()
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL1sAAAAASUVORK5CYII='
  try {
    await h.sessions.ensure({ ...h.spec, cwd }); await h.sessions.deliver('worker-a', 'one', 'Generate an image')
    const image = { type: 'imageGeneration', id: 'native-image', status: 'completed', result: png }
    h.rpc.emit('notification', { method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item: image } })
    h.rpc.call('thread-1', 'runtime_native_artifacts', {}, 'artifacts')
    await vi.waitFor(() => expect(h.rpc.replies.get('artifacts')?.success).toBe(true))
    const artifact = JSON.parse(h.rpc.replies.get('artifacts').contentItems[0].text)[0].artifact
    expect(readFileSync(artifact.path)).toEqual(Buffer.from(png, 'base64'))
    expect(artifact.path.startsWith(join(cwd, 'artifacts'))).toBe(true)
    h.rpc.finish('thread-1', 'turn-1')
    expect(h.events.find(event => event.type === 'completed')?.artifacts?.[0]).toEqual(artifact)
    expect(JSON.stringify(h.data.get('runtime:codex:items:worker-a:turn-1'))).not.toContain(png)
  } finally { await h.sessions.stop(); rmSync(cwd, { recursive: true, force: true }) }
})
it('replays a committed completion intent if the process dies before its event consumer runs', async () => {
  const h = harness(); await h.sessions.ensure(h.spec); await h.sessions.deliver('worker-a', 'one', 'Work')
  const transaction = vi.fn()
  h.store.atomic = work => { transaction(); return work() }
  h.store.afterCommit = () => { /* Simulate exit after commit, before callbacks. */ }
  h.rpc.finish('thread-1', 'turn-1', 'completed', 'Verified result')
  expect(transaction).toHaveBeenCalledTimes(1)
  expect(h.sessions.status('worker-a')).toBe('idle')
  expect(h.events.some(event => event.type === 'completed')).toBe(false)
  const rpc = new FakeCodex(); rpc.threads = h.rpc.threads
  const restored = harness(h.data, rpc); await restored.sessions.ensure(h.spec); restored.sessions.replayEvents(); restored.sessions.replayEvents()
  expect(restored.events.filter(event => event.type === 'completed')).toHaveLength(1)
  expect(rpc.calls.some(call => call.method === 'turn/start')).toBe(false)
})
