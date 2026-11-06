import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { CodexRpc } from '../src/runtime/codex-rpc.ts'
import { CodexSessions } from '../src/runtime/codex-sessions.ts'
import type { RuntimeActivity, RuntimeEvent, RuntimeStore } from '../src/runtime/ports.ts'

it.skipIf(!process.env.SUPERAGENT_LIVE_CODEX)('observes public activity from a real Codex tool invocation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'superagent-activity-live-')), data = new Map<string, unknown>()
  const activity: RuntimeActivity[] = [], events: RuntimeEvent[] = []
  const store: RuntimeStore = { get: <T>(key: string) => structuredClone(data.get(key)) as T | undefined,
    set: (key, value) => { data.set(key, structuredClone(value)) }, keys: prefix => [...data.keys()].filter(key => key.startsWith(prefix)) }
  const rpc = new CodexRpc({ executable: process.env.SUPERAGENT_LIVE_CODEX!, cwd: directory })
  let sessions: CodexSessions | undefined
  try {
    await rpc.start()
    sessions = new CodexSessions({ store, connection: rpc, sandbox: 'read-only', prompt: () => 'This is an isolated synthetic test.',
      tools: () => [{ name: 'progress_probe', description: 'Return a harmless synthetic value for this test.', schema: z.object({ value: z.string() }), execute: async () => ({ ok: true }) }],
      onEvent: event => { events.push(event) }, onActivity: event => { activity.push(event) } })
    await sessions.ensure({ id: 'worker-test', cwd: directory, role: 'worker', model: process.env.SUPERAGENT_LIVE_MODEL ?? 'gpt-6-astra' })
    await sessions.deliver('worker-test', 'fixture', 'Call progress_probe once with value "synthetic", then reply READY.')
    await vi.waitFor(() => expect(events.some(event => event.requestId === 'fixture' && event.type === 'completed')).toBe(true), { timeout: 120_000, interval: 250 })
    expect(activity.some(event => event.phase === 'working')).toBe(true)
    expect(activity.some(event => event.phase === 'running')).toBe(true)
    expect(activity.some(event => event.phase === 'tool_done')).toBe(true)
    expect(activity.at(-1)?.phase).toBe('done')
    expect(JSON.stringify(activity)).not.toContain('synthetic')
  } finally {
    if (sessions) await sessions.stop(); else await rpc.stop()
    if (dirname(resolve(directory)) !== resolve(tmpdir()) || !basename(directory).startsWith('superagent-activity-live-')) throw new Error('Invalid isolated test directory')
    rmSync(directory, { recursive: true, force: true })
  }
}, 150_000)
