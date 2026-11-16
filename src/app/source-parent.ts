/** Bounded, on-demand reply-parent reads shared by both runtimes without extending the tool catalog. */
import { createHash, randomBytes } from 'node:crypto'
import type { Trigger } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import type { ContextPart, TriggerContext } from '../sources/kind.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { textPage } from './cards.ts'
import type { TextCache } from './cache.ts'
import { readableTrigger } from './links.ts'
import type { Store } from './store.ts'

interface Host {
  store: Pick<Store, 'triggers' | 'tickets' | 'threads'>
  sources: Pick<SourceRegistry, 'repliesTo' | 'threadContext'>
  commands: Commands
  pages: TextCache
}
interface Read {
  resource: string; sessionId: string; ticketId?: string; offset: number; limit?: number; signal?: AbortSignal
}
interface Page {
  cursor?: string; fingerprint: string; nextResource: string | null
  readCursors: (string | undefined)[]
}
interface Entry {
  snapshot: string; trigger: string; parentId: string; reader: TriggerContext
  cursors: Set<string>; pages: Map<string, Page>
}
const MAX_ENTRIES = 64, MAX_PAGES = 32, MAX_READS = 4
const MAX_BODY_CHARS = 4_000_000
const RESTART = 'Reply-parent read expired or changed; restart its source-parent resource at offset 0'
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const baseResource = (id: string) => `source-parent/${encodeURIComponent(id)}`

/** Parent is singular. Never forward an accidental thread page or arbitrary Source body into the model. */
function parentBody(part: ContextPart) {
  if (part.messages.length > 1) throw new Error('Source parent read returned multiple messages instead of one reply parent')
  return { messages: part.messages.map(({ id, from, at, text, bot, participant, deleted, reply_to, url, path, line }) =>
    ({ id, from, at, text: deleted ? '' : text, ...(bot ? { bot } : {}), ...(participant ? { participant } : {}),
      ...(deleted ? { deleted } : {}), ...(reply_to ? { reply_to } : {}), ...(url ? { url } : {}),
      ...(path ? { path } : {}), ...(line !== undefined ? { line } : {}) })),
    ...(typeof part.body.complete === 'boolean' ? { source_complete: part.body.complete } : {}),
    ...(typeof part.status === 'string' ? { source_status: part.status } : {}) }
}
const fingerprint = (part: ContextPart) => digest(JSON.stringify({ ...parentBody(part), next: part.next }))

/** Searches a single reply parent lazily, retaining bounded per-session cursors and revalidating every returned page. */
export class SourceParentReads {
  /** Bound both reader/snapshot identity and cursor state to the requesting session and trigger. */
  private readonly entries = new Map<string, Entry>()
  constructor(private readonly host: Host) {}

  private authorized(triggerId: string, ticketId?: string): { trigger: Trigger; parentId: string } {
    const { store, sources } = this.host, trigger = store.triggers.get(triggerId)
    const ticket = ticketId ? store.tickets.get(ticketId) : undefined
    if (!trigger || (ticketId && (!ticket || !readableTrigger(store, ticket, trigger)))) throw new Error('Unknown or inaccessible source trigger')
    const parentId = sources.repliesTo(trigger)
    if (!parentId || parentId === trigger.id) throw new Error('Source has no usable reply-parent reference for this trigger')
    const parent = store.triggers.get(parentId)
    if (parent && ticket && !readableTrigger(store, ticket, parent)) throw new Error('Reply parent is outside this ticket\'s readable scope')
    return { trigger, parentId }
  }

