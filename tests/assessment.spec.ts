/** Main-session assessor per-eval state and context loading. */
import { expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { AssessmentSchema, EvalReadSchema, MasterAssessor, type AssessorHost } from '../src/app/assessment.ts'
import { mainAdmissionPolicy } from '../src/app/context.ts'
import { Engine, MemoryRepositories, type Executor, type Policy, type Trigger } from '../src/core/index.ts'
import type { Commands } from '../src/infra/commands.ts'
import { SettingsSchema } from '../src/policy.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { deferred } from './fixtures/async.ts'
import { githubKind } from '../src/sources/github.ts'
import { SourceRegistry } from '../src/sources/registry.ts'

/** Assessor fixture backed by in-memory repositories and fake GitHub Issue and file reads. */
function setup(strength: 'explicit' | 'inferred' = 'inferred', bodies = Array.from({ length: 5 }, (_, i) => `comment ${i}`),
  threadContext?: AssessorHost['threadContext']) {
  const comments = bodies.map((body, i) => ({ id: i, html_url: `https://github.com/acme/widgets/issues/1#c${i}`,
    user: { login: 'bob' }, created_at: '2026-09-09T00:00:00Z', body }))
  const gate = { issue: undefined as Promise<void> | undefined }
  const commands = {
    repository: 'acme/widgets', deployment: testDeployment(),
    withSignal() { return commands },
    gh: vi.fn(async (args: string[]) => {
      await gate.issue
      const number = Number(/issues\/(\d+)/.exec(args[1]!)?.[1])
      return args[1]!.includes('/comments') ? comments : { id: 100 + number, number, state: 'open',
        html_url: `https://github.com/acme/widgets/issues/${number}`,
        user: { login: 'bob' }, created_at: '2026-09-09T00:00:00Z', title: 'Issue', body: 'body' }
    }),
    run: vi.fn(async () => 'export const value = 1\n'),
    // A string first argument is a raw file path; otherwise validate the fake gh response against the schema.
    api: vi.fn(async (schema: unknown, ...rest: string[]) => typeof schema === 'string' ? 'export const value = 1\n'
      : (schema as { parse(value: unknown): unknown }).parse(await (commands as unknown as { gh(args: string[]): Promise<unknown> }).gh(['api', rest[0]!]))),
  } as unknown as Commands
  const repo = new MemoryRepositories()
  const sources = new SourceRegistry(() => SettingsSchema.parse({}))
  sources.register(githubKind)
  let engine!: Engine
  const host: AssessorHost = {
    get engine() { return engine }, commands, deployment: testDeployment(), settings: () => SettingsSchema.parse({}),
    threadContext: threadContext ?? (trigger => sources.threadContext(trigger)),
    effects: { enqueue: () => {}, handle: () => {} }, paused: () => false, deliver: async () => {}, candidateCard: async candidate => ({ eval_id: candidate.evalId }),
  }
  const assessor = new MasterAssessor(host)
  const policy: Policy = { version: 'v1', paused: false, evalTimeoutMs: 600_000, gate: () => ({ admissible: true, strength, basis: { via: 'followup' } }),
    revalidate: () => true, admitsInferred: rules => rules.length > 0 }
  const executor: Executor = { start: async () => {}, deliver: async () => {}, stop: async () => {} }
  const scope = { scope: () => ({ listened: true as const, observed: true }) }
  const outbox = { send: () => {}, status: () => undefined, withdraw: () => {} }
  engine = new Engine({ repo, policy: () => policy, scope, assessor, executor, outbox })
  const tools: Record<string, (args: unknown, signal: AbortSignal) => Promise<unknown>> = {}
  tools.orchestrator_eval_read = (args, signal) => assessor.read({} as Agent, EvalReadSchema.parse(args), signal)
  tools.orchestrator_eval_decide = (args, signal) => {
    const { trigger_id, ...result } = args as { trigger_id: string }
    return assessor.decide(trigger_id, AssessmentSchema.parse(result), signal)
  }
  // Per-Eval state retained by the assessor and released when the Eval ends.
  const kept = assessor as unknown as { evals: Map<string, unknown> }
  const size = () => kept.evals.size
  return { repo, engine, assessor, tools, size, gate }
}
const issue = (n: number): Trigger => ({ id: `issue-${n}`, source: 'github', threads: [{ source: 'github', id: String(n) }], actor: { source: 'github', id: 'bob' }, human: true,
  at: new Date(Date.UTC(2026, 8, 9, 0, 0, n)).toISOString(), text: `issue ${n}`, url: `https://github.com/acme/widgets/issues/${n}`, meta: { number: n } })
const signal = new AbortController().signal

it('keeps nothing for an Eval once it is decided, as for one that timed out', async () => {
  const s = setup()
  for (let n = 1; n <= 3; n++) {
    s.engine.receive(issue(n)); s.engine.evaluateDue()
    await s.assessor.context(`issue-${n}`, signal)
    await s.tools.orchestrator_eval_read!({ trigger_id: `issue-${n}`, resource: 'file', path: 'src/value.ts', offset: 0 }, signal)
    expect(s.size()).toBeGreaterThan(0)
    s.engine.decide(`issue-${n}`, { kind: 'ignore', reason: 'not a request' })
    expect(s.size()).toBe(0)
  }
  s.engine.receive(issue(9)); s.engine.evaluateDue()
  await s.assessor.context('issue-9', signal)
  const thread = s.repo.threads.get('github:9')!
  s.repo.threads.save({ ...thread, expired: 2, evaluating: { ...thread.evaluating!, delivered: '2000-01-01T00:00:00.000Z', deadline: '2000-01-01T00:00:00.000Z' } })
  s.engine.evaluateDue()
  expect(s.size()).toBe(0)
})

it('keeps nothing from a context read that finishes after its Eval was decided', async () => {
  const s = setup()
  const hold = deferred()
  s.gate.issue = hold.promise
  s.engine.receive(issue(1)); s.engine.evaluateDue()
  const details = s.assessor.context('issue-1', signal)
  s.engine.decide('issue-1', { kind: 'ignore', reason: 'not a request' })
  hold.resolve()
  await expect(details).rejects.toThrow('This assessment has finished')
  expect(s.size()).toBe(0)
})

it('reads the context of a Trigger through its Source, and none for a Source that gives none', async () => {
  const s = setup()
  s.engine.receive(issue(1)); s.engine.evaluateDue()
  const context = await s.assessor.context('issue-1', signal)
  expect(context.thread).toMatchObject({ complete: true, loaded_messages: 6, source_found: true })
  const page = await s.tools.orchestrator_eval_read!({ trigger_id: 'issue-1', resource: 'thread', offset: 0 }, signal) as { text: string }
  expect(JSON.parse(page.text)).toMatchObject({ next_read: null,
    messages: expect.arrayContaining([expect.objectContaining({ text: 'comment 0' })]) })
  const other: Trigger = { ...issue(2), id: 'other-2', source: 'probe', threads: [{ source: 'probe', id: '2' }], actor: { source: 'probe',
    id: 'bob' } }
  s.engine.receive(other); s.engine.evaluateDue()
  expect((await s.assessor.context('other-2', signal)).thread).toMatchObject({ error: expect.stringContaining('gives no Thread context') })
  await expect(s.tools.orchestrator_eval_read!({ trigger_id: 'other-2', resource: 'thread', offset: 0 },
    signal)).rejects.toThrow('gives no Thread context')
  // The Trigger's own text is still readable when its Source provides no Thread context.
  expect(await s.tools.orchestrator_eval_read!({ trigger_id: 'other-2', resource: 'message', offset: 0 },
    signal)).toMatchObject({ text: 'issue 2' })
})
it('keeps a source snapshot reader stable within an evaluation and renews it for another evaluation', async () => {
  let newest = 5
  const factory = vi.fn((trigger: Trigger) => {
    const upper = newest
    return { messageId: trigger.id, read: async () => ({ messages: [], body: { upper }, initialWindow: true }),
      images: () => [], image: async () => ({}) }
  })
  const s = setup('inferred', undefined, factory)
  s.engine.receive(issue(1)); s.engine.evaluateDue()
  await s.assessor.context('issue-1', signal)
  newest = 6
  const read = (id: string) => s.tools.orchestrator_eval_read!({ trigger_id: id, resource: 'thread', offset: 0 }, signal)
  expect(await read('issue-1')).toMatchObject({ text: expect.stringContaining('"upper":5') })
  await s.assessor.context('issue-1', signal)
  expect(factory).toHaveBeenCalledTimes(1)
  s.engine.receive(issue(2)); s.engine.evaluateDue()
  expect(await read('issue-2')).toMatchObject({ text: expect.stringContaining('"upper":6') })
  expect(factory).toHaveBeenCalledTimes(2)
})

it('isolates windows, own originals, image references and allowed cursors for triggers in the same batch', async () => {
  const a = { ...issue(1), text: 'A original [image]' }, b = { ...issue(2), threads: a.threads, text: 'B original [image]' }
  const image = vi.fn(async (triggerId: string) => ({ triggerId }))
  const factory = vi.fn((trigger: Trigger) => ({ messageId: `source-${trigger.id}`,
    read: async () => ({ messages: [{ id: `neighbour-${trigger.id}`, from: 'bob', at: trigger.at, text: `Nearby ${trigger.id}` }],
      body: {}, next: `older-${trigger.id}`, initialWindow: true }),
    images: (text: string) => text.includes('[image]') ? ['photo'] : [], image: async () => image(trigger.id) }))
  const s = setup('inferred', undefined, factory)
  s.engine.receive(a); s.engine.receive(b); s.engine.evaluateDue()
  expect(s.engine.candidate(a.id)!.evalId).toBe(s.engine.candidate(b.id)!.evalId)
  for (const trigger of [a, b]) {
    const context = await s.assessor.context(trigger.id, signal)
    expect(context.thread).toMatchObject({ source_found: false, next_cursor: `older-${trigger.id}`,
      messages: [{ id: `neighbour-${trigger.id}` }] })
    expect(await s.tools.orchestrator_eval_read!({ trigger_id: trigger.id, resource: 'message' }, signal)).toMatchObject({ text: trigger.text })
    expect(await s.tools.orchestrator_eval_read!({ trigger_id: trigger.id, resource: 'image', image_id: context.images![0] }, signal))
      .toEqual({ triggerId: trigger.id })
    await s.assessor.context(trigger.id, signal)
  }
  expect(factory).toHaveBeenCalledTimes(2)
  expect(image).toHaveBeenCalledTimes(2)
  await expect(s.tools.orchestrator_eval_read!({ trigger_id: b.id, resource: 'thread', cursor: `older-${a.id}` }, signal))
    .rejects.toThrow('Unknown thread cursor')
  await expect(s.tools.orchestrator_eval_read!({ trigger_id: b.id, resource: 'image', image_id: `source-${a.id}/photo` }, signal))
    .rejects.toThrow('Unknown image reference')
})

it.each(['message', 'root', 'parent'] as const)('keeps interleaved %s text pages bound to their original trigger', async resource => {
  const a = { ...issue(1), text: 'A'.repeat(9000) }, b = { ...issue(2), threads: a.threads, text: 'B'.repeat(9000) }
  const s = setup('inferred', undefined, trigger => ({ messageId: trigger.id,
    read: async () => ({ messages: [], body: { original: trigger.text }, initialWindow: true }),
    images: () => [], image: async () => ({}) }))
  s.engine.receive(a); s.engine.receive(b); s.engine.evaluateDue()
  const read = (trigger_id: string, offset = 0) => s.tools.orchestrator_eval_read!({ trigger_id, resource, offset }, signal) as Promise<{
    text: string; next_offset: number | null }>
  const first = await read(a.id)
  await read(b.id)
  let full = first.text, offset = first.next_offset
  while (offset !== null) {
    const part = await read(a.id, offset)
    full += part.text; offset = part.next_offset
  }
  expect(resource === 'message' ? full : JSON.parse(full).original).toBe(a.text)
  // B's independent snapshot is still intact after all of A's continuation reads.
  expect((await read(b.id, 4000)).text).toContain('B'.repeat(100))
})

it('does not let one batch trigger\'s delayed or failed initial read block another trigger', async () => {
  const hold = deferred(), a = issue(1), b = { ...issue(2), threads: a.threads }
  const factory = vi.fn((trigger: Trigger) => ({ messageId: trigger.id, read: async () => {
    if (trigger.id === a.id) await hold.promise
    return { messages: [{ id: trigger.id, from: 'bob', at: trigger.at, text: trigger.text }], body: {}, initialWindow: true }
  }, images: () => [], image: async () => ({}) }))
  const s = setup('inferred', undefined, factory)
  s.engine.receive(a); s.engine.receive(b); s.engine.evaluateDue()
  const pendingA = s.assessor.context(a.id, signal), pendingB = s.assessor.context(b.id, signal)
  let finishedB = false
  void pendingB.then(() => { finishedB = true })
  try { await vi.waitFor(() => expect(finishedB).toBe(true)) }
  finally { hold.reject(new Error('A history unavailable')) }
  expect((await pendingA).thread).toMatchObject({ error: expect.stringContaining('A history unavailable') })
  expect((await pendingB).thread).toMatchObject({ source_found: true, messages: [{ id: b.id, trigger: true }] })
  expect((await s.assessor.context(b.id, signal)).thread).not.toHaveProperty('error')
  expect(factory).toHaveBeenCalledTimes(2)
})

it('releases all trigger read slots and rejects late batch loads together', async () => {
  const hold = deferred(), a = issue(1), b = { ...issue(2), threads: a.threads }
  const started = vi.fn()
  const s = setup('inferred', undefined, trigger => ({ messageId: trigger.id, read: async () => {
    started(trigger.id); await hold.promise
    return { messages: [], body: {}, initialWindow: true }
  }, images: () => [], image: async () => ({}) }))
  s.engine.receive(a); s.engine.receive(b); s.engine.evaluateDue()
  const first = s.assessor.context(a.id, signal), second = s.assessor.context(b.id, signal)
  const failures = [expect(first).rejects.toThrow('This assessment has finished'), expect(second).rejects.toThrow('This assessment has finished')]
  await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(2))
  expect(s.size()).toBe(1)
  s.engine.decide(a.id, { kind: 'ignore', reason: 'not a request' })
  expect(s.size()).toBe(0)
  hold.resolve(); await Promise.all(failures)
  expect(s.size()).toBe(0)
})

