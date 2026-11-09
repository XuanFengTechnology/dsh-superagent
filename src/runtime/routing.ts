/** One employee owns routing; native runtimes own only execution sessions. */
import type { Assignment, AssessmentOutcome, Executor, Ticket } from '../core/index.ts'
import type { Store } from '../app/store.ts'

export type BackendKind = 'dsh' | 'codex'
export type WorkKind = 'standard' | 'deep' | 'image' | 'cad' | 'complex'
export interface RoutingHint { backend?: BackendKind; workKind?: WorkKind }
export interface RoutingPolicy { revision: number; routes: Record<WorkKind, BackendKind>; fallbacks?: Partial<Record<BackendKind, BackendKind>> }
export const DEFAULT_ROUTES: RoutingPolicy['routes'] = { standard: 'dsh', deep: 'codex', image: 'codex', cad: 'codex', complex: 'codex' }
const POLICY_KEY = 'runtime:routing-policy'
/** Reads validated operator policy; defaults are a starting configuration, not routing code. */
export function routingPolicy(store: Pick<Store, 'get'>): RoutingPolicy {
  return store.get<RoutingPolicy>(POLICY_KEY) ?? { revision: 0, routes: { ...DEFAULT_ROUTES } }
}
/** Updates future task routing with optimistic concurrency, preserving existing task bindings. */
export function saveRoutingPolicy(store: Pick<Store, 'get' | 'set' | 'atomic'>, baseRevision: number, patch: Partial<RoutingPolicy['routes']>, requestId?: string): RoutingPolicy {
  return store.atomic(() => {
    const fingerprint = JSON.stringify(Object.entries(patch).sort(([a], [b]) => a.localeCompare(b)))
    const receiptKey = requestId && `runtime:routing-change:${requestId}`
    const receipt = receiptKey ? store.get<{ fingerprint: string; result: RoutingPolicy }>(receiptKey) : undefined
    if (receipt) {
      if (receipt.fingerprint !== fingerprint) throw new Error('This routing request was already applied with different values; obtain a new request')
      return receipt.result
    }
    const current = routingPolicy(store)
    if (baseRevision !== current.revision) throw new Error('Routing policy changed; read it again before updating')
    if (!Object.keys(patch).length || Object.entries(patch).some(([kind, backend]) => !(kind in DEFAULT_ROUTES) || !['dsh', 'codex'].includes(backend!))) throw new Error('Invalid routing policy')
    const next = { ...current, revision: current.revision + 1, routes: { ...current.routes, ...patch } }
    store.set(POLICY_KEY, next)
    if (receiptKey) store.set(receiptKey, { fingerprint, result: next })
    return next
  })
}
export interface RoutedBackend {
  kind: BackendKind
  executor: Executor & { prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket; resume(): void | Promise<void>; activeCount(): number }
  available(): boolean
  configured?(): boolean
  /** Counts known live work even when an optional backend is disconnected. */
  activeCount?(): number
}

