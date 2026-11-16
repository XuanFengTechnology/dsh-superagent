import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { CodexHost } from '../src/runtime/codex-host.ts'
import type { OutboundMessage, Trigger } from '../src/core/index.ts'
import type { RuntimeActivity } from '../src/runtime/ports.ts'
import type { ContextPart } from '../src/sources/kind.ts'
import { FakeCodex } from './fixtures/codex.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose() })
async function harness(repliesTo?: (trigger: Trigger) => string | undefined, readParent?: (trigger: Trigger) => Promise<ContextPart>,
  readThread?: (trigger: Trigger, cursor?: string) => Promise<ContextPart>) {
  const directory = mkdtempSync(join(tmpdir(), 'superagent-codex-')), rpc = new FakeCodex(), sent: OutboundMessage[] = []
  const host = new CodexHost({ stateDir: join(directory, 'state'), workspace: join(directory, 'work'), model: 'test-model',
    process: { executable: process.execPath }, connection: rpc })
  cleanup.push(async () => { await host.stop(); rmSync(directory, { recursive: true, force: true }) })
  host.sources.register({ kind: 'chat', title: { en: 'Chat', zh: '聊天' }, description: { en: 'Test', zh: '测试' }, schema: z.object({}), fields: [], health: ['chat'],
    scope: () => ({ listened: true, observed: false, row: 'direct' }), ...repliesTo ? { repliesTo } : {},
    threadContext: readParent || readThread ? { messageId: trigger => trigger.id,
      read: async (_commands, trigger, part, cursor) => part === 'parent' && readParent ? readParent(trigger)
        : part === 'thread' && readThread ? readThread(trigger, cursor) : { messages: [], body: {} } } : undefined,
    channel: {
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
const replyParent = (trigger: Trigger) => typeof trigger.meta.reply_to === 'string' ? trigger.meta.reply_to : undefined
const turnInput = (rpc: FakeCodex, thread: string, turn = 0) => JSON.parse(rpc.threads.get(thread)!.turns[turn]!.items[0].content[0].text.split('\n')[1])

it('delivers a short stored reply parent and an original-read reference to a newly accepted private Codex worker', async () => {
  const h = await harness(replyParent), parent = { ...h.message('reply-parent'), text: 'Use the earlier design.\n'.repeat(500) }
  h.host.store.triggers.save(parent)
  h.host.receive({ ...h.message('reply-request'), text: 'Please implement this one.', meta: { reply_to: parent.id } })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-1')!.turns.length).toBe(1))
  await h.call('thread-1', 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: 'reply-request',
    title: 'Referenced design', worktree_name: 'referenced-design', acknowledgement: 'Checking the referenced design.' }] })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-2')?.turns.length).toBe(1))
  const input = turnInput(h.rpc, 'thread-2')
  expect(input.trigger.replies_to).toMatchObject({ trigger_id: parent.id, read: `trigger/${parent.id}`,
    preview: parent.text.replace(/\s+/g, ' ').slice(0, 160) })
  expect(input.trigger.replies_to.preview.length).toBe(160)
  expect(JSON.stringify(input).length).toBeLessThan(1200)
  expect(await h.call('thread-2', 'orchestrator_read', { resource: input.trigger.replies_to.read, limit: 500 }))
    .toMatchObject({ text: parent.text.slice(0, 500), total_chars: parent.text.length })
  expect(await h.call('thread-2', 'orchestrator_read', { resource: 'trigger/reply-request' }))
    .toMatchObject({ replied_to: { trigger_id: parent.id, read: `trigger/${parent.id}` } })
  expect(h.rpc.calls.filter(call => call.method === 'thread/start')).toHaveLength(2)
})

it('keeps reply references on follow-ups even when the parent is already part of the persistent Codex task', async () => {
  const h = await harness(replyParent)
  h.host.receive(h.message('original-reply'))
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-1')!.turns.length).toBe(1))
  await h.call('thread-1', 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: 'original-reply',
    title: 'Original request', worktree_name: 'original-request', acknowledgement: 'Received.' }] })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-2')?.turns.length).toBe(1))
  const catalog = JSON.stringify(h.rpc.calls.filter(call => call.method === 'thread/start')[1]!.params.dynamicTools)
  const original = h.message('original-reply')
  h.host.receive({ ...h.message('followup-reply'), text: 'Use this request, with the latest correction.', meta: { reply_to: original.id } })
  await vi.waitFor(() => expect(h.host.store.tickets.open()[0]!.undelivered.length).toBeGreaterThan(0))
  h.rpc.finish('thread-2', h.rpc.threads.get('thread-2')!.turns[0]!.id, 'completed', 'Waiting for the follow-up.')
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-2')?.turns.length).toBe(2))
  expect(turnInput(h.rpc, 'thread-2', 1)).toMatchObject({ trigger_id: 'followup-reply', text: 'Use this request, with the latest correction.',
    replies_to: { trigger_id: original.id, preview: original.text, read: `trigger/${original.id}` } })
  expect(h.rpc.calls.filter(call => call.method === 'thread/start')).toHaveLength(2)
  expect(JSON.stringify(h.rpc.calls.filter(call => call.method === 'thread/start')[1]!.params.dynamicTools)).toBe(catalog)
})

