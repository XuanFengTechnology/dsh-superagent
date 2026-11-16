import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { SourceHistoryReads } from '../src/app/source-history.ts'
import { Store } from '../src/app/store.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import type { ContextMessage, ContextPart } from '../src/sources/kind.ts'
import type { Commands } from '../src/infra/commands.ts'
import type { Trigger, Ticket } from '../src/core/index.ts'
import { SettingsSchema } from '../src/policy.ts'
import { deferred } from './fixtures/async.ts'

type Read = Parameters<SourceHistoryReads['read']>[0]
type Result = Awaited<ReturnType<SourceHistoryReads['read']>>
type Index = Extract<Result, { items: unknown }>
type Original = Extract<Result, { text: string }>
const cleanup: (() => void)[] = []
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose() })
const message = (id: string, text = 'Source text'): ContextMessage => ({ id, from: 'employee', at: '2026-01-01T00:00:00Z', text, bot: true, participant: 'agent' })
const page = (messages = [message('sent-message')], next?: string): ContextPart => ({ messages, body: {}, ...(next ? { next } : {}) })
function fixture(handler: (cursor: string | undefined, trigger: Trigger) => Promise<ContextPart> | ContextPart = () => page()) {
  const directory = mkdtempSync(join(tmpdir(), 'superagent-history-')), store = new Store(join(directory, 'store.sqlite'))
  cleanup.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  let settings = SettingsSchema.parse({ sources: { chat: { enabled: true, config: { allowed: true } } } })
  const sources = new SourceRegistry(() => settings)
  const sourceRead = vi.fn(async (_commands: Commands, trigger: Trigger, section: string, cursor: string | undefined, config: { allowed: boolean }) => {
    expect(section).toBe('thread')
    if (!config.allowed) throw new Error('CONVERSATION_UNAVAILABLE')
    return handler(cursor, trigger)
  })
  const unregister = sources.register({ kind: 'chat', title: { en: 'Chat', zh: '聊天' }, description: { en: 'Test', zh: '测试' },
    schema: z.object({ allowed: z.boolean().default(true) }), fields: [], health: [],
    threadContext: { messageId: trigger => trigger.id, read: sourceRead } })
  const factory = vi.spyOn(sources, 'threadContext')
  const trigger: Trigger = { id: 'chat:anchor/id', source: 'chat', threads: [{ source: 'chat', id: 'dm' }],
    actor: { source: 'chat', id: 'human' }, human: true, at: '2026-01-02T00:00:00Z', text: 'Check earlier discussion', meta: {} }
  const ticket: Ticket = { id: 'ticket', title: 'Work', decisionId: 'decision', origin: { triggerId: trigger.id, triggerIds: [trigger.id] },
    mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: trigger.actor, scope: '' },
    channels: [], assignments: [], inputs: [], undelivered: [], createdAt: '', updatedAt: '' }
  store.triggers.save(trigger); store.tickets.save(ticket)
  store.threads.save({ key: 'chat:dm', ref: trigger.threads[0]!, createdAt: '', subscriptions: [ticket.id], correlated: [], pending: [], meta: {} })
  const commands = { withSignal() { return commands } } as unknown as Commands
  const reads = new SourceHistoryReads({ store, sources, commands }), base = `source-thread/${encodeURIComponent(trigger.id)}`
  const read = (overrides: Partial<Read> = {}) => reads.read({ resource: base, sessionId: 'worker-ticket', ticketId: ticket.id, offset: 0, ...overrides })
  const index = async (overrides: Partial<Read> = {}) => await read(overrides) as Index
  const original = async (resource: string, overrides: Partial<Read> = {}) => await read({ resource, ...overrides }) as Original
  const revokeThread = () => store.threads.save({ ...store.threads.get('chat:dm')!, subscriptions: [] })
  return { store, trigger, ticket, reads, read, index, original, base, sourceRead, factory, unregister, revokeThread,
    revokeSource: () => { settings = SettingsSchema.parse({ ...settings, sources: { chat: { enabled: true, config: { allowed: false } } } }) },
    disableSource: () => { settings = SettingsSchema.parse({ ...settings, sources: { chat: { enabled: false, config: { allowed: true } } } }) } }
}

