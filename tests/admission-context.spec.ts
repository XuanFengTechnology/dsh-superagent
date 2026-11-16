import { expect, it, vi } from 'vitest'
import { admissionContext, threadWindow } from '../src/sources/admission-context.ts'
import { Commands } from '../src/infra/commands.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import type { ContextMessage } from '../src/sources/kind.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { SettingsSchema } from '../src/policy.ts'
import { testDeployment } from './fixtures/deployment.ts'
import type { Trigger } from '../src/core/index.ts'
const message = (index: number): ContextMessage => ({ id: `om_${index}`, from: 'ou_user', at: String(index), text: `Message ${index}` })
/** The same message as a Feishu topic page lists it. */
const listed = (index: number) => ({ message_id: `om_${index}`, chat_id: 'oc_chat', content: `Message ${index}`, msg_type: 'text',
  sender: { id: 'ou_user', sender_type: 'user' }, create_time: String(index) })
it('returns recent trigger context and latest corrections with explicit gaps', () => {
  const result = threadWindow(Array.from({ length: 40 }, (_, i) => message(i)), 'om_25')
  expect(result.entries.map((item: { position: number }) => item.position)).toEqual([1, ...Array.from({ length: 19 }, (_, i) => i + 10), 37, 38, 39, 40])
  expect(result.entries[1]?.omitted_before).toBe(8)
  expect(result.omitted_after).toBe(0)
  expect(result.source_found).toBe(true)
})
it('deduplicates overlapping windows and reports an absent source without inventing neighbors', () => {
  const messages = Array.from({ length: 12 }, (_, i) => message(i))
  expect(threadWindow(messages, 'om_3').entries.map((item: { position: number }) => item.position)).toEqual([1, 2, 3, 4, 5, 6, 9, 10, 11, 12])
  expect(threadWindow(messages, 'om_absent')).toMatchObject({ source_found: false, loaded_messages: 12, omitted_after: 0 })
})
it('keeps an explicitly quoted old parent without loading every old message into the window', () => {
  const messages = Array.from({ length: 1000 }, (_, i) => message(i))
  messages[999]!.reply_to = 'om_20'
  const selected = threadWindow(messages, 'om_999').entries.map(entry => entry.message.id)
  expect(selected).toContain('om_20')
  expect(selected).toContain('om_999')
  expect(selected).not.toContain('om_500')
  expect(selected.length).toBeLessThanOrEqual(25)
})
it('does not eagerly follow the older cursor of a Source-selected initial window', async () => {
  const read = vi.fn().mockResolvedValue({ messages: [message(99)], body: {}, next: 'older:99', initialWindow: true })
  const context = { messageId: 'om_99', read, images: () => [], image: async () => {} }
  const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
  const result = await admissionContext(context, commands, 10)
  expect(read).toHaveBeenCalledTimes(1)
  expect(result).toMatchObject({ complete: false, next: 'older:99', window: { source_found: true } })
})
it('retains pagination limits and exact loaded counts rather than claiming complete history', async () => {
  const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
  const lark = vi.spyOn(commands, 'lark').mockResolvedValueOnce({ items: [{ message_id: 'om_9', chat_id: 'oc_chat', thread_id: 'omt_thread' }] })
    .mockResolvedValueOnce({ thread_id: 'omt_thread', messages: [listed(0), listed(1)], has_more: true, page_token: 'next' })
  const trigger: Trigger = { id: 'event', source: 'feishu', threads: [{ source: 'feishu', id: 'oc_chat:om_9' }], actor: { source: 'feishu', id: 'ou_user' }, human: true, text: 'Trigger', at: '', meta: { chatId: 'oc_chat', messageId: 'om_9', direct: false, mentioned: false } }
  const sources = new SourceRegistry(() => SettingsSchema.parse({ sources: { feishu: { enabled: true, config: { readPageSize: 2 } } } }))
  sources.register(feishuKind)
  const result = await admissionContext(sources.threadContext(trigger)!, commands, 1)
  expect(result).toMatchObject({ complete: false, next: 'next', window: { loaded_messages: 2, source_found: false } })
  expect(lark).toHaveBeenCalledTimes(2)
  expect(lark.mock.calls[1]![0]).toEqual(expect.arrayContaining(['--page-size', '2']))
})
it('gives a message outside a topic the five chat messages before it, and says it read the chat', async () => {
  const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
  const at = Date.parse('2026-09-11T12:00:00Z')
  const item = (n: number) => ({ message_id: `om_${n}`, chat_id: 'oc_chat', create_time: String(at + n * 1000), sender: { id: 'ou_user', sender_type: 'user' },
    body: { content: JSON.stringify({ text: `message ${n}` }) } })
  const lark = vi.spyOn(commands, 'lark').mockResolvedValueOnce({ items: [{ message_id: 'om_0', chat_id: 'oc_chat' }] })
    .mockResolvedValueOnce({ items: [0, -1, -2, -3, -4, -5].map(item), has_more: true, page_token: 'older' })
  const trigger: Trigger = { id: 'event', source: 'feishu', threads: [{ source: 'feishu', id: 'oc_chat:om_0' }], actor: { source: 'feishu', id: 'ou_user' },
    human: true, text: 'message 0', at: new Date(at).toISOString(), meta: { chatId: 'oc_chat', messageId: 'om_0', direct: false, mentioned: false } }
  const sources = new SourceRegistry(() => SettingsSchema.parse({}))
  sources.register(feishuKind)
  const result = await admissionContext(sources.threadContext(trigger)!, commands, 3)
  expect(result).toMatchObject({ status: 'chat_neighbours', complete: true, window: { source_found: true, loaded_messages: 6 } })
  expect(result.messages.map(message => message.id)).toEqual([-5, -4, -3, -2, -1, 0].map(n => `om_${n}`))
  expect(lark).toHaveBeenCalledTimes(2)
})