it('gives the Codex worker an on-demand parent read when an earlier employee reply is absent from received triggers', async () => {
  const earlier = { id: 'sent-reply', from: 'assistant', at: '2026-01-01T00:00:00.000Z', text: 'Previously suggested design with its exact dimensions.', bot: true as const }
  const readParent = vi.fn(async () => ({ messages: [earlier], body: { messages: [earlier] } }))
  const h = await harness(replyParent, readParent)
  h.host.receive({ ...h.message('reference-to-sent'), text: 'Continue with this option.', meta: { reply_to: earlier.id } })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-1')!.turns.length).toBe(1))
  await h.call('thread-1', 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: 'reference-to-sent',
    title: 'Referenced response', worktree_name: 'referenced-response', acknowledgement: 'Checking the original response.' }] })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-2')?.turns.length).toBe(1))
  const input = turnInput(h.rpc, 'thread-2')
  expect(input.trigger.replies_to).toMatchObject({ status: 'not_stored', read: 'source-parent/reference-to-sent' })
  expect(readParent).not.toHaveBeenCalled()
  expect(h.host.store.triggers.get(earlier.id)).toBeUndefined()
  const original = await h.call('thread-2', 'orchestrator_read', { resource: input.trigger.replies_to.read })
  expect(JSON.stringify(original)).toContain(earlier.text)
  expect(readParent).toHaveBeenCalledTimes(1)
  expect(h.host.store.triggers.get(earlier.id)).toBeUndefined()
})

