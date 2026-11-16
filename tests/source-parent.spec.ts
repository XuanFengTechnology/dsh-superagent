import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { SourceParentReads } from '../src/app/source-parent.ts'
import { Store } from '../src/app/store.ts'
import { TextCache } from '../src/app/cache.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import type { ContextPart, ContextMessage } from '../src/sources/kind.ts'
import type { Commands } from '../src/infra/commands.ts'
import type { Trigger, Ticket } from '../src/core/index.ts'
import { SettingsSchema } from '../src/policy.ts'
import { deferred } from './fixtures/async.ts'

const cleanup: (() => void)[] = []
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose() })
const parent = (text = 'The earlier answer'): ContextMessage => ({ id: 'm-parent', from: 'employee', at: '2026-01-01T00:00:00Z', text, bot: true, participant: 'agent' })
const part = (text = 'The earlier answer'): ContextPart => ({ messages: [parent(text)], status: 'parent_found', body: { complete: true } })
const empty = (next?: string): ContextPart => ({ messages: [], ...(next ? { next } : {}), status: 'parent_not_in_window', body: { complete: !next } })
const resource = (id: string) => `source-parent/${encodeURIComponent(id)}`
function fixture(handler: (cursor: string | undefined) => Promise<ContextPart> | ContextPart = () => part(), cacheChars = 4_000_000) {
  const directory = mkdtempSync(join(tmpdir(), 'superagent-parent-')), store = new Store(join(directory, 'store.sqlite'))
  cleanup.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  let settings = SettingsSchema.parse({ sources: { chat: { enabled: true, config: { allowed: true } } } })
  const sources = new SourceRegistry(() => settings)
  const sourceRead = vi.fn(async (_commands: Commands, _trigger: Trigger, section: string, cursor: string | undefined, config: { allowed: boolean }) => {
    expect(section).toBe('parent')
    if (!config.allowed) throw new Error('CONVERSATION_UNAVAILABLE')
    return handler(cursor)
  })
  const unregister = sources.register({ kind: 'chat', title: { en: 'Chat', zh: '聊天' }, description: { en: 'Test', zh: '测试' },
    schema: z.object({ allowed: z.boolean().default(true) }), fields: [], health: [],
    repliesTo: trigger => typeof trigger.meta.parent === 'string' ? trigger.meta.parent : undefined,
    threadContext: { messageId: trigger => trigger.id, read: sourceRead } })
  const factory = vi.spyOn(sources, 'threadContext')
  const trigger: Trigger = { id: 'chat:child/quoted', source: 'chat', threads: [{ source: 'chat', id: 'dm' }],
    actor: { source: 'chat', id: 'human' }, human: true, at: '2026-01-02T00:00:00Z', text: 'Do that quoted thing', meta: { parent: 'chat:parent' } }
  const ticket: Ticket = { id: 'ticket', title: 'Work', decisionId: 'decision', origin: { triggerId: trigger.id, triggerIds: [trigger.id] },
    mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: trigger.actor, scope: '' },
    channels: [], assignments: [], inputs: [], undelivered: [], createdAt: '', updatedAt: '' }
  store.triggers.save(trigger); store.tickets.save(ticket)
  store.threads.save({ key: 'chat:dm', ref: trigger.threads[0]!, createdAt: '', subscriptions: [ticket.id], correlated: [], pending: [], meta: {} })
  const commands = { withSignal() { return commands } } as unknown as Commands
  const pages = new TextCache(cacheChars), reads = new SourceParentReads({ store, sources, commands, pages })
  const read = (overrides: Partial<Parameters<SourceParentReads['read']>[0]> = {}) => reads.read({
    resource: resource(trigger.id), sessionId: 'worker-ticket', ticketId: ticket.id, offset: 0, ...overrides })
  return { store, trigger, ticket, reads, read, sourceRead, factory, pages, unregister,
    revokeSource: () => { settings = SettingsSchema.parse({ ...settings, sources: { chat: { enabled: true, config: { allowed: false } } } }) },
    disableSource: () => { settings = SettingsSchema.parse({ ...settings, sources: { chat: { enabled: false, config: { allowed: true } } } }) },
    revokeTicket: () => {
      store.tickets.save({ ...ticket, origin: { triggerId: 'different', triggerIds: ['different'] } })
      store.threads.save({ ...store.threads.get('chat:dm')!, subscriptions: [] })
    } }
}

