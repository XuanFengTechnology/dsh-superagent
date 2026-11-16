/** Bounded thread message window loaded for admission assessments. */
import type { Commands } from '../infra/commands.ts'
import type { ContextMessage, TriggerContext } from './kind.ts'

/** Selects recent discussion around the trigger, its parent, the topic opening and the latest corrections.
 * Gaps describe this loaded snapshot only; the full text remains available through scoped reads.
 */
export function threadWindow(messages: ContextMessage[], sourceId: string) {
  const trigger = messages.findIndex(message => message.id === sourceId)
  const anchor = trigger >= 0 ? trigger : messages.length - 1
  const parent = trigger >= 0 ? messages[trigger]?.reply_to : undefined
  const selected = messages.map((message, index) => ({ message, index }))
    .filter(({ message, index }) => index === 0 || (index >= anchor - 16 && index <= anchor + 2)
      || index >= messages.length - 4 || (parent !== undefined && message.id === parent))
  let previous = -1
  const entries = selected.map(({ message, index }) => {
    const omitted_before = index - previous - 1
    previous = index
    return { message, position: index + 1, omitted_before }
  })
  return { entries, source_found: trigger >= 0, loaded_messages: messages.length, omitted_after: messages.length - previous - 1 }
}
/**
 * Reads up to `maxPages` of a trigger's thread and builds the bounded message window around the trigger; counts describe
 * only this loaded snapshot (never unread history), and `status` reports fallback modes such as `chat_neighbours`.
 */
export async function admissionContext(context: TriggerContext, commands: Commands, maxPages: number) {
  const messages: ContextMessage[] = []
  const seen = new Set<string>()
  const cursors = new Set<string>()
  let next: string | undefined
  let status: string | undefined
  let more = true
  for (let page = 0; more && page < maxPages; page++) {
    const result = await context.read(commands, 'thread', next)
    for (const message of result.messages) if (!seen.has(message.id)) {
      seen.add(message.id); messages.push(message)
    }
    status ??= result.status
    next = result.next
    more = next !== undefined
    if (next !== undefined && cursors.has(next)) throw new Error('Thread pagination repeated a cursor; context is incomplete')
    if (next !== undefined) cursors.add(next)
    // Do not turn a Source's recent window into another eager walk of its entire history.
    if (result.initialWindow) break
  }
  return { messages, window: threadWindow(messages, context.messageId), complete: !more, next: more ? next ?? null : null,
    ...status ? { status } : {} }
}
