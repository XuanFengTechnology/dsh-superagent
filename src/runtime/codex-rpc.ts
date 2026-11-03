/** Bounded stdio JSON-RPC transport. Connection failure never resubmits a request. */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'

export interface RpcMessage { id?: string | number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code: number; message: string } }
export interface CodexConnection {
  request<T>(method: string, params: unknown): Promise<T>
  respond(id: string | number, result: unknown): void
  reject(id: string | number, message: string): void
  on(event: 'notification' | 'request' | 'disconnect', listener: (message: any) => void): unknown
  off?(event: 'notification' | 'request' | 'disconnect', listener: (message: any) => void): unknown
  stop(): Promise<void>
}
export interface CodexProcessOptions { executable: string; args?: string[]; cwd: string; env?: NodeJS.ProcessEnv; requestTimeoutMs?: number }
/** Multiplexes one child app-server connection and rejects ambiguous requests without replay. */
export class CodexRpc extends EventEmitter implements CodexConnection {
  private child?: ChildProcessWithoutNullStreams
  private sequence = 0
  private ended = false
  private readonly pending = new Map<string | number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  constructor(private readonly options: CodexProcessOptions) { super() }
  async start(): Promise<void> {
    if (this.child) throw new Error('Codex connection already started')
    const env = { ...(this.options.env ?? process.env) }
    // Do not attach an employee process to the launching desktop chat or its private tool pipe.
    for (const name of ['CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_TOOL_CALL_ID', 'CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE']) delete env[name]
    const child = this.child = spawn(this.options.executable, this.options.args ?? ['app-server', '--listen', 'stdio://'], {
      cwd: this.options.cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    })
    let buffer = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      if (Buffer.byteLength(buffer) > 64 * 1024 * 1024) { this.fail(new Error('Codex protocol frame exceeds limit')); child.kill(); return }
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1)
        if (!line.trim()) continue
        try { this.receive(JSON.parse(line) as RpcMessage) }
        catch { this.fail(new Error('Invalid Codex protocol response')); child.kill(); return }
      }
    })
    // Drain diagnostics without persisting credentials, prompts or tool output to application logs.
    child.stderr.resume()
    child.stdin.on('error', () => this.fail(new Error('Codex transport write failed')))
    child.on('error', () => this.fail(new Error('Codex process could not start')))
    child.on('close', () => this.fail(new Error('Codex connection closed; reconcile pending work before retry')))
    await this.request('initialize', { clientInfo: { name: 'xuanfeng_superagent', title: 'Superagent', version: '0.1.0' }, capabilities: { experimentalApi: true } })
    this.write({ method: 'initialized', params: {} })
  }
  private receive(message: RpcMessage): void {
    if (typeof message !== 'object' || message === null) throw new Error('Invalid message')
    if (message.method) { this.emit(message.id === undefined ? 'notification' : 'request', message); return }
    const pending = message.id === undefined ? undefined : this.pending.get(message.id)
    if (!pending) return
    this.pending.delete(message.id!); clearTimeout(pending.timer)
    if (message.error) pending.reject(Object.assign(new Error(message.error.message), { code: message.error.code }))
    else pending.resolve(message.result)
  }
  private write(message: RpcMessage): void {
    if (!this.child || this.ended || !this.child.stdin.writable) throw new Error('Codex connection is not available')
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }
  request<T>(method: string, params: unknown): Promise<T> {
    const id = `superagent-${++this.sequence}`
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Codex ${method} response timed out; execution outcome may be unknown`)) }, this.options.requestTimeoutMs ?? 60_000)
      this.pending.set(id, { resolve, reject, timer })
      try { this.write({ id, method, params: params as Record<string, unknown> }) }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error) }
    })
  }
  respond(id: string | number, result: unknown): void { this.write({ id, result }) }
  reject(id: string | number, message: string): void { this.write({ id, error: { code: -32601, message } }) }
  private fail(error: Error): void {
    if (this.ended) return
    this.ended = true
    for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(error) }
    this.pending.clear(); this.emit('disconnect', error)
  }
  async stop(): Promise<void> {
    if (!this.child) return
    const child = this.child
    if (child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { child.kill(); resolve() }, 5000)
      child.once('close', () => { clearTimeout(timer); resolve() })
      child.stdin.end()
    })
    this.fail(new Error('Codex connection stopped'))
  }
}