it('routes an explicit candidate instead of assessing it: each eval tool names the routing tools', async () => {
  const s = setup('explicit')
  s.engine.receive(issue(1)); s.engine.evaluateDue()
  const routed = 'orchestrator_route with its trigger_id and kind accept, attach, stop or ignore'
  await expect(s.assessor.context('issue-1', signal)).rejects.toThrow(routed)
  await expect(s.tools.orchestrator_eval_read!({ trigger_id: 'issue-1', resource: 'message', offset: 0 }, signal)).rejects.toThrow(routed)
  const direction = { implementation_requested: false, target_basis: 'undetermined', requires_design_decision: false, evidence: 'chatter' }
  const decision = { trigger_id: 'issue-1', decision: 'ignore', rule_assessments: [], direction, title: 't', scope: 's', reason: 'r' }
  await expect(s.tools.orchestrator_eval_decide!(decision, signal)).rejects.toThrow(routed)
})

it('asks the assessment only for decisions its tool accepts, which no longer include reopen or stop', () => {
  expect(mainAdmissionPolicy).not.toMatch(/reopen|decision=stop/)
  const direction = { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'e' }
  const result = (decision: string, extra = {}) =>
    AssessmentSchema.safeParse({ decision, rule_assessments: [], direction, title: 't', scope: 's', reason: 'r', ...extra }).success
  expect([result('ignore'), result('unavailable'), result('reopen'), result('stop')]).toEqual([true, true, false, false])
  expect(result('ignore', { ticket_id: 't' })).toBe(false)
})

