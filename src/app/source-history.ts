/** On-demand Source conversation indexes and exact original reads without expanding the static tool catalog. */
import { createHash, randomBytes } from 'node:crypto'
import { threadKey, type Trigger } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import type { ContextMessage, ContextPart, TriggerContext } from '../sources/kind.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { textPage } from './cards.ts'
import { readableTrigger } from './links.ts'
import type { Store } from './store.ts'

interface Host {
  store: Pick<Store, 'triggers' | 'tickets' | 'threads'>
  sources: Pick<SourceRegistry, 'threadContext'>
  commands: Commands
}
interface Read { resource: string; sessionId: string; ticketId?: string; offset: number; limit?: number; signal?: AbortSignal }
interface Page { cursor?: string; fingerprint?: string; next?: string; issued: Set<number> }
interface Snapshot {
  sessionId: string; ticketId?: string; triggerId: string; triggerFingerprint: string
  reader: TriggerContext; pages: Map<number, Page>
}
const MAX_SNAPSHOTS = 64, MAX_PAGES = 32, MAX_MESSAGES = 1000, MAX_CHARS = 4_000_000
const RESTART = 'Source history expired or changed; restart its source-thread resource at offset 0'
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const base = (triggerId: string) => `source-thread/${encodeURIComponent(triggerId)}`
const threadResource = (triggerId: string, snapshotId: string, page: number) => `${base(triggerId)}/${snapshotId}/${page}`
const messageResource = (triggerId: string, snapshotId: string, page: number, item: number) =>
  `source-message/${encodeURIComponent(triggerId)}/${snapshotId}/${page}/${item}`

/** A retained origin message is not by itself permission to browse its whole conversation. */
export function sourceHistoryTrigger(store: Host['store'], triggerId: string, ticketId?: string): Trigger {
  const trigger = store.triggers.get(triggerId), ticket = ticketId ? store.tickets.get(ticketId) : undefined
  if (!trigger || !trigger.threads[0]) throw new Error('Unknown or inaccessible source history')
  if (ticketId) {
    const key = threadKey(trigger.threads[0]), thread = store.threads.get(key)
    if (!ticket || !readableTrigger(store, ticket, trigger)
      || !(thread?.subscriptions.includes(ticketId) || ticket.follows?.some(follow => follow.thread === key))) {
      throw new Error('Unknown or inaccessible source history')
    }
  }
  return trigger
}

/** Copy only Source context fields; never retain arbitrary body objects or deleted message content. */
function normalized(part: ContextPart) {
  if (part.messages.length > MAX_MESSAGES) throw new Error('Source history page exceeds the 1000-message limit; use a bounded Source reader')
  const messages: ContextMessage[] = part.messages.map(({ id, from, at, text, bot, participant, deleted, reply_to, url, path, line }) =>
    ({ id, from, at, text: deleted ? '' : text, ...(bot ? { bot } : {}), ...(participant ? { participant } : {}),
      ...(deleted ? { deleted } : {}), ...(reply_to ? { reply_to } : {}), ...(url ? { url } : {}),
      ...(path ? { path } : {}), ...(line !== undefined ? { line } : {}) }))
  const complete = typeof part.body.complete === 'boolean' ? part.body.complete : 'unknown' as const
  const status = typeof part.status === 'string' ? part.status : undefined
  const value = { messages, next: part.next, complete, status, initialWindow: part.initialWindow === true }
  const serialized = JSON.stringify(value)
  if (serialized.length > MAX_CHARS) throw new Error('Source history page exceeds the 4000000-character limit; use a bounded Source reader')
  return { ...value, fingerprint: digest(serialized) }
}

/** Keeps bounded snapshot/cursor metadata while re-reading current authorized Source pages for every index or original. */
export class SourceHistoryReads {
  private readonly snapshots = new Map<string, Snapshot>()
  constructor(private readonly host: Host) {}

