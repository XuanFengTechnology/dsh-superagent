/** Stable management tools for connecting local runtimes on a current authorized request. */
import { z } from 'zod'
import { isParticipant, threadKey, type Trigger, type SourceScope } from '../core/index.ts'
import type { Store } from '../app/store.ts'
import { settingsPolicy } from '../policy.ts'
import type { Tool } from '../app/tools/tool.ts'
import { directRequest, type BackendKind, type RoutingPolicy } from './routing.ts'

export interface BackendManager {
  list(): unknown
  attach(kind: BackendKind, signal: AbortSignal, reauthorize: () => Promise<void>): Promise<unknown>
  policy(): RoutingPolicy
  update(baseRevision: number, patch: Partial<RoutingPolicy['routes']>, requestId: string): RoutingPolicy
  trigger(id: string): Trigger | undefined
  authorize(trigger: Trigger, kind: BackendKind | 'routing', signal: AbortSignal): Promise<void>
}
/** Runtime configuration needs the current explicit admission gate as well as fresh Source grants. */
export function assertBackendAuthorization(store: Store, sources: SourceScope, trigger: Trigger): void {
  const thread = trigger.threads[0] && store.threads.get(threadKey(trigger.threads[0]))
  if (!thread || store.settings().paused || !sources.scope(trigger).listened) throw new Error('Source authorization is unavailable')
  const gate = settingsPolicy(store.settings(), sources).gate(trigger, thread, store.tickets.open())
  if (!gate.admissible || gate.strength !== 'explicit') throw new Error('Backend configuration requires a currently authorized explicit request')
}
export function backendTools(host: BackendManager): Tool[] {
  return [{ name: 'runtime_backends', description: 'Inspect connected execution backends and readiness. Backend selection is internal; ordinary users receive task status and results.',
    schema: z.object({}).strict(), execute: async () => ({ backends: host.list(), policy: host.policy() }) },
  { name: 'runtime_backend_attach', description: 'On an explicit fresh authorized request to connect this machine\'s installed backend, discover it, test its existing login/model, and persist it for future routing. No package installation, credential collection or host restart. Report success only after this tool returns connected.',
    schema: z.object({ trigger_id: z.string().min(1), backend: z.enum(['dsh', 'codex']) }).strict(), execute: async (value, signal) => {
      const args = z.object({ trigger_id: z.string(), backend: z.enum(['dsh', 'codex']) }).parse(value)
      const trigger = host.trigger(args.trigger_id)
      if (!trigger || !isParticipant(trigger) || trigger.meta.offline_backlog) throw new Error('A fresh authenticated request is required')
      const text = directRequest(trigger.text ?? '')
      if (!new RegExp(`(?:接入|连接|启用|添加|connect|enable|attach|add)[^。！？!?\\n]{0,40}\\b${args.backend}\\b`, 'i').test(text)
        || /(?:不|不要|别|无需|禁止|如何|怎么)\s*(?:接入|连接|启用|添加)|\b(?:do not|don't|how to)\s+(?:connect|enable|attach|add)/i.test(text)) throw new Error('The referenced message does not request this backend connection')
      await host.authorize(trigger, args.backend, signal); signal.throwIfAborted()
      return host.attach(args.backend, signal, () => host.authorize(trigger, args.backend, signal))
    } },
  { name: 'runtime_routing_update', description: 'Change the persisted default backend for task categories on an explicit current authorized routing-policy request. Read runtime_backends first. Only future tasks change; existing sessions stay pinned. Classifications: standard includes ordinary chat; deep, image, cad, complex describe the work, not engine capability.',
    schema: z.object({ trigger_id: z.string().min(1), base_revision: z.number().int().nonnegative(), routes: z.object({
      standard: z.enum(['dsh', 'codex']).optional(), deep: z.enum(['dsh', 'codex']).optional(), image: z.enum(['dsh', 'codex']).optional(),
      cad: z.enum(['dsh', 'codex']).optional(), complex: z.enum(['dsh', 'codex']).optional(),
    }).strict() }).strict(), execute: async (value, signal) => {
      const args = value as { trigger_id: string; base_revision: number; routes: Partial<RoutingPolicy['routes']> }
      const trigger = host.trigger(args.trigger_id)
      if (!trigger || !isParticipant(trigger) || trigger.meta.offline_backlog) throw new Error('A fresh authenticated request is required')
      const text = directRequest(trigger.text ?? '')
      if (!/(?:修改|调整|设置|改成|改为|以后|今后|默认|update|change|set).{0,60}(?:路由|默认|策略|codex|dsh)|(?:路由|默认|策略).{0,60}(?:修改|调整|设置|改成|改为|update|change|set)/i.test(text)
        || /(?:不要|别|禁止)\s*(?:修改|调整|设置)|\b(?:do not|don't)\s+(?:update|change|set)/i.test(text)) throw new Error('The message does not request a routing-policy change')
      await host.authorize(trigger, 'routing', signal); signal.throwIfAborted()
      return host.update(args.base_revision, args.routes, trigger.id)
    } }]
}