it('loads recent context without repeated old-message stubs and keeps original text readable',
  async () => {
  const bodies = Array.from({ length: 30 }, (_, i) => `comment ${i}: ${'the label reads oddly on the settings page. '.repeat(i % 4 === 0
    ? 40 : 3)}`)
  const s = setup('inferred', bodies)
  const trigger = { ...issue(1), id: 'c15', text: bodies[15]!, url: 'https://github.com/acme/widgets/issues/1#c15', meta: { number: 1,
    kind: 'comment' } }
  s.engine.receive(trigger); s.engine.evaluateDue()
  const result = await s.assessor.context('c15', signal) as Record<string, unknown> & { thread: { messages: Record<string, unknown>[] } }
  expect(result).not.toHaveProperty('instructions')
  expect(result.text).toBe(bodies[15])
  const messages = new Map(result.thread.messages.map(message => [message.id as string, message]))
  const at = (i: number) => messages.get(`https://github.com/acme/widgets/issues/1#c${i}`)!
  // The trigger's own text is given once at top level; its two nearest neighbours keep more text than the rest of the window.
  expect(at(15)).toMatchObject({ id: expect.any(String), from: 'bob', at: expect.any(String), trigger: true })
  expect(at(16)).toMatchObject({ chars: bodies[16]!.length, text: `${bodies[16]!.slice(0, 1200)}…` })
  expect(at(12)).toMatchObject({ chars: bodies[12]!.length, text: `${bodies[12]!.slice(0, 400)}…` })
  expect(at(14)).toMatchObject({ text: bodies[14] })
  expect(at(14)).not.toHaveProperty('chars')
  // Unselected history is not repeatedly injected, but remains available through scoped reads.
  expect(at(20)).toBeUndefined()
  expect(result.thread).toMatchObject({ omitted_messages: expect.any(Number), read: { resource: 'thread' } })
  const whole = await s.tools.orchestrator_eval_read!({ trigger_id: 'c15', resource: 'message',
    message_id: 'https://github.com/acme/widgets/issues/1#c20' }, signal)
  expect(JSON.stringify(whole)).toContain(bodies[20]!.slice(0, 40))
  expect(JSON.stringify(result).length).toBeLessThan(16000)
})

