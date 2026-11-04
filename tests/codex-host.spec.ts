import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { CodexHost } from '../src/runtime/codex-host.ts'
import type { OutboundMessage, Trigger } from '../src/core/index.ts'
import { FakeCodex } from './fixtures/codex.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose() })
async function harness() {
  const directory = mkdtempSync(join(tmpdir(), 'superagent-codex-')), rpc = new FakeCodex(), sent: OutboundMessage[] = []
  const host = new CodexHost({ stateDir: join(directory, 'state'), workspace: join(directory, 'work'), model: 'test-model',
    process: { executable: process.execPath }, connection: rpc })
  cleanup.push(async () => { await host.stop(); rmSync(directory, { recursive: true, force: true }) })
  host.sources.register({ kind: 'chat', title: { en: 'Chat', zh: '聊天' }, description: { en: 'Test', zh: '测试' }, schema: z.object({}), fields: [], health: ['chat'],
    scope: () => ({ listened: true, observed: false, row: 'direct' }), channel: {
      send: async (_host, message) => { if (!sent.some(item => item.id === message.id)) sent.push(message); return 'sent' },
      link: () => ({ url: '', label: { en: 'chat', zh: '聊天' } }),
    } })
  const settings = host.store.settings()
  host.store.saveSettings({ ...settings, sources: { chat: { enabled: true, config: {} } },
    policy: { ...settings.policy, sources: { chat: { allowed: [], admission: { direct: { unlistedAddressed: 'explicit' } } } } } })
  await host.start()
  const message = (id: string): Trigger => ({ id, source: 'chat', threads: [{ source: 'chat', id: 'dm' }], actor: { source: 'chat', id: 'employee' },
    human: false, participant: 'agent', addressed: 'direct', at: new Date().toISOString(), text: `Please create the requested artifact (${id}).`,
    channel: { source: 'chat', thread: 'dm', address: { reply_to: id } }, meta: {} })
  const call = async (thread: string, tool: string, args: unknown) => {
    const id = rpc.call(thread, tool, args); await vi.waitFor(() => expect(rpc.replies.has(id)).toBe(true))
    const result = rpc.replies.get(id); expect(result.success, JSON.stringify(result)).toBe(true)
    return JSON.parse(result.contentItems[0].text)
  }
  return { host, rpc, sent, message, call }
}
it('uses the existing routing, report and reply tools for persistent main/worker sessions', async () => {
  const h = await harness(); expect(h.host.receive(h.message('original'))).toBe('stored')
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-1')!.turns.length).toBeGreaterThan(0))
  await h.call('thread-1', 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: 'original', title: 'Requested artifact',
    worktree_name: 'requested-artifact', acknowledgement: '已接单，正在制作。' }] })
  await vi.waitFor(() => expect(h.sent).toHaveLength(1))
  expect(h.sent[0]!.kind).toBe('acknowledgement')
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-2')?.turns.length).toBe(1))
  const ticket = h.host.store.tickets.open()[0]!
  expect(h.host.backend.status(`worker-${ticket.id}`)).toBe('running')
  expect(h.host.receive(h.message('original'))).toBe('duplicate')
  // Receipt stays available while the worker runs. Follow-up delivery waits on its original thread.
  expect(h.host.receive(h.message('followup'))).toBe('stored')
  expect(h.host.store.triggers.get('followup')).toBeDefined()
  const currentMain = h.rpc.threads.get('thread-1')!.turns.at(-1)!
  h.rpc.finish('thread-1', currentMain.id)
  await h.call('thread-2', 'orchestrator_report', { state: 'ready', summary: 'Verified artifact produced.' })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-1')!.turns.at(-1)!.status).toBe('inProgress'))
  // If the new follow-up lifted completion, it must be processed before a final result can be sent.
  const stored = h.host.store.tickets.get(ticket.id)!
  expect(stored.origin.triggerId).toBe('original')
  expect(h.rpc.calls.filter(call => call.method === 'thread/start')).toHaveLength(2)
})
it('delivers a verified result through the shared outbox and retains the original reply destination', async () => {
  const h = await harness(); h.host.receive(h.message('original'))
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-1')!.turns.length).toBe(1))
  await h.call('thread-1', 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: 'original', title: 'Artifact', worktree_name: 'artifact', acknowledgement: '已接收。' }] })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-2')?.turns.length).toBe(1))
  const ticket = h.host.store.tickets.open()[0]!
  h.rpc.finish('thread-1', h.rpc.threads.get('thread-1')!.turns.at(-1)!.id)
  await h.call('thread-2', 'orchestrator_report', { state: 'ready', summary: 'Artifact generated and verified.' })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-1')!.turns.at(-1)!.status).toBe('inProgress'))
  await h.call('thread-1', 'orchestrator_reply', { ticket_id: ticket.id, purpose: 'result', text: '成果已完成并验证。' })
  await vi.waitFor(() => expect(h.sent).toHaveLength(2))
  expect(h.sent.map(message => message.kind)).toEqual(['acknowledgement', 'reply'])
  expect(h.sent[1]!.channel.thread).toBe('dm')
  expect(h.host.store.tickets.get(ticket.id)!.ended).toBeTruthy()
})
it('marks a disconnected native process unhealthy and exposes failure to the enclosing supervisor', async () => {
  const h = await harness(); const failure = new Error('Transport lost')
  h.rpc.emit('disconnect', failure)
  expect(await h.host.failure).toBe(failure)
  expect(h.host.health.runtime?.state).toBe('error')
  expect(h.host.health.models?.state).toBe('error')
  expect(h.host.executor.list()).toEqual([{ kind: 'codex', available: false, configured: true }])
})
it('continues delivery of a native image without treating generation as task completion or regenerating it', async () => {
  const h = await harness(); h.host.receive(h.message('image-task'))
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-1')!.turns.length).toBe(1))
  await h.call('thread-1', 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: 'image-task', title: 'Image', worktree_name: 'image', acknowledgement: '已接收。' }] })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-2')?.turns.length).toBe(1))
  const first = h.rpc.threads.get('thread-2')!.turns[0]!
  h.rpc.emit('notification', { method: 'item/completed', params: { threadId: 'thread-2', turnId: first.id,
    item: { type: 'imageGeneration', id: 'image-1', status: 'completed', result: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL1sAAAAASUVORK5CYII=' } } })
  h.rpc.finish('thread-2', first.id)
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-2')!.turns.length).toBe(2))
  expect(h.rpc.threads.get('thread-2')!.turns[1]!.items[0].content[0].text).toContain('Do not regenerate')
  expect(h.host.store.tickets.open()[0]!.ended).toBeUndefined()
  expect(h.rpc.calls.filter(call => call.method === 'thread/start')).toHaveLength(2)
})