/** Only direct text is considered; quotations/code are data, not routing instructions. */
export function directRequest(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)/g, '').replace(/^\s*>.*$/gm, '')
    .replace(/[“「『][\s\S]*?[”」』]/g, '').replace(/"[^"\n]*"/g, '').replace(/`[^`\n]*`/g, '')
}
export function requestedBackend(text: string): BackendKind | undefined {
  const request = directRequest(text)
  const matches = [...request.matchAll(/(?:交给|交由|转给|转交给|让|使用|用|请|路由(?:给|到))\s*(?:(?:本机|本地)的?\s*)?(codex|dsh)\b|\b(?:use|route\s+(?:this\s+)?(?:task\s+)?to|assign\s+(?:this\s+)?(?:task\s+)?to)\s+(codex|dsh)\b|\b(codex|dsh)\s*(?:来(?:做|处理|执行|完成)|帮我|负责(?:做|处理|执行|完成))/gi)]
    .filter(match => !/(?:不|不要|不用|别|无需|不能|不想|不是|能否|是否(?:可以)?|如何|怎么|为什么(?:要)?|not|don't|can i|should i|how to)\s*$/i.test(request.slice(Math.max(0, match.index! - 20), match.index)))
  return matches.at(-1)?.slice(1).find(Boolean)?.toLowerCase() as BackendKind | undefined
}
export function requestedWork(text: string): WorkKind {
  const request = directRequest(text)
  if (/(?:什么是|什么叫|是什么意思|解释一下.{0,20}(?:概念|含义))/i.test(request)) return 'standard'
  if (/(?:机械(?:图|设计|制图)|工程(?:图|制图)|三维建模|三维模型|实体建模|装配图|零件图|\b(?:CAD|FreeCAD|STEP|FCStd)\b)/i.test(request)) return 'cad'
  if (/(?:生图|生成.{0,12}(?:图片|图像|插画|海报|绘本)|画(?:一|个|张|幅)|重绘|图生图|\b(?:generate|create|draw)\b.{0,35}\b(?:image|illustration|picture|poster)\b)/i.test(request)) return 'image'
  if (/(?:深度(?:分析|研究|思考|对话)|深入(?:分析|研究|推理)|复杂(?:任务|问题|设计)|\bdeep (?:research|analysis|reasoning)\b)/i.test(request)) return 'deep'
  return 'standard'
}
export const ROUTING_POLICY = `Act as one employee; keep backend names internal unless relevant to an explicit request. Set work_kind using the editable current routes below, not assumed permanent model capabilities. Honor explicit backend choices; never claim unavailable execution. Only an operator-configured fallback may replace an unavailable preferred backend for a NEW unbound task, including an explicit preference; a task requiring exclusively one backend must wait for it. Fallback does not guarantee image/CAD capability: verify available tools and report real limitations. One configured backend handles all supported work. Answer chat here only when primary matches standard or is the sole backend; otherwise route it as standard work (the router applies configured fallback). Keep existing tasks/follow-ups pinned; never replay running/unknown work to switch engines. Acknowledge promptly, deliver verified results via shared replies/attachments. Only explicit authorized requests permit runtime_backend_attach or runtime_routing_update (read current revision first). Verify connections; do not install packages, acquire credentials, expand permissions, restart the supervisor or alter identity/role/source authority.`

/** Persists a task's selected backend and delegates its lifecycle without copying business rules. */
export class RoutedExecutor implements Executor {
  private readonly backends = new Map<BackendKind, RoutedBackend>()
  constructor(private readonly store: Pick<Store, 'triggers' | 'get'>, readonly primary: BackendKind) {}
  register(backend: RoutedBackend): void {
    if (this.backends.has(backend.kind)) throw new Error('Backend is already registered')
    this.backends.set(backend.kind, backend)
  }
  list(): { kind: BackendKind; available: boolean; configured: boolean }[] { return [...this.backends.values()].map(backend => ({ kind: backend.kind, available: backend.available(), configured: backend.configured?.() ?? true })) }
  policy(): RoutingPolicy { return routingPolicy(this.store) }
  instructions(): string { return `## Authenticated source policy: runtime-routing\n${ROUTING_POLICY}\nPrimary: ${this.primary}\nBackends: ${JSON.stringify(this.list())}\nCurrent routing policy: ${JSON.stringify(this.policy())}` }
  owns(ticket: Ticket, backend: BackendKind): boolean { return (ticket.execution?.backend ?? this.primary) === backend }
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket {
    const origin = this.store.triggers.get(ticket.origin.triggerId)
    const direct = requestedBackend(origin?.text ?? '')
    if (outcome.backend && outcome.backend !== direct) throw new Error('An explicit backend field requires the matching direct user request')
    const choice = direct
    const inferred = requestedWork(origin?.text ?? '')
    const workKind = ticket.execution?.workKind ?? outcome.workKind ?? inferred
    const kinds = [...this.backends.values()].filter(backend => backend.configured?.() ?? true).map(backend => backend.kind)
    // Operator-authorized fallback is only considered before any execution binding exists.
    const pinned = ticket.execution && (ticket.execution.backend ?? this.primary)
    let selected = pinned ?? choice ?? (kinds.length === 1 ? kinds[0]! : this.policy().routes[workKind])
    let backend = this.backends.get(selected)
    let fallbackFrom = ticket.execution?.fallbackFrom
    const exclusive = choice && /(?:只能|仅(?:限)?|只允许|必须|不得.{0,12}(?:换|切换)|only|exclusively|must)/i.test(directRequest(origin?.text ?? ''))
    if (!pinned && !exclusive && (!backend?.available() || !(backend.configured?.() ?? true))) {
      const fallback = this.policy().fallbacks?.[selected], candidate = fallback && this.backends.get(fallback)
      if (candidate && candidate.available() && (candidate.configured?.() ?? true)) { fallbackFrom = selected; selected = candidate.kind; backend = candidate }
    }
    if (!backend?.available() || !(backend.configured?.() ?? true)) throw new Error(`Requested backend ${selected} is not connected/ready; connect or recover it before accepting this task`)
    const prepared = backend.executor.prepare(ticket, outcome)
    return { ...prepared, execution: { ...prepared.execution!, backend: selected, workKind, ...(fallbackFrom ? { fallbackFrom } : {}) } }
  }
  private target(ticket: Ticket): RoutedBackend {
    const backend = this.backends.get(ticket.execution?.backend ?? this.primary)
    if (!backend) throw new Error('Pinned task backend is not connected; recover it without replaying on another engine')
    return backend
  }
  start(ticket: Ticket, assignment: Assignment): void { this.target(ticket).executor.start(ticket, assignment) }
  deliver(ticket: Ticket, assignment: Assignment): void { this.target(ticket).executor.deliver(ticket, assignment) }
  stop(ticket: Ticket, assignment: Assignment, reason: string): void { this.target(ticket).executor.stop(ticket, assignment, reason) }
  async resume(): Promise<void> { for (const backend of this.backends.values()) if (backend.available()) await backend.executor.resume() }
  activeCount(): number { return [...this.backends.values()].reduce((sum, backend) => sum + (backend.activeCount?.() ?? backend.executor.activeCount()), 0) }
}
