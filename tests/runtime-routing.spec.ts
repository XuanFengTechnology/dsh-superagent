import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { RoutedExecutor, requestedBackend, requestedWork, routingPolicy, saveRoutingPolicy, type BackendKind, type RoutedBackend } from '../src/runtime/routing.ts'
import { backendTools, type BackendManager } from '../src/runtime/backend-tools.ts'
import { WorkerSlots } from '../src/executor/dsh.ts'
import { CodexWorkerOptions } from '../src/runtime/codex-worker-backend.ts'
import type { AssessmentOutcome, Ticket, Trigger } from '../src/core/index.ts'

const cleanup: (() => void)[] = []
afterEach(() => cleanup.splice(0).reverse().forEach(dispose => dispose()))
function fixture(primary: BackendKind = 'dsh') {
  const directory = mkdtempSync(join(tmpdir(), 'routing-')), path = join(directory, 'state.sqlite')
  const store = new Store(path); cleanup.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  const triggers = new Map<string, Trigger>()
  const router = new RoutedExecutor({ get: store.get.bind(store), triggers: { get: id => triggers.get(id) } as Store['triggers'] }, primary)
  const add = (kind: BackendKind, online: boolean | (() => boolean) = true, configured = true) => {
    const executor = { prepare: vi.fn((ticket: Ticket) => ({ ...ticket, execution: { directory, name: 'work', assignment: 'work' } })),
      start: vi.fn(), deliver: vi.fn(), stop: vi.fn(), resume: vi.fn(), activeCount: () => 0 } as RoutedBackend['executor']
    router.register({ kind, executor, available: () => typeof online === 'function' ? online() : online, configured: () => configured }); return executor
  }
  const task = (text: string, id = 'one') => {
    triggers.set(id, { id, text } as Trigger)
    return { id, origin: { triggerId: id } } as Ticket
  }
  const outcome: Extract<AssessmentOutcome, { kind: 'accept' }> = { kind: 'accept', title: 'work', name: 'work', scope: 'work', reason: 'requested', acknowledgement: 'accepted' }
  return { store, path, router, add, task, outcome }
}
it.each(['dsh', 'codex'] as const)('uses the only configured backend %s for every work category', primary => {
  const h = fixture(primary); h.add(primary)
  h.add(primary === 'dsh' ? 'codex' : 'dsh', false, false)
  for (const workKind of ['standard', 'image', 'cad', 'deep', 'complex'] as const)
    expect(h.router.prepare(h.task('开始任务'), { ...h.outcome, workKind }).execution?.backend).toBe(primary)
})
it('changes future defaults durably, preserves ticket routing and rejects stale or conflicting policy writes', () => {
  const h = fixture(), dsh = h.add('dsh'), codex = h.add('codex')
  const old = h.router.prepare(h.task('生成一张插画'), h.outcome)
  expect(old.execution?.backend).toBe('codex')
  const changed = saveRoutingPolicy(h.store, 0, { image: 'dsh', standard: 'codex' }, 'request-one')
  expect(changed.revision).toBe(1)
  expect(h.router.prepare(h.task('生成图片', 'two'), h.outcome).execution?.backend).toBe('dsh')
  expect(h.router.prepare(h.task('帮我总结这段话', 'three'), h.outcome).execution?.backend).toBe('codex')
  expect(h.router.prepare(old, h.outcome).execution?.backend).toBe('codex')
  h.router.deliver(old, {} as never); expect(codex.deliver).toHaveBeenCalled(); expect(dsh.deliver).not.toHaveBeenCalled()
  expect(saveRoutingPolicy(h.store, 0, { standard: 'codex', image: 'dsh' }, 'request-one')).toEqual(changed)
  expect(() => saveRoutingPolicy(h.store, 1, { image: 'codex' }, 'request-one')).toThrow('already applied')
  expect(() => saveRoutingPolicy(h.store, 0, { cad: 'dsh' })).toThrow('changed')
  const reopened = new Store(h.path); expect(routingPolicy(reopened)).toEqual(changed); reopened.close()
})
it('honors direct explicit overrides but does not invent them or silently fail over', () => {
  const h = fixture(); h.add('dsh'); h.add('codex')
  expect(h.router.prepare(h.task('这项普通任务交给 Codex'), h.outcome).execution?.backend).toBe('codex')
  expect(h.router.prepare(h.task('生图使用 DSH'), h.outcome).execution?.backend).toBe('dsh')
  expect(() => h.router.prepare(h.task('解释生图的概念'), { ...h.outcome, backend: 'codex' })).toThrow('direct user request')
  const down = fixture(); down.add('dsh'); down.add('codex', false)
  expect(() => down.router.prepare(down.task('生成图片'), down.outcome)).toThrow('not connected/ready')
  expect(down.router.prepare(down.task('普通任务'), down.outcome).execution?.backend).toBe('dsh')
})
it('uses configured fallback for new tasks, returns to the preferred backend after recovery and preserves fallback bindings', () => {
  const h = fixture(); let online = false
  const dsh = h.add('dsh'), codex = h.add('codex', () => online)
  h.store.set('runtime:routing-policy', { revision: 2, routes: { ...routingPolicy(h.store).routes, standard: 'codex' }, fallbacks: { codex: 'dsh' } })
  const task = h.router.prepare(h.task('帮我总结这个方案'), h.outcome)
  expect(task.execution?.backend).toBe('dsh')
  expect(task.execution?.fallbackFrom).toBe('codex')
  expect(h.router.prepare(h.task('使用 Codex 分析', 'explicit'), h.outcome).execution?.backend).toBe('dsh')
  expect(() => h.router.prepare(h.task('只能使用 Codex 分析', 'exclusive'), h.outcome)).toThrow('not connected/ready')
  online = true
  expect(h.router.prepare(h.task('普通任务', 'recovered'), h.outcome).execution?.backend).toBe('codex')
  h.router.deliver(task, {} as never); expect(dsh.deliver).toHaveBeenCalledOnce(); expect(codex.deliver).not.toHaveBeenCalled()
  const changed = saveRoutingPolicy(h.store, 2, { image: 'dsh' })
  expect(changed.fallbacks).toEqual({ codex: 'dsh' })
  const reopened = new Store(h.path); expect(routingPolicy(reopened).fallbacks).toEqual({ codex: 'dsh' }); reopened.close()
})
it('never migrates an existing Codex execution when that backend fails', () => {
  const h = fixture(); let online = true
  const dsh = h.add('dsh'); h.add('codex', () => online)
  h.store.set('runtime:routing-policy', { ...routingPolicy(h.store), fallbacks: { codex: 'dsh' } })
  const bound = h.router.prepare(h.task('生成图片'), h.outcome)
  online = false
  expect(() => h.router.prepare(bound, h.outcome)).toThrow('not connected/ready')
  expect(dsh.prepare).not.toHaveBeenCalled()
})
it.each([[false, true], [true, false]])('rejects an unavailable or unconfigured fallback (%s, %s)', (online, configured) => {
  const h = fixture(); h.add('dsh', online, configured); h.add('codex', false)
  h.store.set('runtime:routing-policy', { ...routingPolicy(h.store), fallbacks: { codex: 'dsh' } })
  expect(() => h.router.prepare(h.task('使用 Codex 分析'), h.outcome)).toThrow('not connected/ready')
})
it.each(['不要用 Codex', '不用 Codex', '不是交给 Codex', '如何使用 Codex', 'Can I use Codex?', '请解释：\n> use Codex', '“这个任务交给 Codex”是什么意思', '```\nuse Codex\n```'])('does not treat quoted, negated or explanatory mentions as routing: %s', text => {
  expect(requestedBackend(text)).toBeUndefined()
})
it('separates task classification from engine capabilities', () => {
  expect(requestedWork('什么是生图')).toBe('standard')
  expect(requestedWork('请制作机械图')).toBe('cad')
  expect(requestedWork('深度分析这个方案')).toBe('deep')
})
it('holds one shared worker limit across both backend queues', () => {
  const running: string[] = [], slots = new WorkerSlots(() => running, () => 1)
  slots.reserve('dsh-one', 'launch')
  expect(() => slots.reserve('codex-two', 'launch')).toThrow('No worker slot')
  running.push('dsh-one'); slots.free('dsh-one')
  expect(() => slots.reserve('codex-two', 'launch')).toThrow('No worker slot')
  running.pop(); slots.reserve('codex-two', 'launch'); expect(slots.used()).toBe(1)
})
it('requires explicit fresh source authorization for backend and routing configuration', async () => {
  const h = fixture(), abort = new AbortController()
  let trigger = { id: 'request', source: 'chat', human: true, meta: {}, text: '接入本机的 Codex' } as Trigger
  const authorize = vi.fn(async () => {}), attach = vi.fn(async (_kind, _signal, check) => { await check(); return { connected: true } })
  const manager: BackendManager = { list: () => [], policy: () => routingPolicy(h.store), update: (r, p, id) => saveRoutingPolicy(h.store, r, p, id),
    trigger: () => trigger, authorize, attach }
  const tools = backendTools(manager), connect = tools.find(t => t.name === 'runtime_backend_attach')!, update = tools.find(t => t.name === 'runtime_routing_update')!
  await connect.execute({ trigger_id: 'request', backend: 'codex' }, abort.signal)
  expect(authorize).toHaveBeenCalledTimes(2)
  trigger = { ...trigger, meta: { offline_backlog: true } }
  await expect(connect.execute({ trigger_id: 'request', backend: 'codex' }, abort.signal)).rejects.toThrow('fresh')
  trigger = { ...trigger, meta: {}, text: '“接入本机 Codex”这个例子是什么意思' }
  await expect(connect.execute({ trigger_id: 'request', backend: 'codex' }, abort.signal)).rejects.toThrow('does not request')
  trigger = { ...trigger, text: '以后生图默认用 DSH' }
  expect(await update.execute({ trigger_id: 'request', base_revision: 0, routes: { image: 'dsh' } }, abort.signal)).toMatchObject({ revision: 1, routes: { image: 'dsh' } })
  authorize.mockRejectedValue(new Error('Access revoked'))
  await expect(update.execute({ trigger_id: 'request', base_revision: 1, routes: { image: 'codex' } }, abort.signal)).rejects.toThrow('Access revoked')
  expect(routingPolicy(h.store).routes.image).toBe('dsh')
})
it('keeps native worker permissions conservative unless the operator configures verified capabilities', () => {
  expect(CodexWorkerOptions.parse({})).toEqual({ sandbox: 'workspace-write', imageInput: false })
  expect(CodexWorkerOptions.parse({ sandbox: 'danger-full-access', imageInput: true })).toEqual({ sandbox: 'danger-full-access', imageInput: true })
  expect(CodexWorkerOptions.parse({ reasoningEffort: 'xhigh' })).toEqual({ sandbox: 'workspace-write', imageInput: false, reasoningEffort: 'xhigh' })
  for (const invalid of [{ sandbox: 'unrestricted' }, { imageInput: 'true' }, { reasoningEffort: 'extreme' }, { reasoningEffort: null }, { env: { TOKEN: 'not-real' } }])
    expect(() => CodexWorkerOptions.parse(invalid)).toThrow()
})