it('lets a private Codex worker browse unstored conversation history and read one sent reply only on demand', async () => {
  const original = 'İ😀 exact dimensions=21×34; '.repeat(450)
  const earlier = { id: 'sent-history-reply', from: 'assistant', at: '2026-01-01T00:00:00.000Z', text: original,
    bot: true as const, participant: 'agent' as const }
  const recent = Array.from({ length: 9 }, (_, i) => ({ id: `remote-${i}`, from: 'person',
    at: new Date(Date.UTC(2026, 0, 2, 0, i)).toISOString(),
    text: `${i === 8 ? 'Latest correction: review the new dimensions first.' : `Recent discussion ${i}.`} ${'Background '.repeat(150)}UNRELATED_FULL_BODY_${i}` }))
  const readThread = vi.fn(async (_trigger: Trigger, cursor?: string): Promise<ContextPart> => cursor === undefined
    ? { messages: recent, next: 'older/1', initialWindow: true, body: { complete: false, private_extra: 'SOURCE_BODY_SENTINEL' } }
    : { messages: [earlier], body: { complete: true, private_extra: 'SOURCE_BODY_SENTINEL' } })
  const h = await harness(undefined, undefined, readThread)
  const request = { ...h.message('history-request'), text: 'Check the earlier dimensions before preparing the updated draft.' }
  h.host.receive(request)
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-1')!.turns.length).toBe(1))
  await h.call('thread-1', 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: request.id,
    title: 'Check earlier dimensions', worktree_name: 'earlier-dimensions', acknowledgement: 'Checking the earlier discussion.' }] })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-2')?.turns.length).toBe(1))
  const catalog = JSON.stringify(h.rpc.calls.filter(call => call.method === 'thread/start')[1]!.params.dynamicTools)
  expect(turnInput(h.rpc, 'thread-2').trigger).not.toHaveProperty('replies_to')
  const anchor = await h.call('thread-2', 'orchestrator_read', { resource: `trigger/${request.id}` })
  expect(anchor).toMatchObject({ history: { read: `source-thread/${request.id}`, coverage: 'source_thread_history' } })
  const thread = await h.call('thread-2', 'orchestrator_read', { resource: 'thread/chat:dm' })
  expect(thread.history).toEqual(anchor.history)
  expect(readThread).not.toHaveBeenCalled()
  let index = await h.call('thread-2', 'orchestrator_read', { resource: anchor.history.read, limit: 2 })
  expect(index).toMatchObject({ coverage: 'source_thread_history', pages_read: 1, source_complete: false,
    refresh_resource: anchor.history.read, order: 'source_page_time_desc', next_offset: 2, next_resource: null })
  expect(index.items[0]).toMatchObject({ id: 'remote-8', preview: expect.stringContaining('Latest correction:') })
  expect(index.resource).not.toBe(anchor.history.read)
  const indexed: string[] = []
  for (;;) {
    expect(index.items.length).toBeLessThanOrEqual(2)
    for (const item of index.items) { expect(item.preview.length).toBeLessThanOrEqual(320); indexed.push(item.id) }
    expect(JSON.stringify(index)).not.toContain('UNRELATED_FULL_BODY_')
    expect(JSON.stringify(index)).not.toContain('SOURCE_BODY_SENTINEL')
    if (index.next_offset === null) break
    index = await h.call('thread-2', 'orchestrator_read', { resource: index.resource, offset: index.next_offset, limit: 2 })
  }
  expect(indexed.slice().sort()).toEqual(recent.map(item => item.id).sort())
  expect(index.next_resource).toEqual(expect.any(String))
  const older = await h.call('thread-2', 'orchestrator_read', { resource: index.next_resource })
  expect(older).toMatchObject({ source_complete: true, next_offset: null, next_resource: null,
    items: [{ id: earlier.id, participant: 'agent', chars: original.length }] })
  expect(older.items[0].preview.length).toBe(320)
  let page = await h.call('thread-2', 'orchestrator_read', { resource: older.items[0].read, limit: 701 })
  let full = page.text
  while (page.next_offset !== null) {
    page = await h.call('thread-2', 'orchestrator_read', { resource: page.resource, offset: page.next_offset, limit: 701 })
    full += page.text
  }
  expect(full).toBe(original)
  expect(h.host.store.triggers.get(earlier.id)).toBeUndefined()
  expect(h.host.store.read.recentTriggers(0, 50).map(item => item.id)).toEqual([request.id])
  expect(h.rpc.calls.filter(call => call.method === 'thread/start')).toHaveLength(2)
  expect(h.host.store.tickets.open()).toHaveLength(1)
  expect(JSON.stringify(h.rpc.calls.filter(call => call.method === 'thread/start')[1]!.params.dynamicTools)).toBe(catalog)
  expect(catalog).not.toMatch(/source-(?:thread|message)\//)
  // Retaining one delivered origin message does not grant continued access to its whole conversation.
  h.host.store.threads.save({ ...h.host.store.threads.get('chat:dm')!, subscriptions: [] })
  expect(await h.call('thread-2', 'orchestrator_read', { resource: `trigger/${request.id}` })).toMatchObject({ text: request.text })
  const beforeDenied = readThread.mock.calls.length
  for (const resource of [anchor.history.read, older.items[0].read]) {
    const denied = h.rpc.call('thread-2', 'orchestrator_read', { resource })
    await vi.waitFor(() => expect(h.rpc.replies.has(denied)).toBe(true))
    expect(h.rpc.replies.get(denied).success).toBe(false)
  }
  expect(readThread).toHaveBeenCalledTimes(beforeDenied)
})

