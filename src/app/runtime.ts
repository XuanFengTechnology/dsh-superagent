/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, key, reasonText, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, triggerMessage, workerSessionId, WorkerSlots, mandateInstructions } from '../executor/dsh.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, replyContext, historyContext, sourceLink, type LinkHost } from './links.ts'
import { SourceParentReads } from './source-parent.ts'
import { SourceHistoryReads } from './source-history.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { SourcePromptSections } from './source-prompt-sections.ts'
import { dshRuntimeSession } from '../runtime/dsh-session.ts'
import type { RuntimeSourceTools } from '../sources/host.ts'
import type { RuntimeActivity, RuntimeSession } from '../runtime/ports.ts'
import { activitySource, RuntimeActivityFeed } from '../runtime/activity.ts'
import { RoutedExecutor, saveRoutingPolicy } from '../runtime/routing.ts'
import { CodexWorkerBackend } from '../runtime/codex-worker-backend.ts'
import { backendTools, assertBackendAuthorization } from '../runtime/backend-tools.ts'
import type { Tool } from './tools/tool.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: RoutedExecutor
  private readonly dshExecutor: DshExecutor
  readonly codexWorkers: CodexWorkerBackend
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  readonly masterId: string
  private readonly promptSections = new SourcePromptSections()
  private readonly portableTools = new Map<string, RuntimeSourceTools>()
  private readonly portableGuards = new Set<(session: RuntimeSession, name: string) => string | undefined>()
  private readonly activityFeed = new RuntimeActivityFeed()
  private readonly backendAuthorizers = new Map<string, (trigger: Trigger, signal: AbortSignal) => Promise<void>>()
  registerPromptSection(name: string, render: () => string): () => void { return this.promptSections.register(name, render) }
  registerSessionTools(...args: Parameters<Sessions['registerSessionTools']>): () => void { return this.sessions.registerSessionTools(...args) }
  registerRuntimeTools(namespace: string, factory: RuntimeSourceTools): () => void {
    const dispose = this.sessions.registerSessionTools(namespace, (agent, ticket) => factory(dshRuntimeSession(agent), ticket))
    this.portableTools.set(namespace, factory)
    return () => { dispose(); this.portableTools.delete(namespace) }
  }
  registerBackendAuthorizer(source: string, check: (trigger: Trigger, signal: AbortSignal) => Promise<void>): () => void {
    if (this.backendAuthorizers.has(source)) throw new Error('Backend authorizer already registered')
    this.backendAuthorizers.set(source, check); return () => { this.backendAuthorizers.delete(source) }
  }
  registerToolGuard(guard: (session: RuntimeSession, name: string) => string | undefined): () => void { this.portableGuards.add(guard); return () => { this.portableGuards.delete(guard) } }
  registerRuntimeActivity(source: string, listener: (activity: RuntimeActivity) => void): () => void { return this.activityFeed.subscribe(source, listener) }
  private runtimeTools(): Tool[] {
    return backendTools({ list: () => this.executor.list(), policy: () => this.executor.policy(), update: (revision, patch, requestId) => saveRoutingPolicy(this.store, revision, patch, requestId), trigger: id => this.store.triggers.get(id),
      authorize: async (trigger, _kind, signal) => {
        if (this.paused() || !this.sources.scope(trigger).listened) throw new Error('Source authorization is unavailable')
        const check = this.backendAuthorizers.get(trigger.source)
        if (!check) throw new Error('Source does not authorize local backend connection')
        await check(trigger, signal)
        assertBackendAuthorization(this.store, this.sources, trigger)
      }, attach: async (kind, signal, reauthorize) => {
        if (kind === 'codex') await this.codexWorkers.attach(signal, reauthorize)
        else await reauthorize()
        return { connected: true, backend: kind, available: this.executor.list() }
      } })
  }
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, readonly machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      if (store.get('runtime:kind') === 'codex') throw new Error('This state belongs to a Codex primary; migrate explicitly before changing the primary host')
      const routed = this.executor = new RoutedExecutor(store, 'dsh')
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu, machine.standalone ? 'standalone' : 'repository')
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const pages = new TextCache(4_000_000)
      const resources: ResourceHost = { store, pages, prompts, commands, masterId, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link,
        repliedTo: (trigger, ticket) => repliedTo({ store, sources }, trigger, ticket),
        replyContext: (trigger, ticket) => replyContext({ store, sources }, trigger, ticket),
        historyContext: (trigger, ticket) => historyContext({ store, sources }, trigger, ticket),
        sourceHistory: new SourceHistoryReads({ store, sources, commands }),
        sourceParent: new SourceParentReads({ store, sources, commands, pages }), runtimeResources: {
          transcript: async id => {
            const ticket = store.tickets.get(id.slice('worker-'.length))
            if (!ticket || !routed.owns(ticket, 'codex')) return undefined
            return (await this.codexWorkers.turns(id)).flatMap(turn => (turn.items ?? []).flatMap(item => {
              if (item.type === 'agentMessage') return [{ type: 'assistant/message', message: { role: 'assistant', content: [{ type: 'text', text: item.text ?? '' }] } }]
              if (item.type === 'userMessage') return [{ type: 'user/message', message: { role: 'user', content: item.content ?? [] } }]
              return []
            }))
          },
        } }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterId,
        mainContextPolicy: () => ({ maxChars: machine.masterContextMaxChars?.get() ?? 0,
          keepTurns: machine.masterContextKeepTurns?.get() ?? 4, minTurns: machine.masterContextMinTurns?.get() ?? 16,
          minReductionPercent: machine.masterContextMinReductionPercent?.get() ?? 75 }),
        owns: ticket => routed.owns(ticket, 'dsh'),
        lifetime: this.lifetime, completeWorkerPrompt: machine.standalone, sourceInstructions: ticket => `${this.promptSections.render()}\n${ticket ? '' : routed.instructions()}`,
        closing: () => this.closing(), environment,
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket) : [...mainTools(this.toolHost, agent), ...this.runtimeTools()] })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      const slots = new WorkerSlots(() => [...(this.dshExecutor?.activeTickets() ?? []), ...(this.codexWorkers?.activeTickets() ?? [])], () => store.settings().executor.maxWorkers)
      this.dshExecutor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine, slots,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        owns: ticket => routed.owns(ticket, 'dsh'), repliedTo: (trigger, ticket) => repliedTo({ store, sources }, trigger, ticket),
        replyContext: (trigger, ticket) => replyContext({ store, sources }, trigger, ticket) })
      routed.register({ kind: 'dsh', executor: this.dshExecutor, available: () => !this.closing() })
      const codexHealth = board.claim('backend:codex')
      this.codexWorkers = new CodexWorkerBackend({ store, get engine() { return runtime.engine }, effects, slots, stateDir: machine.stateDir,
        onActivity: activity => { const source = activitySource(store, activity); if (source) this.activityFeed.emit(source, activity) },
        lifetime: this.lifetime, paused: () => this.paused(), closing: () => this.closing(), owns: ticket => routed.owns(ticket, 'codex'),
        sourceLink: link, repliedTo: (trigger, ticket) => repliedTo({ store, sources }, trigger, ticket),
        replyContext: (trigger, ticket) => replyContext({ store, sources }, trigger, ticket), relay: (id, text) => sessions.relay(id, text),
        allowed: id => { const ticket = store.tickets.get(id), origin = ticket && store.triggers.get(ticket.origin.triggerId); return !!origin && !origin.meta.offline_backlog && sources.scope(origin).listened },
        prompt: spec => {
          const ticket = store.tickets.get(spec.id.slice('worker-'.length))!, version = prompts.current()
          const revisions = store.get(KV.sessions.prompts(spec.id)) ?? []
          if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(spec.id), [...revisions, version.revision])
          return `${prompts.compose(version.config, 'worker', environment(ticket))}\n${mandateInstructions(ticket.mandate, true)}\n${this.promptSections.render()}\n`
            + prompts.skills(version.config).map(([name, text]) => `Operational skill ${name}:\n${text}`).join('\n')
        }, tools: session => {
          const ticket = store.tickets.get(session.id.slice('worker-'.length))!
          const result = executorTools(this.toolHost, ticket)
          for (const [namespace, factory] of this.portableTools) for (const tool of factory(session, ticket)) {
            if (!tool.name.startsWith(`${namespace}_`)) throw new Error('Source tool is outside its namespace')
            result.push(tool)
          }
          return result.map(tool => ({ ...tool, execute: async (args, signal) => {
            for (const guard of this.portableGuards) { const denied = guard(session, tool.name); if (denied) throw new Error(denied) }
            return tool.execute(args, signal)
          } }))
        }, report: (ready, detail) => codexHealth.set({ state: ready ? 'ready' : 'error', detail }) })
      routed.register({ kind: 'codex', executor: this.codexWorkers.executor, available: () => this.codexWorkers.available(), configured: () => this.codexWorkers.configured(), activeCount: () => this.codexWorkers.activeTickets().length })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(masterId, id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused() })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository)) outbox.send(message)
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger) }
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources, directResults: machine.standalone,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    this.dshExecutor.install()
    await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.dshExecutor.resume()
    this.passes.start()
    this.effects.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
    // A missing optional backend must not delay receipt or ordinary DSH conversations.
    void this.codexWorkers.restore()
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks, setup, passes } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks,
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.sessionController.modelCatalog() }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    try {
      this.assessor.stop()
      await this.codexWorkers.stop()
      const ids = [this.masterId, ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.dshExecutor.shutdown()
      this.dshExecutor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
