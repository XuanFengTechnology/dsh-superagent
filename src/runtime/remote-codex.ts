/** Operator-provisioned SSH backend; secrets stay in SSH/Codex's own stores. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { CodexRpc, type CodexConnection } from './codex-rpc.ts'
import { connectLocalCodex, probeCodex, requireCodexVersion, type LocalCodexConfig } from './local-codex.ts'
import type { RuntimeFiles, SessionSpec } from './ports.ts'

export const RemoteCodexConfig = z.object({
  transport: z.literal('ssh'), host: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
  executable: z.string().refine(isAbsolute), identityFile: z.string().refine(isAbsolute),
  knownHostsFile: z.string().refine(isAbsolute), endpointId: z.string().min(1),
  model: z.string().min(1), version: z.string().min(1),
}).strict()
export type BackendCodexConfig = LocalCodexConfig | z.infer<typeof RemoteCodexConfig>
export interface RemoteWorkspaces {
  cwd(spec: SessionSpec): Promise<string>
  files(spec: SessionSpec): RuntimeFiles
  instructions(spec: SessionSpec): string
}
const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
const MAX = 100 * 1024 * 1024, CHUNK = 512 * 1024

/** Transfers task files over the existing authenticated RPC stream, outside model context. */
export class SshWorkspaces implements RemoteWorkspaces {
  private paths = new Map<string, string>()
  constructor(private readonly rpc: CodexConnection) {}
  async cwd(spec: SessionSpec): Promise<string> {
    if (!this.paths.has(spec.id)) {
      const result = await this.rpc.request<{ path: string }>('superagent/workspace', { session: hash(spec.id) })
      this.paths.set(spec.id, result.path)
    }
    return this.paths.get(spec.id)!
  }
  instructions(spec: SessionSpec): string {
    return `\nThis Codex worker executes on a remote host. Native shell/view_image and generated files use ${this.paths.get(spec.id)}. Source attachment tools automatically transfer authorized originals and outputs. Paths returned by runtime_native_artifacts are already on the Source host and can be sent directly. Do not use the Source host's workspace path for native shell commands.`
  }
  files(spec: SessionSpec): RuntimeFiles {
    return {
      upload: async (path, signal) => {
        signal?.throwIfAborted()
        const original = await realpath(path), before = await stat(original)
        if (!before.isFile() || before.size > MAX) throw new Error('Remote upload exceeds file limit')
        const bytes = await readFile(original, { signal }), after = await stat(original)
        if (bytes.length !== before.size || after.mtimeMs !== before.mtimeMs) throw new Error('Upload input changed')
        const sha256 = hash(bytes), name = basename(original).replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100) || 'file'
        let result: { path: string; complete: boolean } | undefined
        for (let offset = 0; offset < bytes.length || offset === 0; offset += CHUNK) {
          signal?.throwIfAborted()
          result = await this.rpc.request('superagent/upload', { session: hash(spec.id), name, sha256, size: bytes.length,
            offset, data: bytes.subarray(offset, offset + CHUNK).toString('base64') })
        }
        if (!result?.complete) throw new Error('Remote upload was not confirmed')
        return result.path
      },
      download: async (path, signal) => {
        signal?.throwIfAborted()
        const meta = await this.rpc.request<{ size: number; sha256: string; name: string }>('superagent/file', { session: hash(spec.id), path })
        if (!Number.isSafeInteger(meta.size) || meta.size < 1 || meta.size > MAX || !/^[a-f0-9]{64}$/.test(meta.sha256)) throw new Error('Invalid remote file metadata')
        const chunks: Buffer[] = []
        for (let offset = 0; offset < meta.size; offset += CHUNK) {
          signal?.throwIfAborted()
          const result = await this.rpc.request<{ data: string }>('superagent/read', { session: hash(spec.id), path, sha256: meta.sha256, offset })
          const chunk = Buffer.from(result.data, 'base64')
          if (chunk.length !== Math.min(CHUNK, meta.size - offset)) throw new Error('Incomplete remote file')
          chunks.push(chunk)
        }
        const bytes = Buffer.concat(chunks)
        if (hash(bytes) !== meta.sha256) throw new Error('Remote file checksum mismatch')
        const directory = join(spec.cwd, 'remote-artifacts', meta.sha256)
        await mkdir(directory, { recursive: true, mode: 0o700 })
        if (await realpath(directory) !== join(await realpath(spec.cwd), 'remote-artifacts', meta.sha256)) throw new Error('Local transfer directory contains a symlink')
        const local = join(directory, basename(meta.name).replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100) || 'file')
        const tmp = join(directory, `.transfer-${randomUUID()}`)
        await writeFile(tmp, bytes, { flag: 'wx', mode: 0o600, signal }); await rename(tmp, local)
        return local
      },
    }
  }
}
export async function connectCodex(cwd: string, saved?: BackendCodexConfig, signal?: AbortSignal, observe?: (rpc: CodexConnection) => void): Promise<{
  config: BackendCodexConfig; rpc: CodexConnection; remote?: RemoteWorkspaces
}> {
  if (!saved || !('transport' in saved) || saved.transport !== 'ssh') return connectLocalCodex(cwd, saved, signal, observe)
  const config = RemoteCodexConfig.parse(saved)
  requireCodexVersion(config.version)
  const rpc = new CodexRpc({ executable: config.executable, cwd, args: [
    '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'IdentitiesOnly=yes',
    '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes',
    '-o', `UserKnownHostsFile=${config.knownHostsFile}`, '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-i', config.identityFile,
    config.host, 'superagent-codex',
  ] })
  try {
    observe?.(rpc)
    await rpc.start(); signal?.throwIfAborted()
    const hello = await rpc.request<{ endpointId: string; version: string; protocol: number }>('superagent/info', {})
    if (hello.endpointId !== config.endpointId || hello.version !== config.version || hello.protocol !== 1) throw new Error('Remote backend identity or protocol changed')
    const remote = new SshWorkspaces(rpc), probe = { id: 'connection-probe', cwd, role: 'worker' as const, model: config.model }
    await probeCodex(rpc, await remote.cwd(probe), config.model, signal)
    return { config, rpc, remote }
  } catch (error) { await rpc.stop(); throw error }
}