it.each([500, 1000])('bounds long history without starving the latest stop or attachment (old trigger %i)', async anchor => {
  const messages = Array.from({ length: 2000 }, (_, i) => ({ id: `m${i}`, from: 'bob', at: String(i), text: '约定细节'.repeat(5000) }))
  messages[1999]!.text = 'Do not continue until the corrected version is confirmed [image:revision]'
  const context = { messageId: `m${anchor}`, read: async () => ({ messages, body: { messages } }),
    images: (text: string) => text.includes('[image:revision]') ? ['revision'] : [], image: async () => ({ ok: true }) }
  const s = setup('inferred', undefined, () => context)
  s.engine.receive(issue(1)); s.engine.evaluateDue()
  const result = await s.assessor.context('issue-1', signal)
  const thread = result.thread as { messages: { id: string; text?: string; images?: string[] }[]; omitted_messages: number }
  expect(thread.messages.length).toBeLessThanOrEqual(25)
  expect(thread.messages.reduce((sum, m) => sum + (m.text?.length ?? 0), 0)).toBeLessThanOrEqual(12000)
  expect(thread.omitted_messages).toBeGreaterThan(1970)
  expect(thread.messages.find(m => m.id === 'm1999')).toMatchObject({ text: expect.stringContaining('Do not continue'), images: ['m1999/revision'] })
})

