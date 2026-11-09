import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { CodexWorkerBackend, type CodexWorkerHost } from '../src/runtime/codex-worker-backend.ts'
import type { CodexSessions } from '../src/runtime/codex-sessions.ts'
import { FakeCodex } from './fixtures/codex.ts'
import { DEFAULT_ROUTES, RoutedExecutor } from '../src/runtime/routing.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const stop of cleanup.splice(0)) await stop(); vi.useRealTimers() })
function fixture(fallback = true) {
  vi.useFakeTimers()
  const dir = mkdtempSync(join(tmpdir(), 'codex-recovery-')), store = new Store(join(dir, 'state.sqlite')), lifetime = new AbortController()
  const config = { executable: '/test/codex', version: 'codex-cli 0.166.0', model: 'test-model' }
  store.set('runtime:backends:codex', config)
  if (fallback) store.set('runtime:routing-policy', { revision: 1, routes: DEFAULT_ROUTES, fallbacks: { codex: 'dsh' } })
  const report = vi.fn(), kick = vi.fn(), peers: FakeCodex[] = []
  const connect = vi.fn(async () => { const rpc = new FakeCodex(); peers.push(rpc); return { rpc, config } })
  const host: CodexWorkerHost = { store, engine: {} as CodexWorkerHost['engine'], effects: { handle: vi.fn(), kick } as unknown as CodexWorkerHost['effects'],
    stateDir: dir, lifetime: lifetime.signal, paused: () => false, closing: () => false, prompt: () => '', tools: () => [], allowed: () => true,
    report, relay: vi.fn(), sourceLink: async () => ({}) }
  const backend = new CodexWorkerBackend(host, connect)
  cleanup.push(async () => { await backend.stop(); lifetime.abort(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  return { backend, connect, peers, store, lifetime, report, kick }
}
it('reconnects after disconnect with backoff, stops probing when healthy and cancels recovery on shutdown', async () => {
  const h = fixture(); await h.backend.restore(); expect(h.backend.available()).toBe(true)
  h.peers[0]!.emit('disconnect'); expect(h.backend.available()).toBe(false)
  h.connect.mockRejectedValueOnce(new Error('Offline'))
  await vi.advanceTimersByTimeAsync(60_000); expect(h.connect).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(119_999); expect(h.connect).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1); expect(h.connect).toHaveBeenCalledTimes(3); expect(h.backend.available()).toBe(true)
  h.peers[0]!.emit('disconnect'); expect(h.backend.available()).toBe(true)
  await vi.advanceTimersByTimeAsync(600_000); expect(h.connect).toHaveBeenCalledTimes(3)
  h.peers.at(-1)!.emit('disconnect'); await h.backend.stop()
  await vi.advanceTimersByTimeAsync(600_000); expect(h.connect).toHaveBeenCalledTimes(3)
})
it('recovers a failed startup without delaying ordinary intake', async () => {
  const h = fixture(); h.connect.mockRejectedValueOnce(new Error('No login'))
  await h.backend.restore(); expect(h.backend.available()).toBe(false)
  await vi.advanceTimersByTimeAsync(60_000); expect(h.backend.available()).toBe(true)
})
it('keeps routed load readable when startup fails with an existing Codex ticket', async () => {
  const h = fixture(); h.connect.mockRejectedValueOnce(new Error('No login'))
  const open = vi.spyOn(h.store.tickets, 'open').mockReturnValue([{ id: 'old', execution: { backend: 'codex' } }] as never)
  await h.backend.restore()
  const router = new RoutedExecutor(h.store, 'dsh')
  router.register({ kind: 'codex', executor: h.backend.executor, available: () => h.backend.available(), activeCount: () => h.backend.activeTickets().length })
  expect(() => h.backend.executor.activeCount()).toThrow('Codex is not connected')
  expect(router.activeCount()).toBe(0)
  open.mockReturnValue([])
  await vi.advanceTimersByTimeAsync(60_000)
  expect(h.backend.available()).toBe(true)
  expect(router.activeCount()).toBe(0)
})
it('does not enable automatic probing without an operator-configured fallback', async () => {
  const h = fixture(false); await h.backend.restore(); h.peers[0]!.emit('disconnect')
  await vi.advanceTimersByTimeAsync(600_000); expect(h.connect).toHaveBeenCalledTimes(1)
})
it('opens the fallback circuit on a native failed turn, preserves its event and verifies recovery before becoming available', async () => {
  const h = fixture(); await h.backend.restore()
  const event = { sessionId: 'worker-one', requestId: 'one', turnId: 'turn-one', type: 'failed', error: 'Usage limit reached' }
  const consume = vi.spyOn(h.backend.executor, 'event').mockImplementation(() => {})
  h.store.set('runtime:codex:event:test', { event, delivered: false })
  const sessions = (h.backend as unknown as { sessions: CodexSessions }).sessions
  sessions.replayEvents()
  expect(consume).toHaveBeenCalledWith(event); expect(h.backend.available()).toBe(false)
  vi.spyOn(h.backend, 'activeTickets').mockReturnValue(['other'])
  const status = vi.spyOn(sessions, 'status').mockReturnValue('running')
  await vi.advanceTimersByTimeAsync(60_000); expect(h.connect).toHaveBeenCalledTimes(1)
  status.mockReturnValue('idle')
  await vi.advanceTimersByTimeAsync(120_000); expect(h.connect).toHaveBeenCalledTimes(2); expect(h.backend.available()).toBe(true)
})