it.each(['outside-ticket', 'no-source-mapping'] as const)('does not inject reply-parent text for %s', async reason => {
  const h = await harness(reason === 'no-source-mapping' ? undefined : replyParent)
  const parent = { ...h.message('private-parent'), text: 'PRIVATE_PARENT_SENTINEL',
    ...(reason === 'outside-ticket' ? { threads: [{ source: 'chat', id: 'other-private-chat' }] } : {}) }
  h.host.store.triggers.save(parent)
  h.host.receive({ ...h.message('scoped-reply'), meta: { reply_to: parent.id } })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-1')!.turns.length).toBe(1))
  await h.call('thread-1', 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: 'scoped-reply',
    title: 'Scoped request', worktree_name: 'scoped-request', acknowledgement: 'Received.' }] })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-2')?.turns.length).toBe(1))
  const input = turnInput(h.rpc, 'thread-2')
  expect(input.trigger).not.toHaveProperty('replies_to')
  expect(JSON.stringify(input)).not.toContain(parent.text)
  expect(await h.call('thread-2', 'orchestrator_read', { resource: 'trigger/scoped-reply' })).not.toHaveProperty('replied_to')
})

it('exposes ephemeral Codex worker activity to registered Sources and supports unsubscribe', async () => {
  const h = await harness(), activity: RuntimeActivity[] = []
  const dispose = h.host.registerRuntimeActivity('chat', value => { activity.push(value) })
  const other: RuntimeActivity[] = []
  const disposeOther = h.host.registerRuntimeActivity('another-source', value => { other.push(value) })
  h.host.receive(h.message('activity-input'))
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-1')!.turns.length).toBe(1))
  await h.call('thread-1', 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: 'activity-input', title: 'Work', worktree_name: 'work', acknowledgement: '收到。' }] })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-2')?.turns.length).toBe(1))
  const ticket = h.host.store.tickets.open()[0]!, turnId = h.rpc.threads.get('thread-2')!.turns[0]!.id
  const event = { method: 'item/started', params: { threadId: 'thread-2', turnId, item: { type: 'commandExecution', command: 'PRIVATE_SENTINEL' } } }
  h.rpc.emit('notification', event)
  expect(activity.some(value => value.sessionId === `worker-${ticket.id}` && value.phase === 'running')).toBe(true)
  expect(other).toEqual([])
  expect(JSON.stringify(activity)).not.toContain('PRIVATE_SENTINEL')
  const count = activity.length; dispose(); disposeOther(); h.rpc.emit('notification', event)
  expect(activity).toHaveLength(count)
})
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
it('lets a private Codex worker discover scoped history search and read the original without changing its tools', async () => {
  const h = await harness(), oldText = `${'Earlier discussion. '.repeat(350)}Use blueprint A/17 for the fixture. ${'Supporting detail. '.repeat(120)}`
  h.host.store.triggers.save({ ...h.message('old-detail'), at: '2026-01-01T00:00:00.000Z', text: oldText })
  for (let i = 0; i < 45; i++) h.host.store.triggers.save({ ...h.message(`history-${i}`),
    at: new Date(Date.UTC(2026, 0, 2, 0, i)).toISOString(), text: `Unrelated discussion ${i}. ${'Background text. '.repeat(50)}` })
  h.host.receive({ ...h.message('private-recall'), text: 'Please check the earlier blueprint detail before proceeding.' })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-1')!.turns.length).toBe(1))
  await h.call('thread-1', 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: 'private-recall',
    title: 'Check the blueprint', worktree_name: 'blueprint', acknowledgement: 'Checking the original detail.' }] })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-2')?.turns.length).toBe(1))
  const workerStart = h.rpc.calls.filter(call => call.method === 'thread/start')[1]!
  const toolsBefore = JSON.stringify(workerStart.params.dynamicTools)
  const recent = await h.call('thread-2', 'orchestrator_read', { resource: 'thread/chat:dm' })
  expect(recent.items.map((item: { trigger_id: string }) => item.trigger_id)).not.toContain('old-detail')
  expect(recent.search).toMatchObject({ query_encoding: 'encodeURIComponent', coverage: 'stored_received_messages' })
  const resource = recent.search.resource_template.replace('{query}', encodeURIComponent('blueprint A/17'))
  const result = await h.call('thread-2', 'orchestrator_read', { resource })
  expect(result).toMatchObject({ coverage: 'stored_received_messages', recent_thread: 'thread/chat:dm',
    items: [expect.objectContaining({ trigger_id: 'old-detail', read: 'trigger/old-detail' })] })
  expect(result.items[0].text).toContain('blueprint A/17')
  expect(result.items[0].text.length).toBeLessThanOrEqual(320)
  const original = await h.call('thread-2', 'orchestrator_read', { resource: result.items[0].read, offset: result.items[0].offset })
  expect(original.text).toBe(oldText.slice(result.items[0].offset, result.items[0].offset + 4000))
  expect(original.text).toContain('blueprint A/17')
  // A discoverable resource changes neither the persistent native thread nor its catalog.
  expect(h.rpc.calls.filter(call => call.method === 'thread/start')).toHaveLength(2)
  expect(JSON.stringify(workerStart.params.dynamicTools)).toBe(toolsBefore)
  expect(toolsBefore).not.toContain('thread-search/')
  const thread = h.host.store.threads.get('chat:dm')!
  h.host.store.threads.save({ ...thread, subscriptions: [] })
  const denied = h.rpc.call('thread-2', 'orchestrator_read', { resource })
  await vi.waitFor(() => expect(h.rpc.replies.has(denied)).toBe(true))
  expect(h.rpc.replies.get(denied).success).toBe(false)
  expect(h.rpc.replies.get(denied).contentItems[0].text).toContain('Unknown or inaccessible thread')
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
it('queues a complete worker result without waking main, preserves internal evidence and prevents a late retry', async () => {
  const h = await harness(); h.host.receive(h.message('direct'))
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-1')!.turns.length).toBe(1))
  await h.call('thread-1', 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: 'direct', title: 'Artifact', worktree_name: 'artifact', acknowledgement: '已接收。' }] })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-2')?.turns.length).toBe(1))
  const ticket = h.host.store.tickets.open()[0]!, text = '完整结果。'.repeat(500)
  h.rpc.finish('thread-1', h.rpc.threads.get('thread-1')!.turns[0]!.id)
  const args = { state: 'ready', summary: 'Internal verification evidence.', delivery_text: text }
  const id = h.rpc.call('thread-2', 'orchestrator_report', args)
  await vi.waitFor(() => expect(h.rpc.replies.has(id)).toBe(true))
  expect(h.rpc.replies.get(id).success).toBe(true)
  expect(JSON.parse(h.rpc.replies.get(id).contentItems[0].text)).toMatchObject({ notification: 'outbox', reply: { status: 'pending' } })
  await vi.waitFor(() => expect(h.sent).toHaveLength(2))
  expect(h.sent[1]).toMatchObject({ text, ticketId: ticket.id, channel: { thread: 'dm', address: { reply_to: 'direct' } } })
  expect(h.sent[1]!.text).not.toContain('Internal verification')
  // Completion closes the worker; a late native retry cannot repeat the send.
  h.rpc.replies.delete(id)
  h.rpc.call('thread-2', 'orchestrator_report', args, id)
  await vi.waitFor(() => expect(h.rpc.replies.has(id)).toBe(true))
  expect(h.rpc.replies.get(id).success).toBe(false)
  expect(h.rpc.replies.get(id).contentItems[0].text).toContain('outside the active turn')
  await h.host.idle()
  expect(h.sent).toHaveLength(2)
  expect(h.rpc.threads.get('thread-1')!.turns).toHaveLength(1)
  expect(h.host.store.tickets.get(ticket.id)!.ended).toBeTruthy()
  // Inspect delivery only on demand, without repeating the report text in runtime notices.
  h.host.receive({ ...h.message('status'), threads: [{ source: 'chat', id: 'status' }] })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-1')!.turns).toHaveLength(2))
  expect(await h.call('thread-1', 'orchestrator_read', { resource: `ticket/${ticket.id}` })).toMatchObject({ result_delivery: { status: 'sent' } })
})

