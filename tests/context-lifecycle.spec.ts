import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent, type PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage, freezeMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { contextChars, contextUsage, MainContextLifecycle, mainContextSnapshot, planContextEpoch } from '../src/app/context-lifecycle.ts'
import { AgentDelivery, messageId } from '../src/app/delivery.ts'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { Sessions } from '../src/app/sessions.ts'
import { Effects } from '../src/app/effects.ts'
import { Prompts } from '../src/app/prompts.ts'
import { HealthBoard } from '../src/infra/health.ts'
import type { Ticket } from '../src/core/index.ts'

const policy = { maxChars: 12_000, keepTurns: 4, minTurns: 16 }
const signal = () => new AbortController().signal
const stores: Store[] = []
const directories: string[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function fixture() {
  const session = Session.create(SessionId('main-context-test'))
  session.append('system/message', { turn: 0, step: 0, message: createSystemMessage('Stable policy prefix') }, { surfaceOp: 'append' })
  const directory = mkdtempSync(join(tmpdir(), 'dsh-main-context-')); directories.push(directory)
  const store = new Store(join(directory, 'state.sqlite')); stores.push(store)
  const ctx = new Context()
  const flush = vi.fn(async () => {})
  const read = vi.fn(async (offset: number, count: number) => ({ events: session.snapshotEvents().slice(offset, offset + count) }))
  ctx.reflect.provide('sessionPersistence', { flush, open: async () => ({ read, [Symbol.asyncDispose]: async () => {} }) })
  const inbox = { nextStep: [], nextTurn: [] }
  const steer = vi.fn(), agent = { id: session.id, session, ctx, inbox, steer, status: 'running' } as unknown as Agent
  ctx.reflect.provide('agents', new Map([[agent.id, agent]]))
  let activePolicy = { ...policy }
  const host = { context: ctx, store, masterId: session.id, policy: () => activePolicy }
  const lifecycle = new MainContextLifecycle(host)
  const turn = (number: number, options: { human?: boolean; unresolvedTool?: boolean; errored?: boolean; size?: number } = {}) => {
    session.append('turn/start', { turn: number })
    session.append('step/start', { turn: number, step: 1 })
    const input = freezeMessage({ ...createUserMessage({ content: [{ type: 'text', text: `${number}: ${'request '.repeat(options.size ?? 1000)}` }],
      source: options.human ? { kind: 'user' } : { kind: 'dsh-superagent', form: 'relay' } }), id: messageId(`request-${number}`) })
    session.append('user/message', input, { surfaceOp: 'append' })
    const callId = ToolCallId(`call-${number}`)
    session.append('assistant/message', { turn: number, step: 1, stream: [],
      usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 80 },
      message: createAssistantMessage({ source: { provider: 'test', model: 'model' }, content: [
        { type: 'text', text: `Handled ${number}` }, { type: 'tool-call', id: callId, name: 'test', arguments: '{}' }] }) }, { surfaceOp: 'append' })
    if (!options.unresolvedTool) session.append('tool/result', { turn: number, step: 1,
      message: createToolResultMessage({ callId, content: [{ type: 'text', text: `Result ${number}` }], isError: false }) }, { surfaceOp: 'append' })
    session.append('step/end', { turn: number, step: 1 })
    session.append('turn/end', { turn: number, reason: options.errored ? { kind: 'aborted', reason: { kind: 'user' } } : { kind: 'completed' } })
  }
  const history = (count = 20) => { for (let n = 1; n <= count; n++) turn(n); session.append('turn/start', { turn: count + 1 }) }
  return { session, store, ctx, flush, read, agent, steer, lifecycle, host, turn, history,
    configure: (next: typeof policy) => { activePolicy = next } }
}

