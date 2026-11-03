import { mkdtempSync, rmSync, writeFileSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, isAbsolute } from 'node:path'
import { expect, it } from 'vitest'
import { z } from 'zod'
import { CodexRpc } from '../src/runtime/codex-rpc.ts'
import { CodexSessions } from '../src/runtime/codex-sessions.ts'
import type { RuntimeEvent, RuntimeStore } from '../src/runtime/ports.ts'

// Opt-in: uses the operator's existing Codex authentication and model allowance.
it.skipIf(!process.env.SUPERAGENT_LIVE_CODEX)('verifies native tools, parallel threads, persistence and usage with the pinned app-server', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'superagent-live-')), data = new Map<string, unknown>(), events: RuntimeEvent[] = []
  const store: RuntimeStore = { get: <T>(key: string) => structuredClone(data.get(key)) as T | undefined,
    set: (key, value) => { data.set(key, structuredClone(value)) }, keys: prefix => [...data.keys()].filter(key => key.startsWith(prefix)) }
  let blocked = false, released = false, calls = 0
  let unblock!: () => void
  const gate = new Promise<void>(resolve => { unblock = resolve })
  const model = process.env.SUPERAGENT_LIVE_MODEL ?? 'gpt-6-astra'
  const make = () => {
    const rpc = new CodexRpc({ executable: process.env.SUPERAGENT_LIVE_CODEX!, cwd })
    rpc.on('request', message => console.log('Live server request:', message.method, message.params?.tool))
    rpc.on('notification', message => {
      if (message.method === 'error') console.log('Live protocol error:', JSON.stringify(message.params))
      if (message.method === 'item/completed') console.log('Live native item:', message.params?.item?.type)
    })
    const sessions = new CodexSessions({ store, connection: rpc, sandbox: 'read-only',
      prompt: () => 'You are testing a runtime. Follow only the test input. Never use shell, web, files, subagents or native tools. Use the supplied hold_test tool only when requested. Keep replies short.',
      tools: () => [{ name: 'hold_test', description: 'Wait for the test controller, then return the marker.', schema: z.object({}),
        execute: async () => { calls++; blocked = true; await gate; released = true; return { marker: 'PERSISTED-CEDAR-472' } } }],
      onEvent: event => { events.push(event); console.log('Live runtime event:', JSON.stringify(event)) } })
    return { rpc, sessions }
  }
  let active = make()
  const spec = { id: 'worker-live', cwd, role: 'worker' as const, model }
  try {
    await active.rpc.start()
    await active.sessions.ensure(spec)
    await active.sessions.deliver(spec.id, 'slow', 'Call hold_test exactly once, wait for its result, and reply with its marker.')
    await expect.poll(() => blocked, { timeout: 90000 }).toBe(true)
    await active.sessions.ensure({ ...spec, id: 'main-live', role: 'orchestrator' })
    await active.sessions.deliver('main-live', 'status', 'Do not call tools. Reply exactly STATUS-READY.')
    await expect.poll(() => events.find(event => event.requestId === 'status' && event.type === 'completed')?.text, { timeout: 90000 }).toContain('STATUS-READY')
    expect(released).toBe(false)
    unblock()
    await expect.poll(() => events.find(event => event.requestId === 'slow' && event.type === 'completed')?.text, { timeout: 90000 }).toContain('PERSISTED-CEDAR-472')
    expect(calls).toBe(1)
    const before = structuredClone(data.get(`runtime:codex:session:${spec.id}`)) as { threadId: string }
    await active.sessions.stop()
    active = make(); await active.rpc.start(); await active.sessions.ensure(spec)
    await active.sessions.deliver(spec.id, 'recall', 'Without using any tools, reply with the exact marker returned by hold_test in our previous turn.')
    await expect.poll(() => events.find(event => event.requestId === 'recall' && event.type === 'completed')?.text, { timeout: 90000 }).toContain('PERSISTED-CEDAR-472')
    expect((data.get(`runtime:codex:session:${spec.id}`) as { threadId: string }).threadId).toBe(before.threadId)
    expect(calls).toBe(1)
    const evidence = { at: new Date().toISOString(), model, persistentThreadReused: true, mainCompletedWhileWorkerBlocked: true,
      dynamicToolCalls: calls, usage: data.get(`runtime:codex:usage:${spec.id}`) ?? null }
    console.log('Live Codex evidence:', JSON.stringify(evidence))
    if (process.env.SUPERAGENT_LIVE_EVIDENCE) writeFileSync(process.env.SUPERAGENT_LIVE_EVIDENCE, JSON.stringify(evidence, null, 2))
  } finally { unblock(); await active.sessions.stop(); rmSync(cwd, { recursive: true, force: true }) }
}, 300000)