it('lets the main Session read on from the cursor its loaded window ends with, and points a cut batch message at its whole text', async () => {
  // Every page returns a next cursor so the bounded window ends with a continuation cursor.
  const page = (cursor?: string) => {
    const n = Number(cursor ?? 0)
    const message = { id: `m${n}`, from: 'bob', at: new Date(Date.UTC(2026, 8, 9, 0, 0, n)).toISOString(), text: `message ${n}` }
    return { messages: [message], next: String(n + 1), body: { messages: [message] } }
  }
  const context = { messageId: 'm0', read: async (_commands: Commands, _part: string, cursor?: string) => page(cursor), images: () => [],
    image: async () => { throw new Error('No images') } }
  const s = setup('inferred', undefined, () => context)
  s.engine.receive(issue(1))
  const long = { ...issue(2), id: 'long', threads: issue(1).threads, text: 'a long follow-up. '.repeat(40) }
  s.engine.receive(long); s.engine.evaluateDue()
  const result = await s.assessor.context('long', signal) as { thread: { next_cursor?: string }, batch: Record<string, unknown>[] }
  expect(result.thread.next_cursor).toBe('10')
  const more = await s.tools.orchestrator_eval_read!({ trigger_id: 'long', resource: 'thread', cursor: '10' }, signal)
  expect(JSON.stringify(more)).toContain('message 10')
  const shorter = { trigger_id: 'issue-1' }
  expect(result.batch).toEqual([expect.objectContaining(shorter)])
  const s2 = setup('inferred', undefined, () => context)
  s2.engine.receive(long); s2.engine.receive({ ...issue(3), threads: issue(1).threads }); s2.engine.evaluateDue()
  const other = await s2.assessor.context('issue-3', signal) as { batch: Record<string, unknown>[] }
  expect(other.batch).toEqual([expect.objectContaining({ trigger_id: 'long', chars: long.text.length, read: 'trigger/long' })])
})

