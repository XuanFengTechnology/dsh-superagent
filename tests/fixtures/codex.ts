/** Scriptable Codex app-server peer; history outlives individual connections. */
import { EventEmitter } from 'node:events'
import type { CodexConnection } from '../../src/runtime/codex-rpc.ts'
export interface FakeTurn { id: string; status: string; items: any[]; error?: { message: string } }
export class FakeCodex extends EventEmitter implements CodexConnection {
  calls: { method: string; params: any }[] = []
  replies = new Map<string | number, any>()
  threads = new Map<string, { id: string; turns: FakeTurn[] }>()
  sequence = 0
  loseStart = false
  earlyAccepted = false
  failResume = false
  async request<T>(method: string, params: any): Promise<T> {
    this.calls.push({ method, params })
    if (method === 'thread/start') {
      const thread = { id: `thread-${this.threads.size + 1}`, turns: [] }; this.threads.set(thread.id, thread); return { thread } as T
    }
    if (method === 'thread/resume') {
      if (this.failResume) { this.failResume = false; throw new Error('Temporary resume failure') }
      const thread = this.threads.get(params.threadId); if (!thread) throw new Error('Unknown thread'); return { thread } as T
    }
    if (method === 'thread/turns/list') return { data: this.threads.get(params.threadId)!.turns, nextCursor: null } as T
    if (method === 'turn/start') {
      const turn = { id: `turn-${++this.sequence}`, status: 'inProgress', items: [{ type: 'userMessage', id: `item-${this.sequence}`, content: params.input }] }
      this.threads.get(params.threadId)!.turns.push(turn)
      if (this.earlyAccepted) this.emit('notification', { method: 'turn/started', params: { threadId: params.threadId, turn } })
      if (this.loseStart) { this.loseStart = false; throw new Error('Response lost after server accepted input') }
      return { turn } as T
    }
    if (method === 'turn/interrupt') { this.finish(params.threadId, params.turnId, 'interrupted'); return {} as T }
    if (method === 'model/list') return { data: [{ id: 'test-model', model: 'test-model' }], nextCursor: null } as T
    throw new Error(`Unexpected RPC method ${method}`)
  }
  finish(threadId: string, turnId: string, status = 'completed', text = ''): void {
    const turn = this.threads.get(threadId)!.turns.find(turn => turn.id === turnId)!
    turn.status = status; if (text) turn.items.push({ type: 'agentMessage', text })
    this.emit('notification', { method: 'turn/completed', params: { threadId, turn } })
  }
  call(threadId: string, tool: string, args: unknown, callId = `call-${++this.sequence}`): string {
    const turn = this.threads.get(threadId)!.turns.at(-1)!
    this.emit('request', { id: callId, method: 'item/tool/call', params: { threadId, turnId: turn.id, callId, tool, arguments: args } }); return callId
  }
  respond(id: string | number, result: unknown): void { this.replies.set(id, result) }
  reject(id: string | number, message: string): void { this.replies.set(id, { error: message }) }
  async stop(): Promise<void> { this.emit('disconnect', new Error('Stopped')) }
}