it.skipIf(!process.env.SUPERAGENT_LIVE_IMAGE)('verifies a native image generation artifact inside an independent worker workspace', async () => {
  if (!process.env.SUPERAGENT_LIVE_CODEX) throw new Error('SUPERAGENT_LIVE_CODEX is required')
  const cwd = mkdtempSync(join(tmpdir(), 'superagent-image-')), data = new Map<string, unknown>(), events: RuntimeEvent[] = []
  const store: RuntimeStore = { get: <T>(key: string) => structuredClone(data.get(key)) as T | undefined,
    set: (key, value) => { data.set(key, structuredClone(value)) }, keys: prefix => [...data.keys()].filter(key => key.startsWith(prefix)) }
  const rpc = new CodexRpc({ executable: process.env.SUPERAGENT_LIVE_CODEX, cwd })
  let artifactBytes = 0, nativeGeneration = false
  rpc.on('notification', message => { if (message.method === 'item/completed' && message.params?.item?.type === 'imageGeneration' && message.params.item.status === 'completed') nativeGeneration = true })
  const sessions = new CodexSessions({ store, connection: rpc, sandbox: 'workspace-write',
    prompt: () => 'You are verifying native image generation. Create exactly one image as requested, call runtime_native_artifacts to read its verified task-local path, call report_live_artifact with that path, and finish. The runtime imports the file; do not copy it with shell commands. Do not contact anyone. Do not use web or subagents. Do not substitute programmatic drawing for native image generation.',
    tools: () => [{ name: 'report_live_artifact', description: 'Validate the generated image in the task workspace.', schema: z.object({ path: z.string() }),
      execute: async args => {
        const { path } = z.object({ path: z.string() }).parse(args), resolved = realpathSync(path), local = relative(realpathSync(cwd), resolved)
        if (local.startsWith('..') || isAbsolute(local)) throw new Error('Artifact must be inside the task workspace')
        const bytes = readFileSync(resolved)
        if (bytes.length < 1000 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' && bytes.subarray(0, 3).toString('hex') !== 'ffd8ff') throw new Error('Expected a real PNG/JPEG image')
        artifactBytes = bytes.length; return { verified: true, bytes: artifactBytes }
      } }], onEvent: event => { events.push(event) } })
  try {
    await rpc.start(); await sessions.ensure({ id: 'worker-image-live', cwd, role: 'worker', model: process.env.SUPERAGENT_LIVE_MODEL ?? 'gpt-6-astra' })
    await sessions.deliver('worker-image-live', 'image-once', 'Generate one simple illustration of a blue ceramic teacup on a plain white background with the native image generation tool. Save the result in the task workspace and validate it with report_live_artifact.')
    await expect.poll(() => events.some(event => event.requestId === 'image-once' && ['completed', 'failed'].includes(event.type)), { timeout: 540000 }).toBe(true)
    expect(nativeGeneration).toBe(true); expect(artifactBytes).toBeGreaterThan(1000)
    if (process.env.SUPERAGENT_LIVE_EVIDENCE) writeFileSync(`${process.env.SUPERAGENT_LIVE_EVIDENCE}.image.json`, JSON.stringify({ at: new Date().toISOString(), nativeImageGeneration: true, artifactBytes, workspaceValidated: true }, null, 2))
  } finally { await sessions.stop(); rmSync(cwd, { recursive: true, force: true }) }
}, 600000)
