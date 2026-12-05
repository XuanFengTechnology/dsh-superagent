/** Serves paginated context resources to orchestrator_read so large bodies stay out of model prompts until requested. */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { UserError, key, latestAssignment, latestReport, runningAssignment, threadKey, type Ticket, type Trigger } from '../core/index.ts'
import { batchOf, inputMessage, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { readGithub } from '../sources/github-read.ts'
import { feishuReferences, feishuRead } from '../sources/feishu-read.ts'
import { feishuRef } from '../sources/feishu.ts'
import { readableTrigger } from './links.ts'
import { ASSIGNMENTS, INPUTS, assignmentLine, decisionCard, decisionDetails, inputLine, newestPage, preview, textPage, threadCard, ticketCard,
  ticketDetails, triggerCard, type TicketThread } from './cards.ts'
import { threadTitle } from './views/records.ts'
import { transcriptEntry } from './context.ts'
import { builtInParts, defaultPrompts } from './prompts.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Commands } from '../infra/commands.ts'
import type { PromptVersion, Prompts } from './prompts.ts'
import type { Sessions } from './sessions.ts'
import type { Settings } from './settings.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import type { SourceParentReads } from './source-parent.ts'
import type { SourceHistoryReads } from './source-history.ts'

/** Resource descriptors exposed via orchestrator_read, marking which resources worker sessions may also read for their own ticket. */
export const RESOURCES: readonly { name: string; holds: string; executor?: true }[] = [
  { name: 'tickets', holds: 'newest cards; states: person/review (ready report), person/blocked, person/failed, person/answer (question), person/delivery (input failure), working, working/queued, idle (no report), or ended outcome' },
  { name: 'triggers', holds: 'newest messages and destinations' },
  { name: 'threads', holds: 'subscriptions by activity, tickets, assessment and errors' },
  { name: 'thread/<key>', holds: 'label/link, tickets, decisions, newest messages', executor: true },
  { name: 'decisions', holds: 'decisions, newest first' },
  { name: 'decision/<id>', holds: 'decision and audit' },
  { name: 'ticket/<id>', holds: 'card, related ids, newest assignments/report excerpts and inputs', executor: true },
  { name: 'ticket/<id>/assignment', holds: 'its assignment text', executor: true },
  { name: 'ticket/<id>/assignments', holds: 'newest assignments/report excerpts', executor: true },
  { name: 'ticket/<id>/inputs', holds: 'its inputs, newest first', executor: true },
  { name: 'ticket/<id>/result', holds: 'its latest report', executor: true },
  { name: 'ticket/<id>/report/<id>', holds: 'assignment report', executor: true },
  { name: 'ticket/<id>/transcript', holds: 'newest worker messages', executor: true },
  { name: 'ticket/<id>/message/<n>', holds: 'one message of that transcript', executor: true },
  { name: 'ticket/<id>/input/<id>', holds: 'one input it was delivered', executor: true },
  { name: 'trigger/<id>', holds: 'text, destination, replied-to message and thread context',
    executor: true },
  { name: 'settings', holds: 'block revisions/values; policy and Sources summarized' },
  { name: 'settings/<block>', holds: 'full saveable block: policy, eval, executor, pause, source:<id>' },
  { name: 'prompts', holds: 'active revisions, skills, saved versions' },
  { name: 'prompts/<revision>', holds: 'version number or current', executor: true },
  { name: 'prompts/defaults', holds: 'built-in config and override keys/text' },
  { name: 'prompt-preview/<id>', holds: 'composed preview from prompt save' },
  { name: 'models', holds: 'model providers, the DSH default and each role\'s model' },
  { name: 'models/<provider>', holds: 'one provider\'s models' },
  { name: 'feishu/<trigger-id>/…', holds: 'original (dsh-superagent-feishu skill)', executor: true },
  { name: 'github/…', holds: 'original (dsh-superagent-github skill)', executor: true },
]
export const resourceGrammar = (executor: boolean): string => RESOURCES.filter(resource => !executor || resource.executor)
  .map(resource => `${resource.name}: ${resource.holds}`).join('; ')

export interface ResourceHost {
  readonly store: Pick<Store, 'get' | 'settings' | 'triggers' | 'tickets' | 'threads' | 'read' | 'decisions' | 'replyStatus'>
  readonly pages: TextCache
  readonly prompts: Pick<Prompts, 'profile' | 'current' | 'version' | 'history' | 'skills' | 'defaultChanged'>
  readonly commands: Commands
  readonly masterId: string
  readonly context?: Context
  readonly runtimeResources?: {
    transcript(sessionId: string): Promise<(TranscriptEntry | undefined)[] | undefined>
    models?(): Promise<{ default: unknown; failures: unknown; groups: { id: string; name: string; models: unknown[] }[] }>
  }
  promptVersion(sessionId: string): PromptVersion
  /** Whether a Session may read `revision` (the revision it currently runs under or any revision it ran under previously). */
  mayRead(sessionId: string, revision: number): boolean
  feishuPageSize(): number
  sourceLink(trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }>
  /** Source-defined stored reply parent; worker reads still apply their current ticket scope. */
  repliedTo?(trigger: Trigger, ticket?: Ticket): Trigger | undefined
  replyContext?(trigger: Trigger, ticket?: Ticket): string | undefined
  sourceParent?: Pick<SourceParentReads, 'read'>
  historyContext?(trigger: Trigger, ticket?: Ticket): string | undefined
  sourceHistory?: Pick<SourceHistoryReads, 'read'>
}
export interface MainResourceHost extends ResourceHost {
  readonly sessions: Pick<Sessions, 'status' | 'modelRetry'>
  readonly settings: Pick<Settings, 'view' | 'block'>
}
interface Read {
  host: ResourceHost; resource: string; rest: string; offset: number; limit?: number
  sessionId: string; ticketId?: string; signal?: AbortSignal
}
type Route = readonly [name: string, read: (read: Read) => unknown]

/** Enforces that main-Session-only resources cannot be read by worker Sessions. */
const main = ({ host, ticketId }: Read): MainResourceHost => {
  if (ticketId || !('settings' in host)) throw new Error('This resource belongs to the main Session')
  return host as MainResourceHost
}
const text = ({ resource, offset, limit }: Read, body: string) => textPage(resource, body, offset, limit ?? 4000)
function list<T>({ offset, limit }: Read, fetch: (offset: number, count: number) => T[]) {
  const size = Math.min(limit ?? 20, 50)
  const items = fetch(offset, size + 1)
  return { items: items.slice(0, size), next_offset: items.length > size ? offset + size : null }
}
/** Check whether a worker session's ticket is authorized to read a trigger (via delivery, ticket origin, or followed thread). */
const readable = (host: ResourceHost, ticket: Ticket, trigger: Trigger): boolean => readableTrigger(host.store, ticket, trigger)
const trigger = (host: ResourceHost, id: string, ticketId?: string): Trigger => {
  const found = host.store.triggers.get(id)
  if (!found) throw new UserError('unknownTrigger')
  const ticket = ticketId ? host.store.tickets.get(ticketId) : undefined
  if (ticketId && (!ticket || !readable(host, ticket, found))) throw new UserError('notReached')
  return found
}
/** Recheck current thread access on every page, including a search cursor issued before a subscription changed. */
function readableThread({ host, ticketId }: Read, key: string) {
  const thread = host.store.threads.get(key)
  const ticket = ticketId ? host.store.tickets.get(ticketId) : undefined
  if (!thread || (ticketId && !(thread.subscriptions.includes(ticketId) || ticket?.follows?.some(follow => follow.thread === key)))) {
    throw new Error('Unknown or inaccessible thread')
  }
  return thread
}
const THREAD_SEARCH_LIMIT = 20, THREAD_SEARCH_QUERY = 200, THREAD_SEARCH_EXCERPT = 320
const searchEntry = (key: string) => ({ resource_template: `thread-search/${encodeURIComponent(key)}/{query}`,
  query_encoding: 'encodeURIComponent', default_limit: 8, max_limit: THREAD_SEARCH_LIMIT, max_query_chars: THREAD_SEARCH_QUERY,
  coverage: 'stored_received_messages' })
/** Match SQLite LIKE's ASCII case folding without changing the original UTF-16 character offsets. */
const foldAscii = (value: string) => value.replace(/[A-Z]/g, char => char.toLowerCase())
function searchLine(found: Trigger, query: string) {
  const match = foldAscii(found.text).indexOf(foldAscii(query))
  const offset = Math.max(0, match - 80)
  const { preview: _preview, ...line } = triggerLine(found)
  return { ...line, text: found.text.slice(offset, offset + THREAD_SEARCH_EXCERPT), offset, match_offset: match }
}
/** Fetch and cache a source resource on offset 0, serving subsequent offsets from the session cache. */
async function sourcePage(read: Read, source: string, fetch: () => Promise<unknown>) {
  const { host, resource, offset, sessionId } = read
  const body = offset === 0 ? JSON.stringify(await fetch()) : host.pages.get(`${sessionId}:${resource}`)
  if (body === undefined) throw new Error(`Read this ${source === 'feishu' ? 'Feishu' : 'GitHub'} resource from offset 0 first`)
  if (offset === 0) host.pages.set(`${sessionId}:${resource}`, body)
  return text(read, body)
}
const THREAD_DECISIONS = 5
const triggerLine = (trigger: Trigger) => ({ trigger_id: trigger.id, actor: trigger.actor.id, human: trigger.human, ...trigger.participant ? { participant: trigger.participant } : {}, at: trigger.at,
  preview: preview(trigger.text), chars: trigger.text.length, read: `trigger/${trigger.id}` })
async function transcript(host: ResourceHost, ticketId: string) {
  const native = await host.runtimeResources?.transcript(workerSessionId(ticketId))
  if (native) return native
  if (!host.context) throw new Error('Session history is unavailable')
  await host.context.sessionPersistence.flush()
  await using handle = await host.context.sessionPersistence.open(workerSessionId(ticketId) as SessionId, 'read')
  return (await handle.read()).events.map(transcriptEntry)
}
export interface TranscriptEntry { type: string; message: { role: string; content: { type: string; text?: string }[] } }
async function models(host: ResourceHost) {
  if (host.runtimeResources?.models) return host.runtimeResources.models()
  if (!host.context) throw new Error('Model catalog is unavailable')
  return host.context.sessionController.modelCatalog()
}

const ROUTES: readonly Route[] = [
  ...['source-thread/', 'source-message/'].map(name => [name, (read: Read) => {
    if (!read.host.sourceHistory) throw new Error('Source history reads are unavailable')
    return read.host.sourceHistory.read(read)
  }] as const),
  ['source-parent/', read => {
    if (!read.host.sourceParent) throw new Error('Source parent reads are unavailable')
    return read.host.sourceParent.read(read)
  }],
  ['tickets', read => {
    const host = main(read), tickets = host.store.tickets.list()
    const card = (ticket: Ticket) => ({ ...ticketCard(ticket), ...host.sessions.modelRetry(runningAssignment(ticket) && workerSessionId(ticket.id)) })
    return list(read, (offset, count) => tickets.slice(offset, offset + count).map(card))
  }],
  ['triggers', read => {
    const { store } = main(read)
    return list(read, (offset, count) => store.read.recentTriggers(offset, count).map(item => triggerCard(item, store.triggers.disposition(item.id))))
  }],
  ['threads', read => {
    const { store } = main(read)
    const threads = store.read.subscribedThreads().sort((a, b) => (b.lastAt ?? b.createdAt).localeCompare(a.lastAt ?? a.createdAt))
    return list(read, (offset, count) => threads.slice(offset, offset + count).map(thread => threadCard(thread, threadTitle(store, thread))))
  }],
  ['thread/', read => {
    const { host, rest, ticketId } = read
    const thread = readableThread(read, rest)
    const { store } = host
    const { read: _read, tickets: ids, ...card } = threadCard(thread, threadTitle(store, thread))
    let history: string | undefined
    const ticket = ticketId ? store.tickets.get(ticketId) : undefined
    for (const anchor of store.read.threadPage(thread.key, 0, 20)) {
      if (anchor.threads[0] && threadKey(anchor.threads[0]) === thread.key && (history = host.historyContext?.(anchor, ticket))) break
    }
    const page = { ...list(read, (offset, count) => store.read.threadPage(thread.key, offset, count).map(triggerLine)), search: searchEntry(thread.key),
      ...history ? { history: { read: history, coverage: 'source_thread_history' } } : {} }
    // Worker sessions cannot inspect other tickets or decisions on a shared thread.
    if (ticketId) return { ...card, ...page }
    const tickets = ids.flatMap(id => { const found = store.tickets.get(id); return found ? [ticketCard(found)] : [] })
    const decisions = store.decisions.byThread(thread.key).slice(-THREAD_DECISIONS).reverse().map(decisionCard)
    return { ...card, tickets, decisions, ...page }
  }],
  ['thread-search/', read => {
    if (read.offset !== 0) throw new Error('Thread searches use next_resource, not offset, to continue')
    const parts = read.rest.split('/')
    if (parts.length !== 2 && parts.length !== 4) throw new Error('Invalid thread search resource')
    let key: string, query: string
    try { key = decodeURIComponent(parts[0]!); query = decodeURIComponent(parts[1]!) }
    catch { throw new Error('Invalid thread search encoding') }
    if (!key || !query.length || query.length > THREAD_SEARCH_QUERY || query.includes('\0')) throw new Error('Search query must contain 1 to 200 characters without NUL')
    const page = parts.length === 4 ? { anchor: Number(parts[2]), before: Number(parts[3]) } : undefined
    if (page && (!parts.slice(2).every(part => /^(0|[1-9]\d*)$/.test(part)) || !Number.isSafeInteger(page.anchor)
      || !Number.isSafeInteger(page.before) || page.before < 1 || page.before > page.anchor)) throw new Error('Invalid thread search cursor')
    const thread = readableThread(read, key)
    const found = read.host.store.read.threadSearch(thread.key, query, Math.min(read.limit ?? 8, THREAD_SEARCH_LIMIT), page)
    return { thread: thread.key, query, coverage: 'stored_received_messages', order: 'arrival_desc', recent_thread: `thread/${thread.key}`,
      notice: 'Search covers only locally stored received messages, not a complete chat archive or sent replies. Read originals at the returned offset; use offset 0 for neighbour references. Check recent_thread for later corrections. Pagination excludes later arrivals; stored messages may still be updated. Text offsets are UTF-16 characters; matching ignores ASCII case only.',
      items: found.items.map(item => searchLine(item, query)),
      next_resource: found.next === undefined ? null : `thread-search/${encodeURIComponent(thread.key)}/${encodeURIComponent(query)}/${found.anchor}/${found.next}` }
  }],
  ['decisions', read => list(read, (offset, count) => main(read).store.read.recentDecisions(offset, count).map(decisionCard))],
  ['decision/', read => {
    const decision = main(read).store.decisions.get(read.rest)
    if (!decision) throw new Error('Unknown decision')
    return decisionDetails(decision)
  }],
  ['settings', read => main(read).settings.view()],
  ['settings/', read => text(read, JSON.stringify(main(read).settings.block(read.rest)))],
  ['prompts', read => {
    const host = main(read), current = host.prompts.current(), status = host.sessions.status()
    const history = host.prompts.history(read.offset, Math.min(read.limit ?? 20, 50)), skills = host.prompts.skills(current.config).map(([name]) => name)
    // The built-in parts whose text changed since the team overrode them, and those this version no longer has, which the
    // panel shows and the next save drops.
    const changes = host.prompts.defaultChanged(current.config)
    const changed = changes.filter(item => !item.removed).map(item => item.part)
    const removed = changes.filter(item => item.removed).map(item => item.part)
    return { revision: status.revision, read: `prompts/${current.revision}`, notification_pending: status.notificationPending,
      ...changed.length ? { default_changed: changed } : {}, ...removed.length ? { removed_parts: removed } : {},
      sessions: status.sessions.map(session => ({ session_id: session.sessionId, revision: session.revision })),
      skills: { built_in: skills.filter(name => !(name in current.config.skills)).map(name => `dsh-superagent-${name}`),
        team: Object.keys(current.config.skills).map(name => `dsh-superagent-${name}`) },
      items: history.revisions.map(({ previousRevision, savedAt, ...version }) =>
        ({ ...version, previous_revision: previousRevision, saved_at: savedAt })),
      next_offset: history.next_offset }
  }],
  // A worker Session may read only its current prompt revision and revisions it previously ran under.
  ['prompts/', read => {
    const { host, resource, rest, sessionId, ticketId } = read
    const prompts = host.prompts
    const bound = host.promptVersion(sessionId)
    const parts = () => Object.fromEntries(Object.entries(builtInParts(prompts.profile)).map(([key, part]) => [key, part.text]))
    const version = rest === 'current' ? bound : rest === 'defaults' && !ticketId ? { revision: 0, config: defaultPrompts(prompts.profile), parts: parts() }
      : /^\d+$/.test(rest) ? (Number(rest) === 0 && prompts.current().revision === 0 ? prompts.current() : prompts.version(Number(rest))) : undefined
    if (!version || (ticketId && !host.mayRead(sessionId, version.revision))) throw new Error('Unknown or inaccessible prompt version')
    return text({ ...read, resource: rest === 'current' ? `prompts/${version.revision}` : resource }, JSON.stringify(version))
  }],
  ['prompt-preview/', read => {
    const body = main(read).pages.get(`${read.sessionId}:${read.resource}`)
    if (body === undefined) throw new Error('Unknown preview for this Session')
    return text(read, body)
  }],
  ['models', async read => {
    const host = main(read), catalog = await models(host), settings = host.store.settings()
    const roles = { orchestrator: settings.eval.model, worker: settings.executor.model }
    return { default: catalog.default, roles, failures: catalog.failures,
      providers: catalog.groups.map(group => ({ id: group.id, name: group.name, count: group.models.length, read: `models/${group.id}` })) }
  }],
  ['models/', async read => {
    const items = (await models(main(read))).groups.find(group => group.id === read.rest)?.models
    if (!items) throw new Error('Unknown model provider')
    return list(read, (offset, count) => items.slice(offset, offset + count))
  }],
  ['feishu/', async read => {
    const source = trigger(read.host, read.rest.split('/')[0]!, read.ticketId)
    const ref = feishuRef(source)
    if (!ref) throw new Error('A Feishu source trigger is required')
    const commands = read.host.commands.withSignal(read.signal)
    return sourcePage(read, 'feishu', () => feishuRead(commands, ref, read.resource, read.host.feishuPageSize()))
  }],
  ['github/', read => sourcePage(read, 'github', () => readGithub(read.host.commands.withSignal(read.signal), read.resource))],
  ['trigger/', async read => {
    const { host, rest, ticketId, offset, signal } = read
    if (!rest || rest.includes('/')) throw new Error('Unknown context resource')
    let found = trigger(host, rest, ticketId)
    const link = await host.sourceLink(found, signal)
    // Link lookup can yield while the worker loses a follow or subscription.
    found = trigger(host, rest, ticketId)
    const ref = feishuRef(found)
    // Redact decision IDs, other tickets, and unreachable neighbour triggers when a worker session reads a trigger.
    const ticket = ticketId ? host.store.tickets.get(ticketId) : undefined
    const shown = (item: Trigger | undefined) => item && (!ticket || readable(host, ticket, item)) ? item : undefined
    const disposition = host.store.triggers.disposition(found.id)
    const visible = disposition && ticket ? { ...disposition, decisionId: undefined, fanout: disposition.fanout.filter(id => id === ticket.id) }
      : disposition
    // Omit card preview and self-reference because this resource returns the full text.
    const { preview: _preview, chars: _chars, read: _read, ...card } = triggerCard(found, visible)
    const repliedTo = shown(host.repliedTo?.(found, ticket))
    const replyContext = !repliedTo && host.replyContext?.(found, ticket)
    const history = host.historyContext?.(found, ticket)
    const neighbours = host.store.read.neighbours(threadKey(found.threads[0]!), found.at, found.id)
    const around = { before: shown(neighbours.before), after: shown(neighbours.after) }
    return { ...card, ...link, acknowledgement: host.store.replyStatus(key('ack', found.id)) ?? 'not_requested',
      ...(ref ? { context: feishuReferences(ref) } : {}),
      ...(offset === 0 ? {
        ...history ? { history: { read: history, coverage: 'source_thread_history' } } : {},
        ...repliedTo ? { replied_to: triggerLine(repliedTo) } : replyContext ? { replied_to: { status: 'not_stored', read: replyContext } } : {},
        around: { ...around.before ? { before: triggerLine(around.before) } : {}, ...around.after ? { after: triggerLine(around.after) } : {} },
      } : {}),
      ...text(read, found.text) }
  }],
  ['ticket/', async read => {
    const { host, resource, rest, ticketId, signal } = read
    const [id, section, part, ...more] = rest.split('/')
    if (!id || more.length) throw new Error('Unknown context resource')
    if (ticketId && ticketId !== id) throw new Error('Ticket does not belong to this worker')
    const ticket = host.store.tickets.get(id)
    if (!ticket) throw new UserError('unknownTicket')
    if (section === undefined) {
      const running = runningAssignment(ticket) && workerSessionId(ticket.id)
      const retry = 'sessions' in host ? (host as MainResourceHost).sessions.modelRetry(running) : {}
      // Merge subscribed threads (including context-only subscriptions) and source-bound threads without duplicates.
      const bound = new Set((ticket.follows ?? []).map(follow => follow.thread))
      const subscribed = host.store.read.subscribedThreads().filter(thread => thread.subscriptions.includes(id))
      const marked = (key: string, context: boolean): TicketThread =>
        ({ thread: key, ...context ? { context: true } : {}, ...bound.has(key) ? { bound: true } : {} })
      const threads = [...subscribed.map(thread => marked(thread.key, !!thread.context?.includes(id))),
        ...[...bound].filter(key => !subscribed.some(thread => thread.key === key)).map(key => marked(key, false))]
      const delivery = host.store.get<string>(`runtime:result-delivery:${ticket.id}:${latestAssignment(ticket)?.id}`)
      return { ...ticketDetails(ticket, threads, batchOf(host, ticket), !!ticketId), ...retry,
        ...(delivery ? { result_delivery: { reply_id: delivery, status: host.store.replyStatus(delivery) ?? 'unknown' } } : {}) }
    }
    if (section === 'assignments' || section === 'inputs') {
      if (part !== undefined) throw new Error('Unknown context resource')
      const size = Math.min(read.limit ?? (section === 'assignments' ? ASSIGNMENTS : INPUTS), 50)
      const { items, next_offset } = section === 'assignments'
        ? newestPage(ticket.assignments, read.offset, size, item => assignmentLine(ticket, item), resource)
        : newestPage(ticket.inputs, read.offset, size, input => inputLine(ticket, input, !!ticketId), resource)
      return { items, next_offset: next_offset ?? null }
    }
    let body: string
    if (section === 'input' && part) {
      // Render the input on demand with its resolved source link, matching either its short key or full input ID.
      const input = ticket.inputs.find(item => key(item.id) === part || item.id === part)
      const trigger = input?.kind === 'trigger' ? host.store.triggers.get(input.triggerId) : undefined
      const card = trigger && input?.kind === 'trigger'
        ? triggerMessage(trigger, await host.sourceLink(trigger, signal), input.note, host.repliedTo?.(trigger, ticket), host.replyContext?.(trigger, ticket)) : undefined
      const message = input && inputMessage(input, card)
      if (message === undefined) throw new Error('Unknown ticket input')
      body = message
    } else if (section === 'message' && part && /^\d+$/.test(part)) {
      const event = (await transcript(host, id))[Number(part)]
      const entry = event
      if (!entry) throw new Error('Unknown transcript entry')
      body = JSON.stringify(entry)
    } else if (section === 'report' && part) {
      const report = ticket.assignments.find(item => item.id === part)?.report
      if (!report) throw new Error('Unknown assignment report')
      body = report.summary
    } else if (part !== undefined) throw new Error('Unknown context resource')
    else if (section === 'assignment') body = ticket.execution?.assignment ?? ''
    else if (section === 'result') body = latestReport(ticket)?.summary ?? ''
    else if (section === 'transcript') {
      body = (await transcript(host, id)).flatMap((event, index) => {
        const entry = event
        const said = entry?.message.content.map(block => block.type === 'text' ? block.text : `[${block.type}]`).join(' ') ?? ''
        return entry ? [{ type: entry.type, preview: preview(said).slice(0, 80), chars: JSON.stringify(entry).length,
          read: `ticket/${id}/message/${index}` }] : []
      }).reverse().map(event => JSON.stringify(event)).join('\n')
    } else throw new Error('Unknown context resource')
    return text(read, body)
  }],
]

/**
 * Read a paginated resource for the main Session or a ticket's worker Session.
 * Legacy prefixes (`event/`, `task/`, `observation/`) remain accepted so references in older Session history stay readable.
 */
export async function readResource(host: ResourceHost, resource: string, offset: number, limit: number | undefined, ticketId?: string,
  signal?: AbortSignal) {
  const name = resource.replace(/^event\//, 'trigger/').replace(/^task\//, 'ticket/').replace(/^observation\//, 'decision/')
  const route = ROUTES.find(([route]) => route.endsWith('/') ? name.startsWith(route) : name === route)
  if (!route) throw new Error('Unknown context resource')
  const sessionId = ticketId ? workerSessionId(ticketId) : host.masterId
  const rest = route[0].endsWith('/') ? name.slice(route[0].length) : ''
  return route[1]({ host, resource: name, rest, offset, sessionId, ...limit ? { limit } : {}, ...ticketId ? { ticketId } : {},
    ...signal ? { signal } : {} })
}
