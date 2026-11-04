import { expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { connectLocalCodex, discoverCodex, probeCodex, requireCodexVersion, VERIFIED_CODEX_VERSIONS } from '../src/runtime/local-codex.ts'
import { FakeCodex } from './fixtures/codex.ts'

it('accepts verified desktop and stable CLI builds while rejecting unverified protocols', () => {
  for (const version of VERIFIED_CODEX_VERSIONS) expect(() => requireCodexVersion(version)).not.toThrow()
  for (const version of ['codex-cli 0.165.0-alpha.1.2', 'codex-cli 0.166.1', 'codex-cli 0.166.0-alpha.6', ''])
    expect(() => requireCodexVersion(version)).toThrow('has not been verified')
})

it.each(['READY', 'READY.'])('requires a real READY completion before accepting a backend: %s', async reply => {
  const rpc = new FakeCodex(), work = probeCodex(rpc, tmpdir(), 'test-model')
  await vi.waitFor(() => expect(rpc.threads.get('thread-1')?.turns.length).toBe(1))
  expect(rpc.calls.find(call => call.method === 'thread/start')?.params).toMatchObject({ ephemeral: true, sandbox: 'read-only', dynamicTools: [] })
  rpc.finish('thread-1', rpc.threads.get('thread-1')!.turns[0]!.id, 'completed', reply)
  await work
  expect(rpc.listenerCount('notification')).toBe(0)
})
it('refuses a failed probe and cancels native work when its caller aborts', async () => {
  const rpc = new FakeCodex(), abort = new AbortController()
  const work = probeCodex(rpc, tmpdir(), 'test-model', abort.signal)
  const rejected = expect(work).rejects.toThrow('cancelled')
  await vi.waitFor(() => expect(rpc.threads.get('thread-1')?.turns.length).toBe(1))
  abort.abort(); await rejected
  expect(rpc.calls.some(call => call.method === 'turn/interrupt')).toBe(true)
  expect(rpc.listenerCount('notification')).toBe(0)
  const wrong = probeCodex(rpc, tmpdir(), 'test-model'), failed = expect(wrong).rejects.toThrow('did not succeed')
  await vi.waitFor(() => expect(rpc.threads.get('thread-2')?.turns.length).toBe(1))
  rpc.finish('thread-2', rpc.threads.get('thread-2')!.turns[0]!.id, 'completed', 'not connected')
  await failed
})
// Opt-in native discovery/probe: existing account only, no business Source or customer messages.
it.skipIf(!process.env.SUPERAGENT_LIVE_LOCAL_CODEX)('discovers and probes the installed native Codex using its existing account', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'superagent-connect-live-'))
  try {
    const executable = discoverCodex(process.env.SUPERAGENT_LIVE_LOCAL_CODEX_PATH)
    expect(isAbsolute(executable)).toBe(true)
    const { rpc, config } = await connectLocalCodex(directory, { executable, ...(process.env.SUPERAGENT_LIVE_MODEL ? { model: process.env.SUPERAGENT_LIVE_MODEL } : {}) })
    try { expect(VERIFIED_CODEX_VERSIONS).toContain(config.version); expect(config.model).toBeTruthy(); console.log('Verified local Codex:', config.version, config.model) }
    finally { await rpc.stop() }
  } finally { rmSync(directory, { recursive: true, force: true }) }
}, 100000)
