/** Discovers an installed Codex and verifies its existing account without handling credentials. */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { CodexRpc, type CodexConnection } from './codex-rpc.ts'

export interface LocalCodexConfig { executable: string; model: string; version: string }
/** Exact builds exercised with dynamic tools, concurrent threads and persistent resume. */
export const VERIFIED_CODEX_VERSIONS = ['codex-cli 0.166.0-alpha.5.1', 'codex-cli 0.166.0', 'codex-cli 0.166.0-alpha.6', 'codex-cli 0.167.0'] as const
export function requireCodexVersion(version: string): void {
  if (!VERIFIED_CODEX_VERSIONS.some(known => known === version)) throw new Error('Installed Codex protocol version has not been verified by this runtime')
}
export function discoverCodex(preferred?: string): string {
  // A saved launcher may select a different account; never replace it with another installation.
  if (preferred !== undefined) {
    if (!isAbsolute(preferred) || !existsSync(preferred) || !statSync(preferred).isFile())
      throw new Error('Configured Codex executable must be an existing absolute file; restore it before reconnecting')
    return preferred
  }
  const name = process.platform === 'win32' ? 'codex.exe' : 'codex'
  const candidates = [process.env.CODEX_APP_RUNTIME_CLI_PATH,
    ...(process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(directory => join(directory, name)),
    join(homedir(), '.local', 'bin', name), '/opt/homebrew/bin/codex', '/usr/local/bin/codex',
    '/Applications/Codex.app/Contents/Resources/codex']
  const desktop = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin')
  if (desktop && existsSync(desktop)) candidates.push(...readdirSync(desktop).map(version => join(desktop, version, name)).filter(existsSync).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs))
  for (const file of candidates) if (file && isAbsolute(file) && existsSync(file) && statSync(file).isFile()) return file
  throw new Error('Local Codex executable was not found; install/sign in through the host application before connecting it')
}
export async function connectLocalCodex(cwd: string, saved?: Partial<LocalCodexConfig>, signal?: AbortSignal, observe?: (rpc: CodexConnection) => void): Promise<{ config: LocalCodexConfig; rpc: CodexConnection }> {
  const executable = discoverCodex(saved?.executable)
  const version = (await promisify(execFile)(executable, ['--version'], { windowsHide: true, timeout: 10000, signal })).stdout.trim()
  requireCodexVersion(version)
  const rpc = new CodexRpc({ executable, cwd })
  try {
    observe?.(rpc)
    await rpc.start(); signal?.throwIfAborted()
    const catalog: { id: string; model: string; isDefault?: boolean }[] = []
    let cursor: string | undefined
    do {
      const page = await rpc.request<{ data: typeof catalog; nextCursor?: string | null }>('model/list', { cursor })
      catalog.push(...page.data); cursor = page.nextCursor ?? undefined; signal?.throwIfAborted()
    } while (cursor)
    const model = saved?.model ?? catalog.find(item => item.isDefault)?.model ?? catalog[0]?.model
    if (model && !catalog.some(item => item.model === model || item.id === model)) throw new Error('Configured Codex model is no longer available')
    if (!model) throw new Error('No Codex model is available for the existing account')
    await probeCodex(rpc, cwd, model, signal)
    return { rpc, config: { executable, model, version } }
  } catch (error) { await rpc.stop(); throw error }
}
/** Tests an isolated no-tool turn before making a new backend routable. */
export async function probeCodex(rpc: CodexConnection, cwd: string, model: string, signal?: AbortSignal): Promise<void> {
  const { thread } = await rpc.request<{ thread: { id: string } }>('thread/start', { cwd, model, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only',
    config: { 'features.shell_tool': false, 'features.image_generation': false, 'features.apps': false, 'features.multi_agent': false, web_search: 'disabled' },
    dynamicTools: [], developerInstructions: 'Connection test only. Use no tools. Reply exactly READY.' })
  let turnId: string | undefined, text = ''
  await new Promise<void>((resolve, reject) => {
    let done = false
    const finish = (error?: Error) => {
      if (done) return; done = true; clearTimeout(timer); rpc.off?.('notification', listener); signal?.removeEventListener('abort', aborted)
      if (error && turnId) void rpc.request('turn/interrupt', { threadId: thread.id, turnId }).catch(() => {})
      error ? reject(error) : resolve()
    }
    const aborted = () => finish(new Error('Backend connection probe cancelled'))
    const listener = (message: { method?: string; params?: Record<string, any> }) => {
      if (message.params?.threadId !== thread.id) return
      if (message.method === 'item/completed' && message.params.item?.type === 'agentMessage') text += message.params.item.text ?? ''
      if (message.method === 'turn/completed') {
        const turn = message.params.turn
        text ||= turn.items?.filter((item: any) => item.type === 'agentMessage').map((item: any) => item.text ?? '').join('') ?? ''
        finish(turn.status === 'completed' && /^READY[.!。！]?$/i.test(text.trim()) ? undefined : new Error(`Backend model probe did not succeed (status=${String(turn.status)}, output_length=${text.length}); check local login and connectivity`))
      }
    }
    const timer = setTimeout(() => finish(new Error('Backend model probe timed out')), 60000)
    rpc.on('notification', listener); signal?.addEventListener('abort', aborted, { once: true })
    if (signal?.aborted) { aborted(); return }
    void rpc.request<{ turn: { id: string } }>('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Reply exactly READY.' }] })
      .then(result => { turnId = result.turn.id }, error => finish(error))
  })
}