it.each([
  { state: 'progress' }, { state: 'blocked', human_action: 'Approve?' },
  { state: 'ready', reply_to_trigger_id: 'guarded' }, { state: 'ready', pr_number: 1 },
])('refuses direct delivery requiring main-session review: %j', async extra => {
  const h = await harness(); h.host.receive(h.message('guarded'))
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-1')!.turns.length).toBe(1))
  await h.call('thread-1', 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: 'guarded', title: 'Artifact', worktree_name: 'artifact', acknowledgement: '已接收。' }] })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-2')?.turns.length).toBe(1))
  const ticket = h.host.store.tickets.open()[0]!
  const id = h.rpc.call('thread-2', 'orchestrator_report', { summary: 'Evidence', delivery_text: 'Complete', ...extra })
  await vi.waitFor(() => expect(h.rpc.replies.has(id)).toBe(true))
  expect(h.rpc.replies.get(id).success).toBe(false)
  expect(h.host.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  expect(h.sent.every(message => message.kind === 'acknowledgement')).toBe(true)
})

it('rechecks current channel permission when delivering a direct result', async () => {
  const h = await harness(); h.host.receive(h.message('permission'))
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-1')!.turns.length).toBe(1))
  await h.call('thread-1', 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: 'permission', title: 'Artifact', worktree_name: 'artifact', acknowledgement: '已接收。' }] })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-2')?.turns.length).toBe(1))
  await vi.waitFor(() => expect(h.sent).toHaveLength(1))
  const permission = vi.spyOn(h.host.sources, 'channelAllowed').mockReturnValue(false)
  try {
    const result = await h.call('thread-2', 'orchestrator_report', { state: 'ready', summary: 'Verified', delivery_text: 'Complete' })
    await vi.waitFor(() => expect(h.host.store.replyStatus(result.reply.id)).toBe('dropped'))
    expect(h.sent).toHaveLength(1)
  } finally { permission.mockRestore() }
})

