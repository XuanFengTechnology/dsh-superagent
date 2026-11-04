/** Optional Codex workers share their owning host's Engine, state, Sources and outbox. */
import { CodexSessions, CodexReasoningEffort } from './codex-sessions.ts'
import { CodexExecutor, type CodexExecutorHost } from './codex-executor.ts'
import { connectCodex, type BackendCodexConfig } from './remote-codex.ts'
import type { RuntimeSession, SessionSpec } from './ports.ts'
import type { Tool } from '../app/tools/tool.ts'
import { z } from 'zod'

/** External operator deployment policy; chat backend-attachment tools cannot set these options. */
export const CodexWorkerOptions = z.object({
  sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']).default('workspace-write'),
  imageInput: z.boolean().default(false),
  reasoningEffort: CodexReasoningEffort.optional(),
}).strict()
import { ticketOfSession } from '../executor/dsh.ts'

export interface CodexWorkerHost extends Omit<CodexExecutorHost, 'sessions' | 'model' | 'routed'> {
  prompt(spec: SessionSpec): string
  tools(session: RuntimeSession): Tool[]
  allowed(ticketId: string): boolean
  report(ready: boolean, detail: string): void
}
/** Starts a verified local app-server lazily and retains pinned worker histories across reconnects. */
export class CodexWorkerBackend {
  readonly executor: CodexExecutor
  private sessions?: CodexSessions
  private config?: BackendCodexConfig
  private connecting?: Promise<void>
  private online = false
  constructor(private readonly host: CodexWorkerHost,
    private readonly connect: typeof connectCodex = connectCodex) {
    const backend = this
    this.executor = new CodexExecutor({ ...host, get engine() { return host.engine },
      get sessions() { if (!backend.sessions) throw new Error('Codex is not connected'); return backend.sessions },
      model: () => backend.config!.model, routed: true, paused: () => host.paused() || !backend.online })
  }
  available(): boolean { return this.online }
  activeTickets(): string[] { return this.sessions ? this.executor.activeTickets() : [] }
  configured(): boolean { return !!this.host.store.get('runtime:backends:codex') }
  info() { return { kind: 'codex', connected: this.online, configured: this.configured(), ...(this.config ? { model: this.config.model } : {}) } }
  async attach(signal?: AbortSignal, reauthorize?: () => Promise<void>): Promise<void> {
    if (this.connecting) await this.connecting
    signal?.throwIfAborted()
    await reauthorize?.()
    if (this.online) return
    const lifetime = signal ? AbortSignal.any([signal, this.host.lifetime]) : this.host.lifetime
    await (this.connecting ??= this.open(lifetime, reauthorize).finally(() => { this.connecting = undefined }))
  }
  private async open(signal?: AbortSignal, reauthorize?: () => Promise<void>): Promise<void> {
    if (this.host.closing()) throw new Error('Host is stopping')
    if (this.sessions) await this.sessions.stop()
    const { rpc, config, remote } = await this.connect(this.host.stateDir, this.host.store.get<BackendCodexConfig>('runtime:backends:codex'), signal)
    try {
      await reauthorize?.()
      signal?.throwIfAborted(); if (this.host.closing()) throw new Error('Host stopped during backend connection')
      this.config = config
      const workerOptions = CodexWorkerOptions.parse(this.host.store.get('runtime:codex:worker-options') ?? {})
      this.sessions = new CodexSessions({ store: this.host.store, connection: rpc, ...workerOptions, remote,
        prompt: spec => this.host.prompt(spec), tools: session => this.host.tools(session),
        authorize: (sessionId, requestId) => {
          if (this.host.closing() || this.host.paused()) throw new Error('Host paused or stopping')
          const ticketId = ticketOfSession(sessionId), ticket = ticketId && this.host.store.tickets.get(ticketId)
          const delivery = this.host.store.get<{ assignmentId: string }>(`runtime:codex:delivery:${requestId}`)
          if (!ticket || ticket.ended || !delivery || ticket.assignments.at(-1)?.id !== delivery.assignmentId || this.host.owns && !this.host.owns(ticket) || !this.host.allowed(ticket.id)) return 'cancel'
        }, onEvent: event => this.executor.event(event) })
      rpc.on('disconnect', () => { this.online = false; this.host.report(false, 'Codex disconnected; pinned tasks await recovery') })
      // Persist only verified non-secret selection; a restart reloads it without asking the user again.
      this.host.store.set('runtime:backends:codex', config)
      this.online = true
      await this.executor.resume(); this.sessions.replayEvents()
      this.host.report(true, 'Codex backend connected'); this.host.effects.kick()
    } catch (error) { this.online = false; await rpc.stop(); this.host.report(false, 'Codex connection failed'); throw error }
  }
  async restore(): Promise<void> {
    if (this.configured()) await this.attach(this.host.lifetime).catch(() => { this.host.report(false, 'Configured Codex is unavailable; ordinary DSH work remains available') })
  }
  async stop(): Promise<void> { this.online = false; await this.connecting?.catch(() => {}); await this.sessions?.stop() }
  async turns(sessionId: string) { if (!this.sessions) throw new Error('Codex is not connected'); return this.sessions.turns(sessionId) }
}