it('indexes long history pages without injecting every original and keeps exact text and image reads available', async () => {
  const messages = Array.from({ length: 30 }, (_, i) => ({ id: `old-${i}`, from: 'bob', at: String(i), text: `${i}: ${'原始约定'.repeat(5000)}` }))
  messages[29]!.text += ' [image:original]'
  const image = vi.fn(async () => ({ original: true }))
  const fetch = vi.fn(async (_commands: unknown, part: string) => ({ messages: part === 'parent' ? [messages[29]!] : messages,
    body: { messages: part === 'parent' ? [messages[29]!] : messages, status: 'recent_window' }, initialWindow: true }))
  const s = setup('inferred', undefined, () => ({ messageId: 'issue-1', read: fetch,
    images: text => text.includes('[image:original]') ? ['original'] : [], image }))
  s.engine.receive(issue(1)); s.engine.evaluateDue()
  const whole = async (args: Record<string, unknown>) => {
    let text = '', offset: number | null = 0, calls = 0
    do {
      const page = await s.tools.orchestrator_eval_read!({ trigger_id: 'issue-1', ...args, offset }, signal) as { text: string; next_offset: number | null }
      text += page.text; offset = page.next_offset; calls++
    } while (offset !== null)
    return { text, calls }
  }
  const index = await whole({ resource: 'thread' })
  const result = JSON.parse(index.text)
  expect(result.messages).toHaveLength(30)
  expect(result.messages.reduce((n: number, m: { text: string }) => n + m.text.length, 0)).toBeLessThanOrEqual(6000)
  expect(result.messages[29]).toMatchObject({ id: 'old-29', chars: messages[29]!.text.length,
    read: { trigger_id: 'issue-1', resource: 'message', message_id: 'old-29' } })
  // A synthetic 600k-character page takes only a few tool-result pages instead of >150; this is not a token/billing claim.
  expect(index.calls).toBeLessThanOrEqual(4)
  expect(index.text.length).toBeLessThan(JSON.stringify({ messages }).length / 30)
  const fetched = fetch.mock.calls.length
  expect((await whole(result.messages[29].read)).text).toBe(messages[29]!.text)
  expect(fetch).toHaveBeenCalledTimes(fetched)
  const ref = result.images.find((item: { message_id: string }) => item.message_id === 'old-29')
  expect(await s.tools.orchestrator_eval_read!(ref.read, signal)).toEqual({ original: true })
  expect(image).toHaveBeenCalledTimes(1)
  // An explicit parent read still returns that original rather than an index excerpt.
  expect(JSON.parse((await whole({ resource: 'parent' })).text).messages[0].text).toBe(messages[29]!.text)
})