it('returns a short index and exact UTF-16 originals for unstored sent messages without loading older pages', async () => {
  const text = 'İ😀原文'.repeat(4000), messages = Array.from({ length: 30 }, (_, i) => message(`sent-${i}`, text))
  const f = fixture(() => ({ ...page(messages, 'older/30'), initialWindow: true, body: { messages, private_info: 'not for model', complete: false } }))
  const first = await f.index()
  expect(first).toMatchObject({ coverage: 'source_thread_history', pages_read: 1, source_initial_window: true,
    source_complete: false, refresh_resource: f.base, next_offset: 8, next_resource: null })
  expect(first.items).toHaveLength(8)
  expect(first.items.every(item => item.preview.length === 320 && item.chars === text.length && item.participant === 'agent')).toBe(true)
  expect(JSON.stringify(first).length).toBeLessThan(10000)
  expect(JSON.stringify(first)).not.toContain('not for model')
  expect(f.sourceRead.mock.calls.map(call => call[3])).toEqual([undefined])
  expect(f.store.triggers.get('sent-0')).toBeUndefined()
  let body = '', offset: number | null = 0
  while (offset !== null) {
    const chunk = await f.original(first.items[0]!.read, { offset, limit: 701 })
    expect(chunk.pages_read).toBe(1); body += chunk.text; offset = chunk.next_offset
  }
  expect(body).toBe(text)
  expect(f.factory).toHaveBeenCalledTimes(1)
  expect(f.sourceRead.mock.calls.every(call => call[3] === undefined)).toBe(true)
})

it('separates index offsets from Source cursors and exposes the next page only at the end', async () => {
  const f = fixture(cursor => cursor === undefined ? page(Array.from({ length: 25 }, (_, i) => message(String(i))), 'next/page') : page([message('old')]))
  const first = await f.index({ limit: 8000 })
  expect(first.items).toHaveLength(20); expect(first.next_offset).toBe(20); expect(first.next_resource).toBeNull()
  await expect(f.read({ offset: 20 })).rejects.toThrow('canonical')
  const rest = await f.index({ resource: first.resource, offset: first.next_offset! })
  expect(rest.items.map(item => item.id)).toEqual(['20', '21', '22', '23', '24'])
  expect(rest.next_offset).toBeNull(); expect(rest.next_resource).toMatch(/\/1$/)
  const older = await f.index({ resource: rest.next_resource! })
  expect(older.items[0]!.id).toBe('old'); expect(older.source_complete).toBe('unknown')
  expect(f.sourceRead.mock.calls.map(call => call[3])).toEqual([undefined, undefined, 'next/page'])
})

it('surfaces the latest correction from the end of an ascending Source page and maps its original exactly', async () => {
  const messages = Array.from({ length: 30 }, (_, i) => ({ ...message(`message-${i}`, `Long original ${i}. `.repeat(80)),
    at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() }))
  messages[29]!.text = 'Latest correction: stop the earlier plan.'
  messages[0]!.at = ''
  const f = fixture(() => page(messages)), first = await f.index()
  expect(first.order).toBe('source_page_time_desc')
  expect(first.items[0]).toMatchObject({ id: 'message-29', preview: messages[29]!.text })
  expect(first.items[0]!.read).toMatch(/\/0\/29$/)
  expect((await f.original(first.items[0]!.read)).text).toBe(messages[29]!.text)
  const tail = await f.index({ resource: first.resource, offset: 28 })
  expect(tail.items.map(item => item.id)).toEqual(['message-1', 'message-0'])
})

it('binds issued originals and page references to their snapshot, session, ticket and anchor', async () => {
  const f = fixture(() => page([message('one'), message('two')], 'older')), first = await f.index({ limit: 1 })
  const hidden = first.items[0]!.read.replace(/\/0$/, '/1')
  await expect(f.original(hidden)).rejects.toThrow('restart')
  await expect(f.index({ resource: first.resource.replace(/\/0$/, '/1') })).rejects.toThrow('restart')
  await expect(f.original(first.items[0]!.read, { sessionId: 'someone-else' })).rejects.toThrow('restart')
  await expect(f.original(first.items[0]!.read, { ticketId: undefined })).rejects.toThrow('restart')
  expect(f.sourceRead).toHaveBeenCalledTimes(1)
  const rest = await f.index({ resource: first.resource, offset: 1 })
  expect((await f.original(rest.items[0]!.read)).text).toBe('Source text')
})

it('keeps old and refreshed snapshots distinct instead of splicing a new original into an old offset', async () => {
  const captured = new WeakMap<Trigger, string>(); let latest = 'A'.repeat(9000)
  const f = fixture((_cursor, trigger) => { if (!captured.has(trigger)) captured.set(trigger, latest); return page([message('same-id', captured.get(trigger)!)]) })
  const first = await f.index(), head = await f.original(first.items[0]!.read)
  latest = 'B'.repeat(9000)
  const refreshed = await f.index()
  expect(refreshed.resource).not.toBe(first.resource)
  expect((await f.original(first.items[0]!.read, { offset: head.next_offset! })).text).toBe('A'.repeat(4000))
  expect((await f.original(refreshed.items[0]!.read)).text).toBe('B'.repeat(4000))
  expect(f.factory).toHaveBeenCalledTimes(2)
})