describe('main context lifecycle using the native Session surface', () => {
  it('replaces only old complete turns, retaining IDs, original transcript, stable system prefix and exact recent tool pairs', async () => {
    const f = fixture(); f.history()
    const original = f.session.snapshotEvents(), messages = f.session.deriveMessages(), tail = messages.slice(-12)
    const before = contextChars(messages), head = messages[0]
    expect(await f.lifecycle.prepare(f.agent, 21, signal())).toBe(true)
    const current = f.session.deriveMessages()
    expect(current[0]).toBe(head)
    expect(current.slice(-12)).toEqual(tail)
    expect(current).toHaveLength(14)
    expect(contextChars(current)).toBeLessThan(before * .75)
    expect(f.session.snapshotEvents().slice(0, original.length)).toEqual(original)
    expect(f.session.id).toBe(f.agent.id)
    expect(f.session.surface.replaceGeneration).toBe(1)
    expect(f.store.get(KV.sessions.context(f.agent.id))?.at(-1)).toMatchObject({ state: 'rotated', epoch: 1, preservedTurns: 4, completedTurns: 20 })
    // Replay the real native log and confirm the replacement has identical model-visible semantics.
    const restored = Session.create(f.session.id, f.session.snapshotEvents())
    expect(restored.deriveMessages()).toEqual(current)
    expect(restored.snapshotEvents().slice(0, f.session.seq)).toEqual(f.session.snapshotEvents())
    const delivery = new AgentDelivery(f.ctx)
    expect(await delivery.holds(f.agent, 'request-1')).toBe(true)
    await delivery.send(f.agent, 'request-1', 'must not duplicate', 'steer', signal())
    expect(f.steer).not.toHaveBeenCalled()
  })

  it('keeps epochs append-only below the high water and honors disabling, workers, and minimum completed-turn intervals', async () => {
    const f = fixture(); f.history()
    f.configure({ ...policy, maxChars: 0 })
    expect(await f.lifecycle.prepare(f.agent, 21, signal())).toBe(false)
    expect(f.read).not.toHaveBeenCalled()
    f.configure(policy)
    expect(await f.lifecycle.prepare({ ...f.agent, id: SessionId('worker-other') } as Agent, 21, signal())).toBe(false)
    expect(await f.lifecycle.prepare(f.agent, 21, signal())).toBe(true)
    const stable = f.session.deriveMessages()
    expect(await f.lifecycle.prepare(f.agent, 21, signal())).toBe(false)
    f.session.append('turn/end', { turn: 21, reason: { kind: 'completed' } })
    f.turn(22, { size: 5000 }); f.session.append('turn/start', { turn: 23 })
    expect(await f.lifecycle.prepare(f.agent, 23, signal())).toBe(false)
    expect(f.session.deriveMessages().slice(0, stable.length)).toEqual(stable)
    expect(f.store.get(KV.sessions.context(f.agent.id))?.at(-1)?.reason).toBe('minimum_epoch_turns')
  })

  it('does not remove unknown operator preferences or incomplete/errored work', () => {
    const f = fixture()
    f.turn(1, { human: true }); for (let n = 2; n <= 20; n++) f.turn(n)
    f.session.append('turn/start', { turn: 21 })
    expect(planContextEpoch(f.session, f.session.snapshotEvents(), 21, policy, () => ({}))).toMatchObject({ reason: 'protected_history' })
    const g = fixture(); g.turn(1, { errored: true }); for (let n = 2; n <= 20; n++) g.turn(n)
    g.session.append('turn/start', { turn: 21 })
    expect(planContextEpoch(g.session, g.session.snapshotEvents(), 21, policy, () => ({}))).toMatchObject({ reason: 'protected_history' })
  })

  it('refuses a currently entered step and unresolved calls even if a broken producer marked its turn completed', () => {
    const f = fixture(); f.history()
    f.session.append('step/start', { turn: 21, step: 1 })
    expect(planContextEpoch(f.session, f.session.snapshotEvents(), 21, policy, () => ({}))).toMatchObject({ reason: 'not_new_turn' })
    const g = fixture(); g.turn(1, { unresolvedTool: true }); for (let n = 2; n <= 20; n++) g.turn(n)
    g.session.append('turn/start', { turn: 21 })
    expect(planContextEpoch(g.session, g.session.snapshotEvents(), 21, policy, () => ({}))).toMatchObject({ reason: 'unresolved_tool_calls' })
  })

  it('uses the logged epoch after restart or a failed flush instead of applying the same replacement twice', async () => {
    const f = fixture(); f.history()
    f.flush.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('disk busy'))
    await expect(f.lifecycle.prepare(f.agent, 21, signal())).rejects.toThrow('disk busy')
    expect(f.session.surface.replaceGeneration).toBe(1)
    const retry = new MainContextLifecycle(f.host)
    expect(await retry.prepare(f.agent, 21, signal())).toBe(false)
    expect(f.session.surface.replaceGeneration).toBe(1)
    f.session.append('turn/end', { turn: 21, reason: { kind: 'completed' } })
    for (let n = 22; n <= 37; n++) f.turn(n)
    f.session.append('turn/start', { turn: 38 })
    expect(await retry.prepare(f.agent, 38, signal())).toBe(true)
    expect(f.session.surface.replaceGeneration).toBe(2)
    const restored = Session.create(f.session.id, f.session.snapshotEvents())
    expect(restored.deriveMessages()).toEqual(f.session.deriveMessages())
    expect(f.store.get(KV.sessions.context(f.agent.id))?.at(-1)).toMatchObject({ epoch: 2 })
  })

  it('leaves the surface intact when canceled during history loading', async () => {
    const f = fixture(); f.history(); const abort = new AbortController()
    f.read.mockImplementationOnce(async (offset, count) => { abort.abort(); return { events: f.session.snapshotEvents().slice(offset, offset + count) } })
    await expect(f.lifecycle.prepare(f.agent, 21, abort.signal)).rejects.toThrow()
    expect(f.session.surface.replaceGeneration).toBe(0)
  })

  it('defers a concurrent log change and refuses a disposed agent before replacing anything', async () => {
    const f = fixture(); f.history()
    f.read.mockImplementationOnce(async (offset, count) => {
      const events = f.session.snapshotEvents().slice(offset, offset + count)
      f.session.append('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [] })
      return { events }
    })
    expect(await f.lifecycle.prepare(f.agent, 21, signal())).toBe(false)
    expect(f.session.surface.replaceGeneration).toBe(0)
    expect(f.store.get(KV.sessions.context(f.agent.id))?.at(-1)?.reason).toBe('history_changed')
    const g = fixture(); g.history()
    g.read.mockImplementationOnce(async (offset, count) => {
      ;(g.ctx.agents as unknown as Map<string, Agent>).clear(); return { events: g.session.snapshotEvents().slice(offset, offset + count) }
    })
    await expect(g.lifecycle.prepare(g.agent, 21, signal())).rejects.toThrow('disposed')
    expect(g.session.surface.replaceGeneration).toBe(0)
  })

  it('wires native pre-step admission without changing accepted messages or replacing a rejected step', async () => {
    const f = fixture(); f.history()
    const board = new HealthBoard(), effects = new Effects(f.store, board)
    const sessions = new Sessions({ ...f.host, mainContextPolicy: () => policy, lifetime: signal(), closing: () => false,
      effects, prompts: new Prompts(f.store, () => 100000, () => undefined, () => false, 'standalone'),
      health: board.claim('models'), environment: () => [], tools: () => [] })
    sessions.install()
    const messages = [createUserMessage({ content: [{ type: 'text', text: 'new request' }], source: { kind: 'user' } })]
    const enter = (decision: PreStepDecision) => agentEvents(f.ctx, f.agent).waterfall('agent/pre-step',
      { turn: 21, step: 1, signal: signal(), messages, modelSelection: { provider: 'fixture', model: 'router' } }, async () => decision)
    expect(await enter({ kind: 'reject' })).toEqual({ kind: 'reject' })
    expect(f.session.surface.replaceGeneration).toBe(0)
    const result = await enter({ kind: 'enter', messages })
    expect(result).toEqual({ kind: 'enter', messages, startsRequestSeries: true })
    expect(result.kind === 'enter' && result.messages).toBe(messages)
    expect(f.session.surface.replaceGeneration).toBe(1)
    sessions.dispose(); await f.ctx.fiber.dispose()
  })

  it('pages original history after replacement and preserves exact old text without exposing reasoning or replacement copies', async () => {
    const f = fixture(); f.history(); await f.lifecycle.prepare(f.agent, 21, signal())
    const tool = f.lifecycle.readTool(f.agent)
    const read = async (args: unknown) => tool.execute(tool.schema.parse(args), signal()) as Promise<Record<string, unknown>>
    const first = await read({ limit: 2, max_chars: 180 })
    expect((first.items as { preview: string }[]).map(item => item.preview).join('').length).toBeLessThanOrEqual(180)
    const firstSeq = (first.items as { seq: number }[]).at(-1)!.seq
    const next = await read({ before_seq: first.next_before_seq, limit: 2 })
    expect((next.items as { seq: number }[]).every(item => item.seq < firstSeq)).toBe(true)
    const old = f.session.snapshotEvents().find(event => event.type === 'user/message')!
    const a = await read({ event_seq: old.seq, max_chars: 1000 })
    const b = await read({ event_seq: old.seq, offset: a.next_offset, max_chars: 8000 })
    expect(JSON.parse(String(a.text) + String(b.text))).toMatchObject({ source: { kind: 'dsh-superagent' }, message: { role: 'user' } })
    const replacement = f.session.snapshotEvents().at(-1)!
    await expect(read({ event_seq: replacement.seq })).rejects.toThrow('Unknown original')
  })

  it('finds old long-message details directly after replacement, preserving the transcript and exact read offsets', async () => {
    const f = fixture()
    const old = f.session.append('user/message', createUserMessage({ content: [{ type: 'text',
      text: `${'prior discussion '.repeat(2000)}Version [A].* must wait for confirmation.` }], source: { kind: 'dsh-superagent', form: 'relay' } }), { surfaceOp: 'append' })
    f.history(); await f.lifecycle.prepare(f.agent, 21, signal())
    const original = f.session.snapshotEvents(), visible = f.session.deriveMessages()
    const tool = f.lifecycle.readTool(f.agent)
    const result = await tool.execute(tool.schema.parse({ query: 'version [a].*', max_chars: 180 }), signal()) as {
      items: { seq: number; preview: string; match_offset: number; read: { event_seq: number; offset: number } }[]; complete: boolean }
    // Filling the output budget may leave the older system marker unscanned.
    expect(typeof result.complete).toBe('boolean')
    expect(result.items).toHaveLength(1)
    const match = result.items[0]!
    expect(match.seq).toBe(old.seq)
    expect(match.preview).toContain('Version [A].* must wait')
    expect(match.match_offset).toBeGreaterThan(20000)
    const detail = await tool.execute(tool.schema.parse({ ...match.read, max_chars: 180 }), signal()) as { text: string }
    expect(detail.text).toBe(match.preview)
    expect(f.session.snapshotEvents()).toEqual(original)
    expect(f.session.deriveMessages()).toEqual(visible)
    expect(f.steer).not.toHaveBeenCalled()
    expect(tool.schema.safeParse({ query: 'version', event_seq: old.seq }).success).toBe(false)
  })

  it('bounds local search work, distinguishes incomplete empty results, and resumes without gaps or duplicate hits', async () => {
    const f = fixture()
    for (let n = 0; n < 2200; n++) f.session.append('user/message', createUserMessage({ source: { kind: 'user' },
      content: [{ type: 'text', text: n < 3 ? `Unique keyword detail ${n}` : `Ordinary message ${n}` }] }), { surfaceOp: 'append' })
    const tool = f.lifecycle.readTool(f.agent)
    const read = async (args: unknown) => tool.execute(tool.schema.parse(args), signal()) as Promise<{
      items: { seq: number; preview: string }[]; complete: boolean; next_before_seq: number | null; searched: { events: number } }>
    const first = await read({ query: 'unique keyword' })
    expect(first.items).toEqual([])
    expect(first.complete).toBe(false)
    expect(first.searched.events).toBe(2048)
    expect(f.read.mock.calls.reduce((sum, [, count]) => sum + count, 0)).toBe(2048)
    expect(first.next_before_seq).toBeGreaterThan(0)
    const second = await read({ query: 'unique keyword', before_seq: first.next_before_seq, limit: 2 })
    expect(second.items).toHaveLength(2)
    expect(second.complete).toBe(false)
    const third = await read({ query: 'unique keyword', before_seq: second.next_before_seq, limit: 2 })
    expect(third.items).toHaveLength(1)
    expect(third.complete).toBe(true)
    expect(new Set([...second.items, ...third.items].map(item => item.seq)).size).toBe(3)
    for (const query of ['', '   ', 'x'.repeat(201)]) expect(tool.schema.safeParse({ query }).success).toBe(false)
  })

  it('search excludes reasoning and replacement snapshots, honors cancellation, and stays within the owning main Session', async () => {
    const f = fixture(); f.history(); await f.lifecycle.prepare(f.agent, 21, signal())
    f.session.append('assistant/message', { turn: 21, step: 1, stream: [], message: createAssistantMessage({
      source: { provider: 'test', model: 'model' }, content: [{ type: 'reasoning', text: 'ReasoningOnlyNeedle' }, { type: 'text', text: 'Public answer' }] }) }, { surfaceOp: 'append' })
    const tool = f.lifecycle.readTool(f.agent)
    for (const query of ['ReasoningOnlyNeedle', 'main_context_epoch']) {
      expect(await tool.execute(tool.schema.parse({ query }), signal())).toMatchObject({ items: [], complete: true })
    }
    const abort = new AbortController()
    f.read.mockImplementationOnce(async (offset, count) => { abort.abort(); return { events: f.session.snapshotEvents().slice(offset, offset + count) } })
    await expect(tool.execute(tool.schema.parse({ query: 'request' }), abort.signal)).rejects.toThrow()
    const worker = f.lifecycle.readTool({ ...f.agent, id: SessionId('worker') } as Agent)
    await expect(worker.execute(worker.schema.parse({ query: 'request' }), signal())).rejects.toThrow('only available to the main Session')
  })

  it('matches quoted multiline original text at exact offsets without matching earlier recall calls or output', async () => {
    const f = fixture(), phrase = 'Needle "quoted"\n尾巴'
    const original = f.session.append('user/message', createUserMessage({ source: { kind: 'user' },
      content: [{ type: 'text', text: `${'İ older '.repeat(1000)}${phrase} ${'continuation '.repeat(100)}` }] }), { surfaceOp: 'append' })
    const own = ToolCallId('recall-call'), other = ToolCallId('business-call')
    f.session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({ source: { provider: 'test', model: 'model' }, content: [
      { type: 'tool-call', id: own, name: 'orchestrator_context_read', arguments: JSON.stringify({ query: phrase }) },
      { type: 'tool-call', id: other, name: 'read_business_note', arguments: '{}' }] }) }, { surfaceOp: 'append' })
    const recall = f.session.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({ callId: own, isError: false,
      content: [{ type: 'text', text: `Prior search output: ${phrase}` }] }) }, { surfaceOp: 'append' })
    const business = f.session.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({ callId: other, isError: false,
      content: [{ type: 'text', text: `Relevant business result: ${phrase}` }] }) }, { surfaceOp: 'append' })
    const tool = f.lifecycle.readTool(f.agent)
    const result = await tool.execute(tool.schema.parse({ query: phrase.toLowerCase() }), signal()) as {
      items: { seq: number; preview: string; read: { event_seq: number; offset: number } }[] }
    expect(result.items.map(item => item.seq)).toEqual([business.seq, original.seq])
    for (const item of result.items) {
      const exact = await tool.execute(tool.schema.parse({ ...item.read, max_chars: item.preview.length }), signal()) as { text: string }
      expect(exact.text).toBe(item.preview)
    }
    // The full log remains readable even though recall output is excluded from search.
    expect(await tool.execute(tool.schema.parse({ event_seq: recall.seq }), signal())).toMatchObject({ text: expect.stringContaining('Prior search output') })
  })

  it('marks unpaired tool results as unsearched and exposes only a bounded set of original-read examples', async () => {
    const f = fixture()
    for (let n = 0; n < 10; n++) f.session.append('tool/result', { turn: 1, step: 1,
      message: createToolResultMessage({ callId: ToolCallId(`unpaired-${n}`), isError: false, content: [{ type: 'text', text: 'unique needle' }] }) }, { surfaceOp: 'append' })
    const tool = f.lifecycle.readTool(f.agent)
    const result = await tool.execute(tool.schema.parse({ query: 'needle' }), signal()) as {
      items: unknown[]; complete: boolean; unresolved_results: { count: number; example_seqs: number[] } }
    expect(result.items).toEqual([])
    expect(result.complete).toBe(false)
    expect(result.unresolved_results.count).toBe(10)
    expect(result.unresolved_results.example_seqs).toHaveLength(3)
  })

  it('reduces model-visible history navigation on a synthetic old-detail lookup without claiming token or billing savings', async () => {
    const f = fixture()
    const original = f.session.append('user/message', createUserMessage({ source: { kind: 'dsh-superagent', form: 'relay' },
      content: [{ type: 'text', text: 'Old acceptance detail: revision-unique-42 uses the blue button.' }] }), { surfaceOp: 'append' })
    f.history(60)
    const tool = f.lifecycle.readTool(f.agent)
    const found = await tool.execute(tool.schema.parse({ query: 'revision-unique-42' }), signal()) as { items: { seq: number }[] }
    expect(found.items.map(item => item.seq)).toEqual([original.seq])
    let before: number | undefined, calls = 0, browsingChars = 0
    while (true) {
      const page = await tool.execute(tool.schema.parse({ before_seq: before }), signal()) as { items: { seq: number }[]; next_before_seq: number | null }
      calls++; browsingChars += JSON.stringify(page).length
      if (page.items.some(item => item.seq === original.seq)) break
      if (page.next_before_seq === null) throw new Error('Original detail was lost')
      before = page.next_before_seq
    }
    expect(calls).toBe(23)
    expect(JSON.stringify(found).length).toBeLessThan(browsingChars / 20)
  })
})