it('finds an unstored own reply in three local pages and returns only its original with exact UTF-16 pagination', async () => {
  const original = 'İ😀'.repeat(2000)
  const f = fixture(cursor => cursor === undefined ? { ...empty('older/1'), body: { messages: ['Unrelated private history'], complete: false } }
    : cursor === 'older/1' ? empty('older/2') : part(original))
  expect(f.store.triggers.get('chat:parent')).toBeUndefined()
  const first = await f.read({ limit: 701 })
  expect(first).toMatchObject({ coverage: 'source_reply_parent', pages_read: 3, next_resource: null, offset: 0 })
  expect(f.sourceRead.mock.calls.map(call => call[3])).toEqual([undefined, 'older/1', 'older/2'])
  let body = first.text, offset = first.next_offset
  while (offset !== null) {
    const page = await f.read({ resource: first.resource, offset, limit: 701 }); body += page.text; offset = page.next_offset
    expect(page.pages_read).toBe(1)
  }
  expect(JSON.parse(body)).toMatchObject({ status: 'found', messages: [{ text: original, participant: 'agent', from: 'employee' }] })
  expect(body).not.toContain('Unrelated private history')
  expect(f.factory).toHaveBeenCalledTimes(1)
  expect(f.sourceRead.mock.calls.slice(3).every(call => call[3] === 'older/2')).toBe(true)
})

it('caps each tool read at four Source pages and continues only an issued cursor on its original session', async () => {
  const f = fixture(cursor => cursor === 'p/5' ? part() : empty(`p/${cursor === undefined ? 1 : Number(cursor.slice(2)) + 1}`))
  const first = await f.read()
  expect(first).toMatchObject({ pages_read: 4, next_resource: `${first.resource}/${encodeURIComponent('p/4')}` })
  expect(JSON.parse(first.text)).toMatchObject({ status: 'partial', messages: [] })
  await expect(f.read({ resource: `${first.resource}/${encodeURIComponent('p/3')}` })).rejects.toThrow('restart')
  await expect(f.read({ resource: first.next_resource!, sessionId: 'other-session' })).rejects.toThrow('restart')
  expect(f.sourceRead).toHaveBeenCalledTimes(4)
  const second = await f.read({ resource: first.next_resource! })
  expect(second).toMatchObject({ pages_read: 2, next_resource: null })
  expect(JSON.parse(second.text).status).toBe('found')
  expect(f.factory).toHaveBeenCalledTimes(1)
  // Retrying a completed continuation validates its final Source page instead of scanning it all again.
  expect(await f.read({ resource: first.next_resource! })).toEqual({ ...second, pages_read: 1 })
  expect(f.sourceRead).toHaveBeenCalledTimes(7)
})

it('distinguishes unavailable references and history from a searched-but-missing parent', async () => {
  const f = fixture(() => empty())
  expect(JSON.parse((await f.read()).text)).toMatchObject({ status: 'not_found', messages: [], gap: expect.stringContaining('does not prove') })
  f.store.triggers.save({ ...f.trigger, meta: {} })
  await expect(f.read()).rejects.toThrow('no usable reply-parent reference')
  f.store.triggers.save(f.trigger)
  f.factory.mockReturnValueOnce(undefined)
  await expect(f.read()).rejects.toThrow('history is unavailable')
})

it('refuses a stored parent outside ticket scope without falling back to Source history', async () => {
  const f = fixture()
  f.store.triggers.save({ ...f.trigger, id: 'chat:parent', threads: [{ source: 'chat', id: 'private' }], text: 'Private parent' })
  await expect(f.read()).rejects.toThrow('outside this ticket')
  expect(f.sourceRead).not.toHaveBeenCalled()
})

it.each(['revokeSource', 'disableSource', 'revokeTicket', 'unregister'] as const)('rechecks %s before returning cached text', async action => {
  const f = fixture(() => part('Original text '.repeat(700)))
  const first = await f.read(); expect(first.next_offset).not.toBeNull()
  f[action]()
  await expect(f.read({ resource: first.resource, offset: first.next_offset! })).rejects.toThrow()
})

it('rechecks the ticket and stored parent after an awaited Source read', async () => {
  for (const revoke of ['trigger', 'parent'] as const) {
    const hold = deferred<ContextPart>(), f = fixture(() => hold.promise)
    const pending = f.read(), rejected = expect(pending).rejects.toThrow(revoke === 'trigger' ? 'inaccessible' : 'outside this ticket')
    await vi.waitFor(() => expect(f.sourceRead).toHaveBeenCalledTimes(1))
    if (revoke === 'trigger') f.revokeTicket()
    else f.store.triggers.save({ ...f.trigger, id: 'chat:parent', threads: [{ source: 'chat', id: 'private' }], text: 'Private' })
    hold.resolve(part()); await rejected
  }
})

it('requires a restart if the parent content or next cursor changed during text pagination', async () => {
  let text = 'Original '.repeat(700)
  const f = fixture(() => part(text)), first = await f.read()
  text += 'changed'
  await expect(f.read({ resource: first.resource, offset: first.next_offset! })).rejects.toThrow('restart')
  expect(JSON.parse((await f.read({ limit: 8000 })).text).messages[0].text).toBe(text)
  let tail = 'p4'
  const g = fixture(cursor => cursor === undefined ? empty('p1') : cursor === 'p1' ? empty('p2') : cursor === 'p2' ? empty('p3') : empty(tail))
  const partial = await g.read({ limit: 5 }); tail = 'changed-cursor'
  await expect(g.read({ resource: partial.resource, offset: partial.next_offset! })).rejects.toThrow('restart')
})