it.each(['revokeSource', 'disableSource', 'unregister', 'revokeThread'] as const)('rechecks %s before serving indexes or original continuations', async action => {
  const f = fixture(() => page([message('long', 'Text '.repeat(2000))])), index = await f.index()
  const first = await f.original(index.items[0]!.read)
  f[action]()
  await expect(f.original(index.items[0]!.read, { offset: first.next_offset! })).rejects.toThrow()
  await expect(f.index({ resource: index.resource })).rejects.toThrow()
})

it('requires a current conversation subscription or follow even though the anchor remains a readable ticket origin', async () => {
  const f = fixture(), first = await f.index(); f.revokeThread()
  await expect(f.original(first.items[0]!.read)).rejects.toThrow('inaccessible')
  f.store.tickets.save({ ...f.ticket, follows: [{ thread: 'chat:dm', own: false }] })
  expect((await f.original(first.items[0]!.read)).text).toBe('Source text')
  f.store.tickets.save(f.ticket)
  await expect(f.original(first.items[0]!.read)).rejects.toThrow('inaccessible')
})

it('rechecks scope after an awaited Source request and refuses changed anchor identity', async () => {
  const hold = deferred<ContextPart>(), f = fixture(() => hold.promise)
  const pending = f.index(), rejected = expect(pending).rejects.toThrow('inaccessible')
  await vi.waitFor(() => expect(f.sourceRead).toHaveBeenCalledTimes(1))
  f.revokeThread(); hold.resolve(page()); await rejected
  const g = fixture(), first = await g.index()
  g.store.triggers.save({ ...g.trigger, text: 'Changed trigger' })
  await expect(g.original(first.items[0]!.read)).rejects.toThrow('restart')
})

it('rejects changed Source text and cursors rather than mixing originals or silently changing navigation', async () => {
  let text = 'Old '.repeat(1500), next = 'older'
  const f = fixture(() => page([message('same', text)], next)), first = await f.index(), head = await f.original(first.items[0]!.read)
  text += 'edited'
  await expect(f.original(first.items[0]!.read, { offset: head.next_offset! })).rejects.toThrow('restart')
  const current = await f.index(); next = 'different'
  await expect(f.index({ resource: current.resource })).rejects.toThrow('restart')
})

it('bounds snapshots and page metadata, refusing evicted references', async () => {
  const f = fixture(cursor => page([message(cursor ?? 'first')], String(Number(cursor ?? '-1') + 1)))
  const first = await f.index()
  let current = first
  for (let i = 0; i < 32; i++) current = await f.index({ resource: current.next_resource! })
  await expect(f.original(first.items[0]!.read)).rejects.toThrow('restart')
  expect((await f.original(current.items[0]!.read)).text).toBe('Source text')
  for (let i = 0; i < 64; i++) await f.index()
  await expect(f.original(current.items[0]!.read)).rejects.toThrow('restart')
})

it('withholds deleted text and unknown fields and rejects oversized Source pages without dropping messages', async () => {
  const f = fixture(() => ({ messages: [{ ...message('deleted', 'hidden body'), deleted: true, private_extra: 'hidden extra' } as ContextMessage], body: { private_extra: 'hidden extra' } }))
  const first = await f.index(); expect(first.items[0]).toMatchObject({ deleted: true, preview: '', chars: 0 })
  expect(JSON.stringify(first)).not.toContain('hidden')
  expect(await f.original(first.items[0]!.read)).toMatchObject({ text: '', deleted: true })
  const many = fixture(() => page(Array.from({ length: 1001 }, (_, i) => message(String(i)))))
  await expect(many.index()).rejects.toThrow('1000-message limit')
  const huge = fixture(() => page([message('huge', 'x'.repeat(4_000_000))]))
  await expect(huge.index()).rejects.toThrow('4000000-character limit')
})

it('rejects cursor loops and malformed or cancelled reads', async () => {
  const f = fixture(cursor => page([], cursor === undefined ? 'older' : 'older')), first = await f.index()
  await expect(f.index({ resource: first.next_resource! })).rejects.toThrow('cursor loop')
  const g = fixture()
  for (const resource of ['source-thread/', 'source-thread/%XY', 'source-thread/%00', `${g.base}/a/1`, 'source-message/id']) {
    await expect(g.read({ resource })).rejects.toThrow('Invalid source history')
  }
  await expect(g.read({ offset: -1 })).rejects.toThrow('Invalid source history')
  await expect(g.read({ signal: AbortSignal.abort() })).rejects.toThrow()
  expect(g.sourceRead).not.toHaveBeenCalled()
})