it.each(['pending-input', 'followed-thread'])('keeps %s work open instead of delivering a premature result', async kind => {
  const h = await harness(); h.host.receive(h.message('unfinished'))
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-1')!.turns.length).toBe(1))
  await h.call('thread-1', 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: 'unfinished', title: 'Artifact', worktree_name: 'artifact', acknowledgement: '已接收。' }] })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-2')?.turns.length).toBe(1))
  const ticket = h.host.store.tickets.open()[0]!
  if (kind === 'pending-input') {
    h.host.receive(h.message('new-input'))
    await vi.waitFor(() => expect(h.host.store.tickets.get(ticket.id)!.undelivered.length).toBeGreaterThan(0))
  } else h.host.engine.bindThread(ticket.id, { source: 'chat', id: 'related' }, false)
  const id = h.rpc.call('thread-2', 'orchestrator_report', { state: 'ready', summary: 'Evidence', delivery_text: 'Complete' })
  await vi.waitFor(() => expect(h.rpc.replies.has(id)).toBe(true))
  expect(h.rpc.replies.get(id).success).toBe(false)
  expect(h.host.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  expect(h.sent.every(message => message.kind === 'acknowledgement')).toBe(true)
})

it('rolls back direct completion if the existing reply gate refuses a destination', async () => {
  const h = await harness(), message = h.message('no-channel'); delete message.channel
  h.host.receive(message)
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-1')!.turns.length).toBe(1))
  await h.call('thread-1', 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: message.id, title: 'Artifact', worktree_name: 'artifact', acknowledgement: '已接收。' }] })
  await vi.waitFor(() => expect(h.rpc.threads.get('thread-2')?.turns.length).toBe(1))
  const ticket = h.host.store.tickets.open()[0]!
  const id = h.rpc.call('thread-2', 'orchestrator_report', { state: 'ready', summary: 'Verified', delivery_text: 'Complete' })
  await vi.waitFor(() => expect(h.rpc.replies.has(id)).toBe(true))
  expect(h.rpc.replies.get(id).success).toBe(false)
  expect(h.host.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  expect(h.sent).toHaveLength(0)
  // Omitting delivery_text still uses the original supervisor workflow.
  await h.call('thread-2', 'orchestrator_report', { state: 'ready', summary: 'Verified; destination needs review.' })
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