it('rebuilds pause and pending sends without changing receipts or treating them as requests', () => {
  const f = fixture()
  f.store.saveSettings({ ...f.store.settings(), paused: true })
  const ticket: Ticket = { id: 'ticket-1', title: 'Waiting on a user', decisionId: 'decision-1',
    mandate: { strength: 'explicit', policyVersion: '1', basis: { via: 'addressed', addressed: 'direct' }, actor: { source: 'test', id: 'user-1' }, scope: 'bounded task' },
    channels: [], assignments: [], inputs: [], undelivered: [], createdAt: '', updatedAt: '', origin: { triggerId: 'trigger-1', triggerIds: ['trigger-1'] },
    attention: { id: 'attention-1', question: 'Which document?' } }
  f.store.tickets.save(ticket)
  f.store.threads.save({ key: 'test:thread-1', ref: { source: 'test', id: 'thread-1' }, subscriptions: ['ticket-1'], correlated: [], pending: ['trigger-2'], createdAt: '', meta: {} })
  f.store.receipts.add({ id: 'reply-1', kind: 'reply', ticketId: 'ticket-1', text: 'Unsent response', channel: { source: 'test', thread: 'thread-1', address: {} } })
  const before = f.store.settings()
  const snapshot = mainContextSnapshot(f.store)
  expect(snapshot).toMatchObject({ paused: true, tickets: { total: 1, items: [{ ticket_id: 'ticket-1', state: 'person/answer', attention: { question: 'Which document?' } }] },
    pending_threads: { total: 1, items: [{ thread: 'test:thread-1', pending: 1 }] }, pending_sends: { total: 1, items: [{ id: 'reply-1', status: 'pending' }] } })
  expect(f.store.settings()).toEqual(before)
  expect(f.store.tickets.get(ticket.id)).toEqual(ticket)
  expect(f.store.replyStatus('reply-1')).toBe('pending')
  expect(JSON.stringify(snapshot)).not.toContain('Unsent response')
  // Creation order is not completion order: a long-running older ticket stopped now must remain visible.
  for (let n = 0; n < 9; n++) f.store.tickets.save({ ...ticket, id: `later-created-${n}`,
    ended: { at: '2026-01-01T00:00:00Z', by: 'human', outcome: 'stopped' } })
  f.store.tickets.save({ ...ticket, ended: { at: '2026-02-01T00:00:00Z', by: 'human', outcome: 'stopped' } })
  expect(mainContextSnapshot(f.store)).toHaveProperty('recently_ended.items.0.ticket_id', 'ticket-1')
  expect(mainContextSnapshot(f.store)).toHaveProperty('recently_ended.items.0.state', 'stopped')
})

it('keeps reported miss, hit and output usage separate and does not invent absent counters', () => {
  const f = fixture(); f.history(2)
  expect(contextUsage(f.session.snapshotEvents())).toMatchObject({ routes: [{ calls: 2,
    usage: { inputTokens: 40, cacheReadTokens: 160, outputTokens: 20 }, cacheReadReportedCalls: 2, cacheWriteReportedCalls: 0 }] })
  expect(contextUsage(f.session.snapshotEvents()).routes[0]!.usage.cacheWriteTokens).toBeUndefined()
  expect(contextUsage(f.session.snapshotEvents(), Number.MAX_SAFE_INTEGER)).toEqual({ routes: [], unreportedCalls: 0, unreportedAttempts: 0 })
})