  async read(read: Read) {
    read.signal?.throwIfAborted()
    if (!Number.isSafeInteger(read.offset) || read.offset < 0 || (read.limit !== undefined && (!Number.isSafeInteger(read.limit) || read.limit < 1))) {
      throw new Error('Invalid source history offset or limit')
    }
    const parts = read.resource.split('/'), kind = parts[0]
    const initial = kind === 'source-thread' && parts.length === 2
    if (!initial && !((kind === 'source-thread' && parts.length === 4) || (kind === 'source-message' && parts.length === 5))) {
      throw new Error('Invalid source history resource')
    }
    let triggerId: string
    try { triggerId = decodeURIComponent(parts[1]!) } catch { throw new Error('Invalid source history resource encoding') }
    if (!triggerId || triggerId.includes('\0')) throw new Error('Invalid source history resource')
    const trigger = sourceHistoryTrigger(this.host.store, triggerId, read.ticketId)
    let snapshotId: string, snapshot: Snapshot, pageNumber: number, itemNumber: number | undefined
    if (initial) {
      if (read.offset !== 0) throw new Error('Continue with the returned canonical source-thread resource, not the initial resource')
      const reader = this.host.sources.threadContext(trigger)
      if (!reader) throw new Error('Source conversation history is unavailable; no absence of earlier messages is established')
      snapshotId = randomBytes(8).toString('hex'); pageNumber = 0
      snapshot = { sessionId: read.sessionId, ticketId: read.ticketId, triggerId, triggerFingerprint: digest(JSON.stringify(trigger)),
        reader, pages: new Map([[0, { issued: new Set() }]]) }
      this.snapshots.set(snapshotId, snapshot)
    } else {
      if (!/^[a-f0-9]{16}$/.test(parts[2]!) || !/^(0|[1-9]\d*)$/.test(parts[3]!)
        || (kind === 'source-message' && !/^(0|[1-9]\d*)$/.test(parts[4]!))) throw new Error('Invalid source history resource')
      snapshotId = parts[2]!; pageNumber = Number(parts[3]); itemNumber = kind === 'source-message' ? Number(parts[4]) : undefined
      if (!Number.isSafeInteger(pageNumber) || (itemNumber !== undefined && !Number.isSafeInteger(itemNumber))) throw new Error('Invalid source history resource')
      const found = this.snapshots.get(snapshotId)
      if (!found || found.sessionId !== read.sessionId || found.ticketId !== read.ticketId || found.triggerId !== triggerId) throw new Error(RESTART)
      snapshot = found
    }
    const page = snapshot.pages.get(pageNumber)
    if (!page || (itemNumber !== undefined && !page.issued.has(itemNumber))) throw new Error(RESTART)
    this.snapshots.delete(snapshotId); this.snapshots.set(snapshotId, snapshot)
    while (this.snapshots.size > MAX_SNAPSHOTS) this.snapshots.delete(this.snapshots.keys().next().value!)
    const current = () => {
      read.signal?.throwIfAborted()
      const live = sourceHistoryTrigger(this.host.store, triggerId, read.ticketId)
      if (this.snapshots.get(snapshotId) !== snapshot || snapshot.pages.get(pageNumber) !== page
        || snapshot.triggerFingerprint !== digest(JSON.stringify(live))) throw new Error(RESTART)
    }
    current()
    const part = await snapshot.reader.read(this.host.commands.withSignal(read.signal), 'thread', page.cursor)
    current()
    const content = normalized(part)
    if (page.fingerprint !== undefined && page.fingerprint !== content.fingerprint) throw new Error(RESTART)
    if (content.next && [...snapshot.pages].some(([number, known]) => number <= pageNumber && known.cursor === content.next)) {
      throw new Error('Source history cursor loop')
    }
    page.fingerprint = content.fingerprint; page.next = content.next
    const common = { coverage: 'source_thread_history', pages_read: 1, refresh_resource: base(triggerId), source_complete: content.complete,
      source_initial_window: content.initialWindow,
      ...(content.status ? { source_status: content.status } : {}) }
    if (itemNumber !== undefined) {
      const message = content.messages[itemNumber]
      if (!message) throw new Error(RESTART)
      return { ...textPage(read.resource, message.text, read.offset, Math.min(read.limit ?? 4000, 8000)),
        ...common, message_id: message.id, ...(message.deleted ? { deleted: true } : {}) }
    }
    if (read.offset > content.messages.length) throw new Error('Source history index offset is outside this page')
    const end = Math.min(content.messages.length, read.offset + Math.min(read.limit ?? 8, 20))
    // Sources need not order a page newest-first. Surface its latest dated corrections while retaining exact Source indexes.
    const ordered = content.messages.map((message, item) => ({ message, item, time: Date.parse(message.at) }))
      .sort((a, b) => (Number.isFinite(a.time) ? Number.isFinite(b.time) ? b.time - a.time : -1 : Number.isFinite(b.time) ? 1 : 0) || a.item - b.item)
    const items = ordered.slice(read.offset, end).map(({ message, item }) => {
      page.issued.add(item)
      return { id: message.id, from: message.from, at: message.at, ...(message.bot ? { bot: true } : {}),
        ...(message.participant ? { participant: message.participant } : {}), ...(message.deleted ? { deleted: true } : {}),
        ...(message.reply_to ? { reply_to: message.reply_to } : {}), preview: message.text.slice(0, 320), chars: message.text.length,
        read: messageResource(triggerId, snapshotId, pageNumber, item) }
    })
    const more = end < content.messages.length
    let next: string | null = null
    if (!more && content.next) {
      const number = pageNumber + 1, existing = snapshot.pages.get(number)
      if (existing && existing.cursor !== content.next) throw new Error(RESTART)
      if (!existing) snapshot.pages.set(number, { cursor: content.next, issued: new Set() })
      next = threadResource(triggerId, snapshotId, number)
      while (snapshot.pages.size > MAX_PAGES) snapshot.pages.delete(snapshot.pages.keys().next().value!)
    }
    return { resource: threadResource(triggerId, snapshotId, pageNumber), ...common, order: 'source_page_time_desc', offset: read.offset,
      items, total_items: content.messages.length, next_offset: more ? end : null, next_resource: next,
      notice: 'This index sorts dated messages newest-first within this Source page only; undated messages follow in Source order. It is not proof of a complete chat archive or its latest page. Open originals when details matter; refresh_resource starts a new Source snapshot. Index offsets count items; original offsets count UTF-16 characters.' }
  }
}
