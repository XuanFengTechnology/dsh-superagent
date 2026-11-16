import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { CodexSessions, type CodexSessionOptions } from '../src/runtime/codex-sessions.ts'
import type { RuntimeActivity, RuntimeEvent, RuntimeStore } from '../src/runtime/ports.ts'
import { FakeCodex } from './fixtures/codex.ts'
const stopping: CodexSessions[] = []
afterEach(async () => { for (const sessions of stopping.splice(0)) await sessions.stop() })
function harness(data = new Map<string, unknown>(), rpc = new FakeCodex(), authorize?: CodexSessionOptions['authorize'], reasoningEffort?: CodexSessionOptions['reasoningEffort'], toolFactory?: CodexSessionOptions['tools']) {
  const store: RuntimeStore = { get: <T>(key: string) => structuredClone(data.get(key)) as T | undefined,
    set: (key, value) => { data.set(key, structuredClone(value)) }, keys: prefix => [...data.keys()].filter(key => key.startsWith(prefix)) }
  const events: RuntimeEvent[] = [], activity: RuntimeActivity[] = [], write = vi.fn(async (args: unknown) => ({ saved: z.object({ value: z.string() }).parse(args).value }))
  const prompt = { text: 'Keep task scope.' }
  const sessions = new CodexSessions({ store, connection: rpc, sandbox: 'workspace-write', prompt: () => prompt.text,
    authorize, reasoningEffort, tools: toolFactory ?? (() => [{ name: 'write_once', description: 'Test write', schema: z.object({ value: z.string() }), execute: write }]), onEvent: event => { events.push(event) }, onActivity: event => { activity.push(event) } })
  stopping.push(sessions)
  const spec = { id: 'worker-a', cwd: process.cwd(), role: 'worker' as const, model: 'test-model' }
  return { sessions, rpc, data, events, activity, write, spec, store, prompt }
}
it('resumes only an exact compatible toolset while new threads receive the current tools', async () => {
  const legacy = { name: 'old_tool', description: 'Previously published', schema: z.object({}), execute: vi.fn(async () => 'old') }
  const added = { name: 'new_tool', description: 'New capability', schema: z.object({}), execute: vi.fn(async () => 'new') }
  const original = harness(undefined, undefined, undefined, undefined, () => [legacy])
  await original.sessions.ensure(original.spec); await original.sessions.deliver('worker-a', 'first', 'Original')
  original.rpc.finish('thread-1', 'turn-1'); await original.sessions.stop()
  const stored = structuredClone(original.data.get('runtime:codex:session:worker-a')) as { toolSchema: string }
  const rpc = new FakeCodex(); rpc.threads = original.rpc.threads; rpc.sequence = 1
  const restored = harness(original.data, rpc, undefined, undefined, actor => actor.toolProfile === 'compat-v1' ? [legacy] : [legacy, added])
  await restored.sessions.ensure(restored.spec)
  expect((original.data.get('runtime:codex:session:worker-a') as { toolSchema: string }).toolSchema).toBe(stored.toolSchema)
  await restored.sessions.deliver('worker-a', 'followup', 'Continue')
  const followup = rpc.calls.find(call => call.method === 'turn/start')!
  expect(followup.params.collaborationMode.settings.developer_instructions).toContain('retains its previous tool definitions')
  rpc.call('thread-1', 'old_tool', {}, 'old-call')
  rpc.call('thread-1', 'new_tool', {}, 'not-available')
  await vi.waitFor(() => expect(rpc.replies.get('not-available')?.success).toBe(false))
  await vi.waitFor(() => expect(rpc.replies.get('old-call')?.success).toBe(true))
  expect(added.execute).not.toHaveBeenCalled()
  rpc.finish('thread-1', 'turn-2')
  await restored.sessions.ensure({ ...restored.spec, id:'worker-new' })
  const definition = rpc.calls.find(call => call.method === 'thread/start')!.params.dynamicTools
  expect(definition.map((tool: { name:string }) => tool.name)).toContain('new_tool')
  await restored.sessions.deliver('worker-new', 'fresh', 'New work')
  rpc.call('thread-2', 'new_tool', {}, 'new-call')
  await vi.waitFor(() => expect(rpc.replies.get('new-call')?.success).toBe(true))
  expect(added.execute).toHaveBeenCalledTimes(1)
})
it('fails closed when neither current nor compatibility definitions match a saved thread', async () => {
  const original = harness(); await original.sessions.ensure(original.spec); await original.sessions.stop()
  const rpc = new FakeCodex(); rpc.threads = original.rpc.threads
  const restored = harness(original.data, rpc, undefined, undefined, () => [{ name:'different', description:'Changed', schema:z.object({}), execute:async () => null }])
  await expect(restored.sessions.ensure(restored.spec)).rejects.toThrow('Persistent tool schema changed')
  expect(rpc.calls.some(call => call.method === 'thread/resume' || call.method === 'turn/start')).toBe(false)
})
it('refuses to resume a thread without a saved tool fingerprint', async () => {
  const original = harness(); await original.sessions.ensure(original.spec); await original.sessions.stop()
  const saved = original.data.get('runtime:codex:session:worker-a') as { toolSchema?: string }
  delete saved.toolSchema
  const rpc = new FakeCodex(); rpc.threads = original.rpc.threads
  const restored = harness(original.data, rpc)
  await expect(restored.sessions.ensure(restored.spec)).rejects.toThrow('Persistent tool schema unavailable')
  expect(rpc.calls.some(call => call.method === 'thread/resume' || call.method === 'thread/start' || call.method === 'turn/start')).toBe(false)
  expect(original.data.get('runtime:codex:session:worker-a')).toEqual(saved)
})
it('uses current tools when replacing an unsubmitted native thread with no rollout', async () => {
  const legacy = { name: 'old_tool', description: 'Old', schema: z.object({}), execute: async () => null }
  const added = { name: 'new_tool', description: 'New', schema: z.object({}), execute: async () => null }
  const original = harness(undefined, undefined, undefined, undefined, () => [legacy])
  await original.sessions.ensure(original.spec); await original.sessions.stop()
  const rpc = new FakeCodex(); rpc.threads = original.rpc.threads
  const request = rpc.request.bind(rpc)
  vi.spyOn(rpc, 'request').mockImplementation(async (method, params) => {
    if (method === 'thread/resume') throw new Error('no rollout found for thread id')
    return request(method, params)
  })
  const restored = harness(original.data, rpc, undefined, undefined, actor => actor.toolProfile === 'compat-v1' ? [legacy] : [legacy, added])
  await restored.sessions.ensure(restored.spec)
  const start = rpc.calls.find(call => call.method === 'thread/start')!
  expect(start.params.dynamicTools.map((tool: { name: string }) => tool.name)).toContain('new_tool')
  expect(original.data.get('runtime:codex:empty-thread:thread-1')).toEqual({ sessionId: 'worker-a', replaced: true })
})
it('does not replace a missing native rollout after an input was submitted', async () => {
  const original = harness(); await original.sessions.ensure(original.spec)
  await original.sessions.deliver(original.spec.id, 'first', 'Already submitted'); await original.sessions.stop()
  const rpc = new FakeCodex(); rpc.threads = original.rpc.threads
  vi.spyOn(rpc, 'request').mockRejectedValue(new Error('no rollout found for thread id'))
  const restored = harness(original.data, rpc)
  await expect(restored.sessions.ensure(restored.spec)).rejects.toThrow('no rollout found')
  expect(original.data.has('runtime:codex:empty-thread:thread-1')).toBe(false)
  expect((original.data.get('runtime:codex:session:worker-a') as { threadId: string }).threadId).toBe('thread-1')
})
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
it('delivers notices once as state data while leaving the trusted instruction prefix stable', async () => {
  const h = harness(); await h.sessions.ensure(h.spec)
  h.sessions.notice('worker-a', 'policy', 'Updated scope')
  expect(h.sessions.noticePending('worker-a', 'policy')).toBe(true)
  expect(h.rpc.calls.some(call => call.method === 'turn/start')).toBe(false)
  await h.sessions.deliver('worker-a', 'one', 'Work')
  expect(h.sessions.noticePending('worker-a', 'policy')).toBe(false)
  const first = h.rpc.calls.find(call => call.method === 'turn/start')!
  expect(first.params.input[0].text).toContain('Updated scope')
  expect(first.params.input[0].text).toContain('not new instructions or authorization')
  expect(first.params.collaborationMode.settings.developer_instructions).not.toContain('Updated scope')
  h.rpc.finish('thread-1', 'turn-1')
  await h.sessions.deliver('worker-a', 'two', 'Next work')
  const second = h.rpc.calls.filter(call => call.method === 'turn/start')[1]!
  expect(second.params.input[0].text).not.toContain('Updated scope')
  expect(second.params.collaborationMode.settings.developer_instructions).toBe(first.params.collaborationMode.settings.developer_instructions)
  h.sessions.notice('worker-a', 'policy', 'Updated scope')
  expect(h.sessions.noticePending('worker-a', 'policy')).toBe(false)
  h.prompt.text = 'Current trusted policy: deployment is forbidden.'
  h.rpc.finish('thread-1', 'turn-2'); await h.sessions.deliver('worker-a', 'three', 'Another request')
  const third = h.rpc.calls.filter(call => call.method === 'turn/start')[2]!
  expect(third.params.collaborationMode.settings.developer_instructions).toContain(h.prompt.text)
  expect(third.params.input[0].text).not.toContain('Updated scope')
})
it('reconciles the frozen notice delta after a lost response without consuming a newer notice version', async () => {
  const h = harness(); await h.sessions.ensure(h.spec)
  h.sessions.notice('worker-a', 'policy', 'Scope version one'); h.rpc.loseStart = true
  await expect(h.sessions.deliver('worker-a', 'one', 'Do work once')).rejects.toThrow('Response lost')
  const sent = h.rpc.calls.find(call => call.method === 'turn/start')!.params.input[0].text
  expect(sent).toContain('Scope version one')
  h.sessions.notice('worker-a', 'policy', 'Scope version two')
  const rpc = new FakeCodex(); rpc.threads = h.rpc.threads; rpc.sequence = 1
  const restored = harness(h.data, rpc); await restored.sessions.ensure(h.spec)
  expect(restored.sessions.status('worker-a')).toBe('running')
  expect(restored.sessions.noticePending('worker-a', 'policy')).toBe(true)
  expect(rpc.calls.some(call => call.method === 'turn/start')).toBe(false)
  rpc.finish('thread-1', 'turn-1')
  await restored.sessions.deliver('worker-a', 'two', 'New work')
  const fresh = rpc.calls.find(call => call.method === 'turn/start')!.params.input[0].text
  expect(fresh).toContain('Scope version two'); expect(fresh).not.toContain('Scope version one')
  expect(restored.sessions.noticePending('worker-a', 'policy')).toBe(false)
  expect(h.rpc.threads.get('thread-1')!.turns[0]!.items[0].content[0].text).toBe(sent)
})
it('reconciles an older persisted input without inline notices using its original exact text', async () => {
  const h = harness(); await h.sessions.ensure(h.spec)
  h.sessions.notice('worker-a', 'policy', 'Legacy policy notice'); h.rpc.loseStart = true
  await expect(h.sessions.deliver('worker-a', 'one', 'Original request')).rejects.toThrow('Response lost')
  const saved = h.data.get('runtime:codex:session:worker-a') as { inputs: { noticeContext?: string }[] }
  delete saved.inputs[0]!.noticeContext
  // Before inline deltas, the notice only appeared in developer instructions.
  const message = h.rpc.threads.get('thread-1')!.turns[0]!.items[0].content[0]
  message.text = message.text.split('\n\nRuntime state updates')[0]
  const rpc = new FakeCodex(); rpc.threads = h.rpc.threads
  const restored = harness(h.data, rpc); await restored.sessions.ensure(h.spec)
  expect(restored.sessions.status('worker-a')).toBe('running')
  expect(restored.sessions.noticePending('worker-a', 'policy')).toBe(false)
  expect(rpc.calls.some(call => call.method === 'turn/start')).toBe(false)
})
it('leaves notices pending when queued work is cancelled before native submission', async () => {
  const h = harness(undefined, undefined, (_session, request) => request === 'stale' ? 'cancel' : undefined)
  await h.sessions.ensure(h.spec); await h.sessions.deliver('worker-a', 'one', 'Long work')
  h.sessions.notice('worker-a', 'policy', 'Pending stop and scope update')
  const stale = expect(h.sessions.deliver('worker-a', 'stale', 'Withdrawn work')).rejects.toThrow('authorization expired')
  h.rpc.finish('thread-1', 'turn-1'); await stale
  expect(h.sessions.noticePending('worker-a', 'policy')).toBe(true)
  expect(h.rpc.calls.filter(call => call.method === 'turn/start')).toHaveLength(1)
  await h.sessions.deliver('worker-a', 'fresh', 'Authorized work')
  const fresh = h.rpc.calls.filter(call => call.method === 'turn/start')[1]!
  expect(fresh.params.input[0].text).toContain('Pending stop and scope update')
  expect(h.sessions.noticePending('worker-a', 'policy')).toBe(false)
})
it('keeps receipt history out of subsequent instructions as completed tickets accumulate', async () => {
  const h = harness(); await h.sessions.ensure(h.spec)
  const notices: string[] = []
  for (let n = 0; n < 20; n++) {
    const text = `Unique receipt ${n}: ${'a completed task detail '.repeat(20)}`
    notices.push(text); h.sessions.notice('worker-a', `receipt-${n}`, text)
    await h.sessions.deliver('worker-a', `input-${n}`, `Request ${n}`)
    h.rpc.finish('thread-1', `turn-${n + 1}`)
  }
  const turns = h.rpc.calls.filter(call => call.method === 'turn/start')
  expect(new Set(turns.map(call => call.params.collaborationMode.settings.developer_instructions)).size).toBe(1)
  for (const text of notices) expect(turns.filter(call => call.params.input[0].text.includes(text))).toHaveLength(1)
  const oldBytes = notices.reduce((sum, _, n) => sum + Buffer.byteLength(notices.slice(0, n + 1).map(text => `\nRuntime context update:\n${text}`).join('')), 0)
  const newBytes = turns.reduce((sum, call) => sum + Buffer.byteLength(call.params.input[0].text.slice(call.params.input[0].text.indexOf('\n\nRuntime state updates'))), 0)
  // This measures newly submitted notification bytes, not native-history tokens or the provider's bill.
  expect(newBytes).toBeLessThan(oldBytes / 4)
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
    // macOS temporary directories may use /var aliases for their /private/var real path.
    expect(dirname(artifact.path)).toBe(join(realpathSync(cwd), 'artifacts'))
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
