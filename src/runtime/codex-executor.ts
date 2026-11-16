/** Codex assignment adapter; authorization, routing, reporting and replies remain in Engine. */
import { mkdir, stat } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname } from 'node:path'
import { latestAssignment, latestReport, liveTicket, runningAssignment, waitsForPerson, type Assignment, type AssessmentOutcome,
  type EngineForExecutor, type Executor, type Ticket, type Trigger } from '../core/index.ts'
import { ticketExecution, workerSessionId, ticketOfSession, triggerMessage, inputMessage, batchOf, batchLine, WorkerSlots } from '../executor/dsh.ts'
import { resultRelay } from '../app/notices.ts'
import { Later, type Effects } from '../app/effects.ts'
import type { Store } from '../app/store.ts'
import type { CodexSessions } from './codex-sessions.ts'
import type { RuntimeEvent } from './ports.ts'

const exec = promisify(execFile)
interface Delivery { ticketId: string; assignmentId: string; inputId?: string }
export interface CodexExecutorHost {
  store: Store
  engine: EngineForExecutor
  effects: Effects
  sessions: CodexSessions
  stateDir: string
  lifetime: AbortSignal
  paused(): boolean
  closing(): boolean
  owns?(ticket: Ticket): boolean
  slots?: WorkerSlots
  model?(): string
  /** Separate queues when another executor shares this Store/Effects instance. */
  routed?: boolean
  relay(id: string, text: string): void
  sourceLink(trigger: Trigger): Promise<{ source_url?: string; source_url_read?: string }>
  /** Stored reply parent after applying the ticket's current read scope, if the Source can resolve it. */
  repliedTo?(trigger: Trigger, ticket?: Ticket): Trigger | undefined
  /** On-demand Source parent read when the original has not been retained in the trigger store. */
  replyContext?(trigger: Trigger, ticket?: Ticket): string | undefined
}
const deliveryKey = (requestId: string) => `runtime:codex:delivery:${requestId}`
/** Executes durable assignments on independent Codex sessions through the shared Engine ports. */
export class CodexExecutor implements Executor {
  private readonly slots: WorkerSlots
  constructor(private readonly host: CodexExecutorHost) {
    this.slots = host.slots ?? new WorkerSlots(() => this.activeTickets(),
      () => host.store.settings().executor.maxWorkers)
    host.effects.handle(host.routed ? 'codexLaunch' : 'launch', payload => this.launch(payload.ticketId, payload.assignmentId), { limit: () => host.paused() ? 0 : this.slots.launches() })
    host.effects.handle(host.routed ? 'codexDelivery' : 'delivery', payload => this.deliverQueued(payload.ticketId), { limit: () => host.paused() ? 0 : 4, quiet: true })
  }
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket {
    return { ...ticket, execution: ticketExecution(ticket, outcome, this.host.store.settings(), this.host.stateDir) }
  }
  start(ticket: Ticket, assignment: Assignment): void { this.host.effects.enqueue(this.host.routed ? 'codexLaunch' : 'launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id }) }
  deliver(ticket: Ticket, _assignment: Assignment): void { this.host.effects.enqueue(this.host.routed ? 'codexDelivery' : 'delivery', ticket.id, { ticketId: ticket.id }) }
  private current(ticketId: string, assignmentId: string): Ticket | undefined {
    const ticket = this.host.store.tickets.get(ticketId)
    return ticket && (!this.host.owns || this.host.owns(ticket)) && liveTicket(ticket) && latestAssignment(ticket)?.id === assignmentId ? ticket : undefined
  }
  private authorized(ticketId: string, assignmentId: string): void {
    if (this.host.closing() || this.host.paused()) throw new Later('Runtime is stopping or paused')
    if (!this.current(ticketId, assignmentId)) throw new Error('Task ended or assignment changed before delivery')
  }
  private async ensure(ticket: Ticket): Promise<void> {
    await this.host.sessions.ensure({ id: workerSessionId(ticket.id), cwd: ticket.execution!.directory, role: 'worker',
      model: this.host.model?.() ?? this.host.store.settings().executor.model?.model })
  }
  private async prepareDirectory(ticket: Ticket): Promise<void> {
    const directory = ticket.execution!.directory
    const key = `runtime:codex:prepare:${ticket.id}`
    const preparation = this.host.store.get<{ state: string }>(key)
    if (preparation && preparation.state !== 'done') throw new Error('Workspace preparation outcome is unknown; inspect it before retry')
    if (await stat(directory).then(info => info.isDirectory(), () => false)) return
    await mkdir(dirname(directory), { recursive: true })
    const command = this.host.store.settings().executor.prepare.trim()
    if (command) {
      // Journal preparation as well: a crash may leave partial external changes even without a directory.
      if (preparation) throw new Error('Previously prepared workspace is missing; inspect it before retry')
      this.host.store.set(key, { state: 'running' })
      const shell = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh'
      const args = process.platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-Command', command] : ['-c', command]
      await exec(shell, args, { cwd: dirname(directory), windowsHide: true, timeout: 600_000, signal: this.host.lifetime,
        env: { ...process.env, DSH_SUPERAGENT_DIR: directory, DSH_SUPERAGENT_NAME: ticket.execution!.name, DSH_SUPERAGENT_TICKET: ticket.id } })
      this.host.store.set(key, { state: 'done' })
    }
    await mkdir(directory, { recursive: true })
  }
  private async launch(ticketId: string, assignmentId: string): Promise<void> {
    const ticket = this.current(ticketId, assignmentId)
    if (!ticket || latestAssignment(ticket)?.state !== 'pending') return
    this.slots.reserve(ticketId, 'launch')
    try {
      this.authorized(ticketId, assignmentId)
      await this.prepareDirectory(ticket); await this.ensure(ticket)
      this.authorized(ticketId, assignmentId)
      const source = this.host.store.triggers.get(ticket.origin.triggerId)
      const text = JSON.stringify({ ticket_id: ticket.id, title: ticket.title, assignment: ticket.execution?.assignment,
        trigger: source ? triggerMessage(source, await this.host.sourceLink(source), undefined,
          this.host.repliedTo?.(source, ticket), this.host.replyContext?.(source, ticket)) : undefined,
        batch: batchOf(this.host, ticket).map(batchLine),
        ...(ticket.assignments.length > 1 ? { continuation: 'Inspect existing artifacts and delivery receipts, continue this task, and do not repeat completed side effects.' } : {}) })
      const requestId = `assignment:${ticket.id}:${assignmentId}`
      this.host.store.set(deliveryKey(requestId), { ticketId, assignmentId })
      await this.host.sessions.deliver(workerSessionId(ticketId), requestId, text, () => this.authorized(ticketId, assignmentId))
    } catch (error) {
      if (this.host.closing() || error instanceof Later) throw error
      if (this.current(ticketId, assignmentId)) this.failed(ticketId, error)
    } finally { this.slots.free(ticketId) }
  }
  private async deliverQueued(ticketId: string): Promise<void> {
    for (;;) {
      const ticket = this.host.store.tickets.get(ticketId), assignment = ticket && runningAssignment(ticket)
      const id = ticket?.undelivered[0]
      if (!ticket || !liveTicket(ticket) || !assignment || id === undefined) return
      const input = ticket.inputs.find(input => input.id === id)
      if (!input) return
      this.slots.reserve(ticketId, 'person')
      try {
        this.authorized(ticketId, assignment.id); await this.ensure(ticket)
        const trigger = input.kind === 'trigger' ? this.host.store.triggers.get(input.triggerId) : undefined
        // A queued parent input is not proof that the model has seen it. Keep the bounded reference on every reply.
        const text = inputMessage(input, trigger ? triggerMessage(trigger, await this.host.sourceLink(trigger),
          input.kind === 'trigger' ? input.note : undefined, this.host.repliedTo?.(trigger, ticket), this.host.replyContext?.(trigger, ticket)) : undefined)
        if (text === undefined) { this.host.engine.inputsDelivered(ticketId, assignment.id, [id]); continue }
        this.host.store.set(deliveryKey(id), { ticketId, assignmentId: assignment.id, inputId: id })
        await this.host.sessions.deliver(workerSessionId(ticketId), id, text, () => this.authorized(ticketId, assignment.id))
        this.host.engine.inputsDelivered(ticketId, assignment.id, [id])
      } catch (error) {
        if (!this.host.closing() && this.current(ticketId, assignment.id)) this.host.engine.deliveryFailed(ticketId, assignment.id, String(error))
        throw error
      } finally { this.slots.free(ticketId) }
    }
  }
  /** Called only for native facts, including reconciled persisted turns, never a process exit alone. */
  event(event: RuntimeEvent): void {
    const delivery = this.host.store.get<Delivery>(deliveryKey(event.requestId))
    if (!delivery || !this.current(delivery.ticketId, delivery.assignmentId)) return
    const { ticketId, assignmentId, inputId } = delivery
    if (event.type === 'accepted') {
      if (inputId) this.host.engine.inputsDelivered(ticketId, assignmentId, [inputId])
      else this.host.engine.assignmentStarted(ticketId, assignmentId)
      return
    }
    if (event.type === 'unknown') { this.host.engine.deliveryFailed(ticketId, assignmentId, event.error ?? 'Runtime outcome is unknown'); return }
    if (inputId) this.host.engine.inputsRead(ticketId, [inputId])
    this.host.engine.turnEnded(ticketId, assignmentId)
    const ticket = this.current(ticketId, assignmentId)
    if (!ticket || waitsForPerson(ticket)) return
    if (event.type === 'failed') { this.failed(ticketId, event.error ?? 'Codex turn failed'); return }
    if (event.type === 'interrupted') {
      if (!this.host.closing()) this.host.engine.assignmentInterrupted(ticketId, assignmentId)
      return
    }
    const report = latestReport(ticket)
    if (report?.state === 'ready' || ticket.attention) return
    if (event.artifacts?.length) {
      const requestId = `artifacts:${ticketId}:${event.turnId}`
      this.host.store.set(deliveryKey(requestId), { ticketId, assignmentId })
      void this.host.sessions.deliver(workerSessionId(ticketId), requestId, JSON.stringify({
        instruction: 'These native outputs are already generated and verified in your workspace. Do not regenerate them. Complete the existing task report and authorized delivery using these files; report any real remaining blocker.',
        artifacts: event.artifacts,
      }), () => this.authorized(ticketId, assignmentId)).catch(error => {
        if (!this.host.closing() && this.current(ticketId, assignmentId)) this.host.engine.deliveryFailed(ticketId, assignmentId, String(error))
      })
      return
    }
    const summary = event.text || report?.summary || 'Worker ended without a task result; request its status before claiming completion.'
    const updated = this.host.engine.report(ticketId, { state: 'waiting', summary })
    const relay = resultRelay(updated, 'waiting', summary); this.host.relay(relay.id, relay.text)
  }
  private failed(ticketId: string, error: unknown): void {
    const updated = this.host.engine.report(ticketId, { state: 'failed', summary: String(error).slice(0, 2000) })
    const relay = resultRelay(updated, 'failed', latestReport(updated)?.summary ?? 'Worker failed'); this.host.relay(relay.id, relay.text)
  }
  stop(ticket: Ticket, _assignment: Assignment, _reason: string): void {
    // A ready report is itself a tool call: let its response settle before cancelling the turn.
    this.host.store.afterCommit(() => { setTimeout(() => { void this.host.sessions.interrupt(workerSessionId(ticket.id)).catch(() => {}) }, 0) })
  }
  async resume(): Promise<void> {
    for (const ticket of this.host.store.tickets.open()) {
      if (this.host.owns && !this.host.owns(ticket)) continue
      const assignment = latestAssignment(ticket)
      if (!assignment) continue
      if (assignment.state === 'running') {
        await this.ensure(ticket)
        if (this.host.sessions.status(workerSessionId(ticket.id)) === 'idle' && this.current(ticket.id, assignment.id) && !waitsForPerson(ticket)) this.host.engine.assignmentInterrupted(ticket.id, assignment.id)
      } else if (assignment.state === 'pending' && !waitsForPerson(ticket)) this.start(ticket, assignment)
    }
  }
  activeTickets(): string[] { return this.host.store.tickets.open().filter(ticket => (!this.host.owns || this.host.owns(ticket)) && this.host.sessions.status(workerSessionId(ticket.id)) !== 'idle').map(ticket => ticket.id) }
  activeCount(): number { return this.activeTickets().length }
}
