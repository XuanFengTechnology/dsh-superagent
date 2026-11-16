/** Standalone Superagent composition using the shared Engine and tools with Codex sessions. */
import { mkdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, key, type Trigger, type Ticket } from '../core/index.ts'
import { SettingsSchema, settingsPolicy } from '../policy.ts'
import type { Deployment } from '../deployment.ts'
import { Store } from '../app/store.ts'
import { Effects } from '../app/effects.ts'
import { Passes } from '../app/passes.ts'
import { Outbox } from '../app/outbox.ts'
import { Prompts } from '../app/prompts.ts'
import { Settings } from '../app/settings.ts'
import { MasterAssessor } from '../app/assessment.ts'
import { SourcePromptSections } from '../app/source-prompt-sections.ts'
import { SourceRegistry } from '../sources/registry.ts'
import type { SourceHost, SourceContext, RuntimeSourceTools } from '../sources/host.ts'
import { sourceContextOf } from '../app/source-context.ts'
import { TextCache } from '../app/cache.ts'
import { candidateCard, repliedTo, replyContext, historyContext, sourceLink, type LinkHost } from '../app/links.ts'
import { SourceParentReads } from '../app/source-parent.ts'
import { SourceHistoryReads } from '../app/source-history.ts'
import { eventNotice, followupNotice } from '../app/notices.ts'
import { mainTools, type MainToolsHost } from '../app/tools/main.ts'
import { executorTools, type ExecutorToolsHost } from '../app/tools/executor.ts'
import type { Tool } from '../app/tools/tool.ts'
import type { ResourceHost } from '../app/resources.ts'
import { environmentOf, ticketEnvironment } from '../app/execution-environment.ts'
import { workerSessionId, ticketOfSession, mandateInstructions } from '../executor/dsh.ts'
import { HealthBoard } from '../infra/health.ts'
import { Commands } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import { CodexRpc, type CodexConnection, type CodexProcessOptions } from './codex-rpc.ts'
import { CodexSessions, type CodexSessionOptions } from './codex-sessions.ts'
import { CodexExecutor } from './codex-executor.ts'
import { RoutedExecutor, saveRoutingPolicy } from './routing.ts'
import { backendTools, assertBackendAuthorization } from './backend-tools.ts'
import type { RuntimeActivity, RuntimeSession, SessionSpec } from './ports.ts'
import { activitySource, RuntimeActivityFeed } from './activity.ts'