  async read(read: Read) {
    read.signal?.throwIfAborted()
    const match = /^source-parent\/([^/]+)(?:\/([a-f0-9]{16})(?:\/([^/]+))?)?$/.exec(read.resource)
    if (!match) throw new Error('Invalid source-parent resource')
    let triggerId: string, cursor: string | undefined
    const snapshot = match[2]
    try { triggerId = decodeURIComponent(match[1]!); cursor = match[3] === undefined ? undefined : decodeURIComponent(match[3]) }
    catch { throw new Error('Invalid source-parent resource encoding') }
    if (!triggerId || triggerId.includes('\0') || cursor === '' || cursor?.includes('\0')) throw new Error('Invalid source-parent resource')
    if (!Number.isSafeInteger(read.offset) || read.offset < 0 || (read.limit !== undefined && (!Number.isSafeInteger(read.limit) || read.limit < 1))) {
      throw new Error('Invalid source-parent text page')
    }
    if (!snapshot && read.offset !== 0) throw new Error('Continue using the snapshot resource returned by the previous source-parent page')
    const authorized = this.authorized(triggerId, read.ticketId)
    const key = JSON.stringify([read.sessionId, read.ticketId, triggerId])
    let entry = this.entries.get(key)
    if (!snapshot) {
      const reader = this.host.sources.threadContext(authorized.trigger)
      if (!reader) throw new Error('Source reply-parent history is unavailable; no absence of the original is established')
      entry = { snapshot: randomBytes(8).toString('hex'), reader, trigger: digest(JSON.stringify(authorized.trigger)),
        parentId: authorized.parentId, cursors: new Set(), pages: new Map() }
    }
    if (!entry || (snapshot !== undefined && entry.snapshot !== snapshot) || (cursor !== undefined && !entry.cursors.has(cursor))) throw new Error(RESTART)
    const canonical = `${baseResource(triggerId)}/${entry.snapshot}${cursor === undefined ? '' : `/${encodeURIComponent(cursor)}`}`
    this.entries.delete(key); this.entries.set(key, entry)
    while (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!)
    const current = () => {
      read.signal?.throwIfAborted()
      const live = this.authorized(triggerId, read.ticketId)
      if (this.entries.get(key) !== entry || entry.trigger !== digest(JSON.stringify(live.trigger)) || entry.parentId !== live.parentId) throw new Error(RESTART)
    }
    const commands = this.host.commands.withSignal(read.signal)
    let actualReads = 0
    const fetch = async (pageCursor?: string) => {
      current()
      actualReads++
      const part = await entry.reader.read(commands, 'parent', pageCursor)
      current()
      return part
    }
    const cacheKey = `source-parent:${key}:${canonical}`
    let page: Page, body: string
    if (read.offset > 0 || entry.pages.has(canonical)) {
      const saved = entry.pages.get(canonical), cached = this.host.pages.get(cacheKey)
      if (!saved || cached === undefined) throw new Error(RESTART)
      // Source reads refresh configuration/membership even for continuation of an already cached text page.
      const fresh = await fetch(saved.cursor)
      if (fingerprint(fresh) !== saved.fingerprint) throw new Error(RESTART)
      page = saved; body = cached
    } else {
      const visited = new Set([...entry.pages.values()].flatMap(saved => saved.readCursors)), readCursors: (string | undefined)[] = []
      let part: ContextPart, pagesRead = 0
      for (;;) {
        if (visited.has(cursor)) throw new Error('Source reply-parent cursor loop')
        visited.add(cursor); readCursors.push(cursor)
        part = await fetch(cursor); pagesRead++
        const content = parentBody(part)
        const found = content.messages.some(message => !message.deleted)
        if (found || !part.next || pagesRead >= MAX_READS) {
          if (!found && part.next && visited.has(part.next)) throw new Error('Source reply-parent cursor loop')
          const nextResource = !found && part.next ? `${baseResource(triggerId)}/${entry.snapshot}/${encodeURIComponent(part.next)}` : null
          body = JSON.stringify({ status: found ? 'found' : nextResource ? 'partial' : 'not_found', ...content,
            ...!found ? { gap: 'The Source did not return the referenced original in the searched pages; this does not prove it never existed.' } : {} })
          if (body.length > MAX_BODY_CHARS) throw new Error('Source reply parent exceeds the 4000000-character cache limit; use a bounded Source-specific reader')
          page = { cursor, fingerprint: fingerprint(part), nextResource, readCursors }
          if (nextResource) entry.cursors.add(part.next!)
          break
        }
        cursor = part.next
      }
      // A base offset-zero request starts a new reader; continuation pages share its frozen Source identity.
      entry.pages.delete(canonical); entry.pages.set(canonical, page)
      while (entry.pages.size > MAX_PAGES) entry.pages.delete(entry.pages.keys().next().value!)
      // Only cursors still referenced by retained pages may continue. Old resources require a fresh first page.
      entry.cursors = new Set([...entry.pages].flatMap(([resource, saved]) => [resource, saved.nextResource]
        .flatMap(value => value?.split('/')[3] ? [decodeURIComponent(value.split('/')[3]!)] : [])))
      this.host.pages.set(cacheKey, body)
    }
    current()
    return { ...textPage(canonical, body, read.offset, Math.min(read.limit ?? 4000, 8000)),
      coverage: 'source_reply_parent', pages_read: actualReads, next_resource: page.nextResource }
  }
}
