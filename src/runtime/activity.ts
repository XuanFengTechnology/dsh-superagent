import type { RuntimeActivity } from './ports.ts'
import type { Store } from '../app/store.ts'

/** Best-effort in-process feed; no subscriber can affect execution. */
export class RuntimeActivityFeed {
  private readonly listeners = new Set<{ source: string; listener: (activity: RuntimeActivity) => void }>()
  subscribe(source: string, listener: (activity: RuntimeActivity) => void): () => void {
    if (!/^[a-z][a-z0-9_-]*$/.test(source)) throw new Error('Invalid activity Source')
    const entry = { source, listener }; this.listeners.add(entry)
    return () => { this.listeners.delete(entry) }
  }
  emit(source: string, activity: RuntimeActivity): void {
    for (const entry of this.listeners) if (entry.source === source) try { entry.listener(activity) } catch { /* progress is optional */ }
  }
}

/** Resolve the exact accepted ticket input; never expose another Source's activity. */
export function activitySource(store: Pick<Store, 'tickets' | 'triggers'>, activity: RuntimeActivity): string | undefined {
  if (!activity.sessionId.startsWith('worker-')) return undefined
  const id = activity.sessionId.slice(7), ticket = store.tickets.get(id)
  if (!ticket) return undefined
  const request = activity.requestId
  const assignment = request === `assignment:${id}` || ticket.assignments.some(a => request === `assignment:${id}:${a.id}`)
  const input = ticket.inputs.find(input => input.id === request)
  const triggerId = assignment ? ticket.origin.triggerId : input?.kind === 'trigger' ? input.triggerId : undefined
  return triggerId ? store.triggers.get(triggerId)?.source : undefined
}