it('rejects changed trigger identity, aborted reads and a superseded in-flight reader', async () => {
  const f = fixture(() => part('Long '.repeat(1000))), first = await f.read()
  f.store.triggers.save({ ...f.trigger, meta: { parent: 'another-parent' } })
  await expect(f.read({ resource: first.resource, offset: first.next_offset! })).rejects.toThrow('restart')
  const signal = AbortSignal.abort(); await expect(f.read({ signal })).rejects.toThrow()
  const hold = deferred<ContextPart>(), g = fixture(() => hold.promise)
  const pending = g.read(), rejected = expect(pending).rejects.toThrow('restart')
  await vi.waitFor(() => expect(g.sourceRead).toHaveBeenCalledTimes(1))
  g.sourceRead.mockResolvedValueOnce(part())
  expect(JSON.parse((await g.read()).text).status).toBe('found')
  hold.resolve(part()); await rejected
})

it('bounds readers globally to 64 entries and fails closed when a page snapshot was evicted', async () => {
  const f = fixture(() => part('Long '.repeat(1000)))
  const first = await f.read({ sessionId: 'session-0' })
  let last = first
  for (let i = 1; i <= 64; i++) last = await f.read({ sessionId: `session-${i}` })
  await expect(f.read({ resource: first.resource, sessionId: 'session-0', offset: first.next_offset! })).rejects.toThrow('restart')
  expect((await f.read({ resource: last.resource, sessionId: 'session-64', offset: last.next_offset! })).text).toBeTruthy()
  const g = fixture(() => part('Long '.repeat(1000)), 20), page = await g.read()
  g.pages.set('other-resource', 'new resource')
  await expect(g.read({ resource: page.resource, offset: page.next_offset! })).rejects.toThrow('restart')
})

it('rejects cursor cycles within and across bounded tool reads', async () => {
  const short = fixture(cursor => empty(cursor === undefined ? 'p1' : 'p1'))
  await expect(short.read()).rejects.toThrow('cursor loop')
  const long = fixture(cursor => empty(cursor === 'p5' ? 'p1' : `p${cursor === undefined ? 1 : Number(cursor.slice(1)) + 1}`))
  const first = await long.read()
  await expect(long.read({ resource: first.next_resource! })).rejects.toThrow('cursor loop')
})

it('whitelists parent fields, withholds deleted text, and refuses accidental thread or oversized bodies', async () => {
  const f = fixture(() => ({ ...part(), messages: [{ ...parent(), private_extra: 'must not leak' } as ContextMessage], body: { other_messages: 'must not leak' } }))
  expect((await f.read()).text).not.toContain('must not leak')
  const deleted = fixture(() => ({ ...part(), messages: [{ ...parent('deleted secret'), deleted: true }] }))
  const missing = await deleted.read(); expect(missing.text).not.toContain('deleted secret'); expect(JSON.parse(missing.text).status).toBe('not_found')
  const many = fixture(() => ({ ...part(), messages: [parent(), parent('another message')] }))
  await expect(many.read()).rejects.toThrow('multiple messages')
  const large = fixture(() => part('x'.repeat(4_000_000)))
  await expect(large.read()).rejects.toThrow('cache limit')
})

it('rejects malformed resources and pages without issuing a Source read', async () => {
  const f = fixture()
  for (const bad of ['source-parent/', 'source-parent/%XY', 'source-parent/child/a/b', 'source-parent/%00']) {
    await expect(f.read({ resource: bad })).rejects.toThrow('Invalid source-parent')
  }
  for (const offset of [-1, 0.5]) await expect(f.read({ offset })).rejects.toThrow('text page')
  expect(f.sourceRead).not.toHaveBeenCalled()
})

it('keeps an old completed text page from continuing into a refreshed snapshot', async () => {
  let text = 'A'.repeat(9000)
  const f = fixture(() => part(text)), old = await f.read()
  expect(old.resource).toMatch(new RegExp(`^${resource(f.trigger.id)}/[a-f0-9]{16}$`))
  text = 'B'.repeat(9000)
  const fresh = await f.read()
  expect(fresh.resource).not.toBe(old.resource)
  const calls = f.sourceRead.mock.calls.length
  await expect(f.read({ resource: old.resource, offset: old.next_offset! })).rejects.toThrow('restart')
  await expect(f.read({ offset: old.next_offset! })).rejects.toThrow('snapshot resource')
  expect(f.sourceRead).toHaveBeenCalledTimes(calls)
  expect((await f.read({ resource: fresh.resource, offset: fresh.next_offset! })).text).toMatch(/^BBBB/)
  // Retrying the canonical first page validates that snapshot instead of refreshing it again.
  expect(await f.read({ resource: fresh.resource })).toEqual({ ...fresh, pages_read: 1 })
})