export interface CodexHostOptions {
  stateDir: string
  workspace: string
  model: string
  process: Omit<CodexProcessOptions, 'cwd'>
  sandbox?: CodexSessionOptions['sandbox']
  imageInput?: boolean
  config?: Record<string, unknown>
  /** Inject a protocol connection for contract tests or an externally managed transport. */
  connection?: CodexConnection
  log?(message: string): void
}
/** Assembles the existing task core, tools and Source services without launching a DSH host. */
export class CodexHost implements SourceHost {
  readonly store: Store
  readonly sources: SourceRegistry
  readonly prompts: Prompts
  readonly effects: Effects
  readonly settings: Settings
  readonly engine: Engine
  readonly executor: RoutedExecutor
  private readonly codexExecutor: CodexExecutor
  readonly assessor: MasterAssessor
  readonly passes: Passes
  readonly outbox: Outbox
  readonly commands: Commands
  readonly backend: CodexSessions
  readonly masterId: string
  readonly ready: Promise<void>
  /** A fatal transport loss must stop the enclosing Source host so its supervisor can recover it. */
  readonly failure: Promise<Error>
  private resolveFailure!: (error: Error) => void
  private resolveReady!: () => void
  private rejectReady!: (error: unknown) => void
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime')
  private readonly modelHealth = this.board.claim('models')
  private readonly abort = new AbortController()
  private readonly connection: CodexConnection
  private readonly sourcePrompts = new SourcePromptSections()
  private readonly sourceTools = new Map<string, RuntimeSourceTools>()
  private readonly guards = new Set<(session: RuntimeSession, name: string) => string | undefined>()
  private readonly activityFeed = new RuntimeActivityFeed()
  private readonly backendAuthorizers = new Map<string, (trigger: Trigger, signal: AbortSignal) => Promise<void>>()
  private readonly release: () => void
  private readonly deployment: Deployment
  private readonly toolsHost: MainToolsHost & ExecutorToolsHost
  private started?: Promise<void>
  private stopping?: Promise<void>
  private closing = false
  private connected = false
  private quiet = 0
  readonly sessions: MainToolsHost['sessions'] & Pick<ResourceHost, 'promptVersion' | 'mayRead'> & { relay(id: string, text: string): void }
  constructor(readonly options: CodexHostOptions) {
    if (!isAbsolute(options.stateDir) || !isAbsolute(options.workspace) || !options.model.trim()) throw new Error('Absolute state/workspace paths and an explicit Codex model are required')
    mkdirSync(options.stateDir, { recursive: true, mode: 0o700 }); mkdirSync(options.workspace, { recursive: true })
    this.release = lockSync(options.stateDir, { stale: 30_000, onCompromised: () => { this.abort.abort(); void this.stop() } })
    this.ready = new Promise<void>((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject })
    this.failure = new Promise<Error>(resolve => { this.resolveFailure = resolve })
    void this.ready.catch(() => {})
    let opened: Store | undefined
    try {
      const host = this
      this.store = opened = new Store(join(options.stateDir, 'orchestrator.sqlite'), error => options.log?.(String(error)))
      this.executor = new RoutedExecutor(this.store, 'codex')
      const mode = this.store.get<string>('runtime:kind')
      if (mode && mode !== 'codex') throw new Error('State belongs to another runtime; use the explicit migration procedure')
      const settings = this.store.settings()
      this.validateStandalone(settings)
      if (!mode && this.store.get(KV.runtime.masterId)) throw new Error('Existing unlabelled session state needs an explicit migration')
      for (const model of [settings.eval.model, settings.executor.model]) if (model && model.provider !== 'codex') throw new Error('Persisted role models need an explicit Codex migration')
      this.store.set('runtime:kind', 'codex')
      if (!settings.eval.model || !settings.executor.model) this.store.saveSettings({ ...settings,
        eval: { ...settings.eval, model: settings.eval.model ?? { provider: 'codex', model: options.model } },
        executor: { ...settings.executor, model: settings.executor.model ?? { provider: 'codex', model: options.model } } })
      for (const model of [this.store.settings().eval.model, this.store.settings().executor.model]) if (model?.provider !== 'codex') throw new Error('Persisted role models need an explicit Codex migration')
      this.deployment = { stateDir: options.stateDir, standalone: true, repository: '', github: { cli: '', login: '', noreply: '' },
        promptMaxChars: { get: () => 100000 }, admissionContextMaxPages: { get: () => 10 }, admissionContextTimeoutMs: { get: () => 15000 } }
      this.commands = new Commands(() => this.deployment, {}, this.lifetime)
      this.effects = new Effects(this.store, this.board)
      this.sources = new SourceRegistry(() => this.store.settings(), this.board)
      const environment = (ticket?: Ticket) => ticket ? ticketEnvironment({ deployment: this.deployment, sources: this.sources,
        settings: this.store.settings(), ticket, trigger: this.store.triggers.get(ticket.origin.triggerId) })
        : environmentOf({ deployment: this.deployment, sources: this.sources, settings: this.store.settings() })
      this.prompts = new Prompts(this.store, () => 100000, () => environment(), () => false, 'standalone')
      this.masterId = this.store.get(KV.runtime.masterId) ?? `orchestrator-${key(options.stateDir)}`; this.store.set(KV.runtime.masterId, this.masterId)
      this.connection = options.connection ?? new CodexRpc({ ...options.process, cwd: options.workspace })
      this.connection.on('disconnect', error => {
        this.connected = false
        if (this.closing) return
        this.runtimeHealth.set({ state: 'error', detail: 'Codex connection lost; pending execution requires reconciliation' })
        this.modelHealth.set({ state: 'error', detail: 'Codex process is disconnected' })
        this.resolveFailure(error instanceof Error ? error : new Error('Codex disconnected'))
      })
      this.backend = new CodexSessions({ store: this.store, connection: this.connection,
        onActivity: activity => { const source = activitySource(this.store, activity); if (source) this.activityFeed.emit(source, activity) },
        sandbox: options.sandbox ?? 'workspace-write', imageInput: options.imageInput, config: options.config,
        authorize: (sessionId, requestId) => {
          if (this.paused()) throw new Error('Runtime is paused or stopping')
          const ticketId = ticketOfSession(sessionId)
          if (!ticketId) return
          const delivery = this.store.get<{ assignmentId: string }>(`runtime:codex:delivery:${requestId}`)
          const ticket = this.store.tickets.get(ticketId)
          if (!delivery || !ticket || ticket.ended || ticket.assignments.at(-1)?.id !== delivery.assignmentId) return 'cancel'
          const origin = this.store.triggers.get(ticket.origin.triggerId)
          if (origin?.meta.offline_backlog) return 'cancel'
          if (origin && !this.sources.scope(origin).listened) return 'cancel'
        },
        tools: session => this.tools(session), prompt: spec => {
          const version = this.prompts.current(), ticketId = ticketOfSession(spec.id), ticket = ticketId ? this.store.tickets.get(ticketId) : undefined
          const revisions = this.store.get(KV.sessions.prompts(spec.id)) ?? []
          if (revisions.at(-1) !== version.revision) this.store.set(KV.sessions.prompts(spec.id), [...revisions, version.revision])
          return `[Superagent prompt revision ${version.revision}]\n${this.prompts.compose(version.config, spec.role, environment(ticket))}\n${ticket ? mandateInstructions(ticket.mandate, true) : this.executor.instructions()}\n${this.sourcePrompts.render()}\n`
            + this.prompts.skills(version.config).map(([name, text]) => `Operational skill ${name}:\n${text}`).join('\n\n')
        }, onEvent: event => {
          if (event.sessionId === this.masterId) {
            if (event.type === 'failed' || event.type === 'unknown') this.modelHealth.set({ state: 'error', detail: event.error ?? 'Main session needs attention' })
            else if (event.type === 'accepted' || event.type === 'completed') this.modelHealth.set({ state: 'ready', detail: 'Main session is connected' })
          } else this.codexExecutor.event(event)
        } })
      this.sessions = {
        relay: (id, text) => this.effects.enqueue('relay', id, { text }),
        notify: (name, value, summary) => this.effects.enqueue('notice', name, { value, summary }),
        delivery: async name => { await this.effects.idle('notice'); return this.effects.pending('notice', name) || this.backend.noticePending(this.masterId, name) ? 'pending' : 'injected' },
        modelRetry: () => ({}),
        status: () => ({ revision: this.prompts.current().revision, notificationPending: this.effects.pending('notice', 'prompts') || this.backend.noticePending(this.masterId, 'prompts'),
          sessions: this.store.keys(KV.sessions.prompts).map(name => ({ sessionId: name.slice(KV.sessions.prompts.prefix.length), revision: this.store.get(name)!.at(-1)! })) }),
        promptVersion: id => { const revision = this.store.get(KV.sessions.prompts(id))?.at(-1); return revision === undefined ? this.prompts.current() : this.prompts.version(revision) },
        mayRead: (id, revision) => this.sessions.promptVersion(id).revision === revision || (this.store.get(KV.sessions.prompts(id)) ?? []).includes(revision),
      }
      this.effects.handle('relay', ({ text }, id) => this.backend.deliver(this.masterId, id, text), { ordered: true, limit: () => this.paused() ? 0 : 1 })
      // Context-only notices do not wake the model; delivery stays pending until the next accepted input.
      this.effects.handle('notice', async ({ value, summary }, id) => this.backend.notice(this.masterId, id, JSON.stringify({ notice: summary, value })), { ordered: true })
      const links: LinkHost = { store: this.store, links: new TextCache(200000), commands: this.commands, sources: this.sources, lifetime: this.lifetime }
      const link = (trigger: Trigger) => sourceLink(links, trigger)
      this.codexExecutor = new CodexExecutor({ store: this.store, get engine() { return host.engine }, effects: this.effects, sessions: this.backend,
        stateDir: options.stateDir, lifetime: this.lifetime, paused: () => this.paused(), closing: () => this.closing,
        relay: (id, text) => this.sessions.relay(id, text), sourceLink: link,
        repliedTo: (trigger, ticket) => repliedTo(links, trigger, ticket),
        replyContext: (trigger, ticket) => replyContext(links, trigger, ticket) })
      this.executor.register({ kind: 'codex', executor: this.codexExecutor, available: () => this.connected && !this.closing })
      this.assessor = new MasterAssessor({ get engine() { return host.engine }, commands: this.commands, deployment: this.deployment,
        effects: this.effects, settings: () => this.store.settings(), paused: () => this.paused(), threadContext: trigger => this.sources.threadContext(trigger),
        deliver: (id, text) => this.backend.deliver(this.masterId, id, text), candidateCard: candidate => candidateCard(links, candidate) })
      this.outbox = new Outbox({ store: this.store, effects: this.effects, sources: this.sources, commands: this.commands, paused: () => this.paused() })
      this.engine = new Engine({ repo: this.store, scope: this.sources, policy: () => settingsPolicy(this.store.settings(), this.sources),
        assessor: this.assessor, executor: this.executor, outbox: this.outbox, prepareTicket: (ticket, outcome) => this.executor.prepare(ticket, outcome),
        emit: event => {
          const notice = this.quiet ? undefined : eventNotice(event, id => this.store.tickets.get(id)); if (notice) this.sessions.notify(...notice)
          if (!this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')) {
            const followup = followupNotice(this.store, this.sources, event.data.triggerId); if (followup) this.sessions.relay(followup.id, followup.text)
          }
        } })
      this.passes = new Passes({ engine: this.engine, effects: this.effects, health: this.runtimeHealth, lifetime: this.lifetime,
        configured: () => true, closing: () => this.closing })
      this.settings = new Settings({ store: this.store, sources: this.sources, engine: this.engine, health: this.board, lifetime: this.lifetime,
        sessions: this.sessions, sourceHost: this, requestPass: () => this.passes.request(), resolveModel: async model => {
          if (model.provider !== 'codex') throw new Error('This runtime requires provider=codex')
          const catalog = await this.models(); if (!catalog.some(item => item.id === model.model || item.model === model.model)) throw new Error('Model is absent from the current Codex catalog')
        }, setup: { configured: () => true, checkAccounts: async (_block, settings) => this.validateStandalone(settings),
          validateSettings: settings => this.validateStandalone(settings), blockCommands: async blocked => { if (blocked.length) throw new Error('Standalone mode does not install command shims') },
          restart: () => { throw new Error('Restart through the operator supervisor after preserving in-flight state') } } })
      const pages = new TextCache(4000000)
      const resources: ResourceHost = { store: this.store, pages, prompts: this.prompts, commands: this.commands,
        masterId: this.masterId, promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => 20, sourceLink: link,
        repliedTo: (trigger, ticket) => repliedTo(links, trigger, ticket),
        replyContext: (trigger, ticket) => replyContext(links, trigger, ticket),
        historyContext: (trigger, ticket) => historyContext(links, trigger, ticket),
        sourceHistory: new SourceHistoryReads({ store: this.store, sources: this.sources, commands: this.commands }),
        sourceParent: new SourceParentReads({ store: this.store, sources: this.sources, commands: this.commands, pages }), runtimeResources: {
          transcript: async id => (await this.backend.turns(id)).flatMap(turn => (turn.items ?? []).flatMap(item => {
            if (item.type === 'agentMessage') return [{ type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'text', text: item.text ?? '' }] } }]
            if (item.type === 'userMessage') return [{ type: 'user/message', message: { role: 'user', content: item.content ?? [] } }]
            return []
          })),
          models: async () => ({ default: { provider: 'codex', model: options.model }, failures: [], groups: [{ id: 'codex', name: 'Codex', models: await this.models() }] }),
        } }
      this.toolsHost = { context: { logger: { warn: (_format: string, ...args: unknown[]) => options.log?.(args.map(String).join(' ')) } } as MainToolsHost['context'],
        engine: this.engine, store: this.store, prompts: this.prompts, sessions: this.sessions, settings: this.settings, assessor: this.assessor, resources, directResults: true,
        get github() { return host.context({ kind: 'github', health: ['github'] }) }, requestPass: () => this.passes.request(), sendReplies: () => this.outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
    } catch (error) { opened?.close(); this.release(); throw error }
  }
  get lifetime(): AbortSignal { return this.abort.signal }
  get health() { return this.board.all }
  private paused(): boolean { return this.closing || this.store.settings().paused }
  private validateStandalone(settings: ReturnType<typeof SettingsSchema.parse>): void {
    if (settings.sources.github?.enabled || settings.sources.feishu?.enabled || settings.executor.blockedCommands.length) throw new Error('Codex standalone mode requires GitHub/Feishu Sources off and no blocked command shims')
  }
  registerPromptSection(name: string, render: () => string): () => void { return this.sourcePrompts.register(name, render) }
  registerRuntimeTools(namespace: string, factory: RuntimeSourceTools): () => void {
    if (!/^[a-z][a-z0-9]*$/.test(namespace) || namespace === 'orchestrator' || this.sourceTools.has(namespace)) throw new Error('Invalid or duplicate Source tool namespace')
    if (this.started) throw new Error('Register Codex Source tools before starting persistent sessions')
    this.sourceTools.set(namespace, factory); return () => { this.sourceTools.delete(namespace) }
  }
  registerToolGuard(guard: (session: RuntimeSession, name: string) => string | undefined): () => void { this.guards.add(guard); return () => { this.guards.delete(guard) } }
  registerRuntimeActivity(source: string, listener: (activity: RuntimeActivity) => void): () => void { return this.activityFeed.subscribe(source, listener) }
  registerBackendAuthorizer(source: string, check: (trigger: Trigger, signal: AbortSignal) => Promise<void>): () => void {
    if (this.backendAuthorizers.has(source)) throw new Error('Backend authorizer already registered')
    this.backendAuthorizers.set(source, check); return () => { this.backendAuthorizers.delete(source) }
  }
  private runtimeTools(): Tool[] {
    return backendTools({ list: () => this.executor.list(), policy: () => this.executor.policy(),
      update: (revision, patch, requestId) => saveRoutingPolicy(this.store, revision, patch, requestId), trigger: id => this.store.triggers.get(id),
      authorize: async (trigger, _kind, signal) => {
        if (this.paused() || !this.sources.scope(trigger).listened) throw new Error('Source authorization is unavailable')
        const check = this.backendAuthorizers.get(trigger.source)
        if (!check) throw new Error('Source does not authorize backend configuration')
        await check(trigger, signal)
        assertBackendAuthorization(this.store, this.sources, trigger)
      }, attach: async (kind, _signal, reauthorize) => {
        await reauthorize()
        if (kind !== 'codex') throw new Error('This Codex-only host has no DSH connector; use a DSH primary host to connect both native runtimes')
        if (!this.connected || this.closing) throw new Error('Codex is disconnected; recover the primary host through its supervisor')
        return { connected: true, backend: kind, available: this.executor.list() }
      } })
  }
  private tools(session: RuntimeSession): Tool[] {
    const ticketId = ticketOfSession(session.id), ticket = ticketId ? this.store.tickets.get(ticketId) : undefined
    if (ticketId && !ticket) throw new Error('Unknown task session')
    const tools = ticket ? executorTools(this.toolsHost, ticket) : [...mainTools(this.toolsHost, session), ...this.runtimeTools()]
    for (const [namespace, factory] of this.sourceTools) for (const tool of factory(session, ticket)) {
      if (!tool.name.startsWith(`${namespace}_`)) throw new Error('Source tool is outside its namespace')
      tools.push(tool)
    }
    return tools.map(tool => ({ ...tool, execute: async (args, signal) => {
      for (const guard of this.guards) { const denied = guard(session, tool.name); if (denied) throw new Error(denied) }
      return tool.execute(args, signal)
    } }))
  }
  context(kind: { kind: string; health: readonly string[] }): SourceContext {
    return sourceContextOf({ store: this.store, outbox: this.outbox, engine: this.engine, commands: this.commands, sources: this.sources,
      deployment: this.deployment, ready: this.ready, configured: () => !this.closing, receive: trigger => this.passes.receive(trigger) }, kind)
  }
  async models(): Promise<{ id: string; model?: string }[]> {
    const models: { id: string; model?: string }[] = []; let cursor: string | undefined
    do { const page = await this.connection.request<{ data: typeof models; nextCursor?: string | null }>('model/list', { cursor }); models.push(...page.data); cursor = page.nextCursor ?? undefined } while (cursor)
    return models
  }
  /** Isolated startup capability probe; never routes a business message or exposes business tools. */
  async probe(prompt: string): Promise<string> {
    const result = await this.connection.request<{ thread: { id: string } }>('thread/start', { model: this.options.model,
      cwd: this.options.workspace, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never', dynamicTools: [],
      developerInstructions: 'This is a no-tool connectivity probe. Reply briefly to the supplied text. Do not call any tools.' })
    const threadId = result.thread.id
    let turnId: string | undefined, text = ''
    const wait = new Promise<string>((resolve, reject) => {
      const finish = (error?: Error) => { clearTimeout(timer); this.connection.off?.('notification', listener); this.lifetime.removeEventListener('abort', aborted); error ? reject(error) : resolve(text) }
      const aborted = () => finish(new Error('Probe interrupted'))
      const listener = (message: { method: string; params?: Record<string, any> }) => {
        if (message.params?.threadId !== threadId) return
        if (message.method === 'item/completed' && message.params.item?.type === 'agentMessage') text += message.params.item.text ?? ''
        if (message.method === 'turn/completed') {
          const turn = message.params.turn
          if (!text) text = turn.items?.filter((item: any) => item.type === 'agentMessage').map((item: any) => item.text ?? '').join('\n') ?? ''
          finish(turn.status === 'completed' ? undefined : new Error('Codex model probe failed'))
        }
      }
      const timer = setTimeout(() => { if (turnId) void this.connection.request('turn/interrupt', { threadId, turnId }).catch(() => {}); finish(new Error('Codex model probe timed out')) }, 60_000)
      this.connection.on('notification', listener); this.lifetime.addEventListener('abort', aborted, { once: true })
      void this.connection.request<{ turn: { id: string } }>('turn/start', { threadId, input: [{ type: 'text', text: prompt }] })
        .then(result => { turnId = result.turn.id }, error => finish(error))
    })
    return wait
  }
  start(): Promise<void> { return this.started ??= this.initialize() }
  private async initialize(): Promise<void> {
    try {
      if (this.connection instanceof CodexRpc) await this.connection.start()
      await this.backend.ensure({ id: this.masterId, cwd: this.options.workspace, role: 'orchestrator', model: this.store.settings().eval.model?.model })
      this.connected = true
      await this.executor.resume(); this.backend.replayEvents()
      this.passes.start(); this.effects.start(); this.runtimeHealth.set({ state: 'ready', detail: 'Codex task runtime is ready' }); this.resolveReady()
    } catch (error) { this.rejectReady(error); await this.stop(); throw error }
  }
  receive(trigger: Trigger) { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closing = true; this.abort.abort(); this.assessor?.stop()
    try {
      const passes = this.passes?.stop(); await this.backend?.stop(); await Promise.allSettled([passes, this.effects?.drain()])
    } finally { this.store?.close(); this.release() }
  }
}
