import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { RemoteCodexConfig, SshWorkspaces } from '../src/runtime/remote-codex.ts'
import { CodexSessions } from '../src/runtime/codex-sessions.ts'
import { FakeCodex } from './fixtures/codex.ts'
// @ts-ignore The dependency-free endpoint is also shipped as a standalone Node executable.
import { RemoteFiles } from '../scripts/remote-codex-host.mjs'
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const temp = () => { const root = mkdtempSync(join(tmpdir(), 'remote-codex-')); roots.push(root); return root }
const hash = (v: string | Buffer) => createHash('sha256').update(v).digest('hex')
function harness() {
  const root = temp(), files = new RemoteFiles(join(root, 'remote')), rpc = new FakeCodex()
  const base = rpc.request.bind(rpc)
  rpc.request = async <T>(method: string, params: any) => {
    if (method === 'superagent/workspace') return { path: files.workspace(params.session) } as T
    if (method === 'superagent/upload') return files.upload(params) as T
    if (method === 'superagent/file') return files.metadata(params) as T
    if (method === 'superagent/read') return files.read(params) as T
    return base<T>(method, params)
  }
  const remote = new SshWorkspaces(rpc), cwd = join(root, 'local'); mkdirSync(cwd)
  const spec = { id: 'worker-owned', cwd, model: 'test-model', role: 'worker' as const }
  return { root, files, remote, rpc, spec }
}
it('transfers multi-chunk binary input/output without placing payloads in model context', async () => {
  const h = harness(), bytes = Buffer.alloc(1300000, 42), input = join(h.spec.cwd, 'report.bin')
  writeFileSync(input, bytes); const files = h.remote.files(h.spec)
  const remotePath = await files.upload(input); expect(readFileSync(remotePath)).toEqual(bytes)
  expect(await files.upload(input)).toBe(remotePath)
  const local = await files.download(remotePath); expect(readFileSync(local)).toEqual(bytes)
  expect(local.startsWith(join(h.spec.cwd, 'remote-artifacts'))).toBe(true)
  expect(h.rpc.calls).toHaveLength(0)
})
it('refuses cross-task, private-path, traversal and changed-file transfers', async () => {
  const h = harness(), a = hash('a'), b = hash('b'), dir = h.files.workspace(a), file = join(dir, 'result.txt')
  writeFileSync(file, 'original')
  expect(() => h.files.metadata({ session: b, path: file })).toThrow('outside')
  expect(() => h.files.workspace('../escape')).toThrow('Invalid')
  const metadata = h.files.metadata({ session: a, path: file }); writeFileSync(file, 'changed-longer')
  expect(() => h.files.read({ session: a, path: file, sha256: metadata.sha256, offset: 0 })).toThrow('changed')
  mkdirSync(join(dir, '.codex')); const secret = join(dir, '.codex', 'auth.json'); writeFileSync(secret, '{}')
  expect(() => h.files.metadata({ session: a, path: secret })).toThrow('outside')
  const p = { session: a, name: 'input', sha256: hash('abcd'), size: 4, offset: 0, data: Buffer.from('ab').toString('base64') }
  h.files.upload(p); expect(h.files.upload(p).complete).toBe(false)
  expect(() => h.files.upload({ ...p, data: Buffer.from('xx').toString('base64') })).toThrow('conflict')
  expect(() => h.files.upload({ ...p, name: '..' })).toThrow('Invalid')
  expect(() => h.files.upload({ ...p, offset: 3 })).toThrow('chunk')
})
it.skipIf(process.platform === 'win32')('rejects symlinks escaping the task workspace', () => {
  const h = harness(), id = hash('a'), outside = join(h.root, 'outside'); writeFileSync(outside, 'private')
  const link = join(h.files.workspace(id), 'link'); symlinkSync(outside, link)
  expect(() => h.files.metadata({ session: id, path: link })).toThrow('outside')
  const incoming = join(h.files.workspace(id), 'incoming'); mkdirSync(incoming)
  const p = { session: id, name: 'input', sha256: hash('abcd'), size: 4, offset: 0, data: Buffer.from('abcd').toString('base64') }
  symlinkSync(join(h.root, 'missing-private-file'), join(incoming, p.sha256 + '-input.partial'))
  expect(() => h.files.upload(p)).toThrow('refused')
})
it('uses the remote cwd but preserves local task identity and persistent native thread', async () => {
  const h = harness(), data = new Map<string, any>(), store = { get: <T>(k: string) => data.get(k) as T, set: (k: string, v: any) => { data.set(k, structuredClone(v)) }, keys: (p: string) => [...data.keys()].filter(k => k.startsWith(p)) }
  let actor: any
  const create = () => new CodexSessions({ connection: h.rpc, store, remote: h.remote, sandbox: 'workspace-write', prompt: () => 'Task scope.', tools: a => { actor = a; return [] }, onEvent: () => {} })
  const sessions = create(); await sessions.ensure(h.spec); await sessions.deliver(h.spec.id, 'first', 'Remember task')
  h.rpc.finish('thread-1', 'turn-1', 'completed', 'Done')
  expect(h.rpc.calls.find(c => c.method === 'thread/start')!.params.cwd).toBe(await h.remote.cwd(h.spec))
  expect(data.get('runtime:codex:session:' + h.spec.id).cwd).toBe(h.spec.cwd)
  expect(actor.files).toBeDefined(); await sessions.stop()
  const resumed = create(); await resumed.ensure(h.spec)
  expect(h.rpc.calls.filter(c => c.method === 'thread/start')).toHaveLength(1)
  expect(h.rpc.calls.find(c => c.method === 'thread/resume')!.params.threadId).toBe('thread-1'); await resumed.stop()
})
it('accepts only explicit operator SSH settings, rejecting option injection and secret config fields', () => {
  const valid = { transport: 'ssh', host: 'linda', executable: process.execPath, identityFile: join(temp(), 'key'), knownHostsFile: join(temp(), 'hosts'), endpointId: 'employee', model: 'test', version: 'codex-cli 0.166.0' }
  expect(RemoteCodexConfig.parse(valid).host).toBe('linda')
  expect(() => RemoteCodexConfig.parse({ ...valid, host: '-oProxyCommand=bad' })).toThrow()
  expect(() => RemoteCodexConfig.parse({ ...valid, token: 'forbidden' })).toThrow()
})
