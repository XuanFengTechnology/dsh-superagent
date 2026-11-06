/** Runtime-neutral session identity, tool images, and durable execution events. */
import type { Tool } from '../app/tools/tool.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
export type SourceAgent = Agent | RuntimeSession

export interface RuntimeImage { data: Uint8Array; mediaType: string; name?: string }
/** Trusted Source tools call these only after authorizing the original attachment/task. */
export interface RuntimeFiles {
  upload(path: string, signal?: AbortSignal): Promise<string>
  download(path: string, signal?: AbortSignal): Promise<string>
}
export interface RuntimeSession {
  id: string
  runtime: 'codex' | 'dsh'
  /** Requests the previously published Source tool definitions for a resumed thread. */
  toolProfile?: 'compat-v1'
  files?: RuntimeFiles
  /** Returns a model-visible image result; it must not claim to have inspected the image. */
  image(input: RuntimeImage): Promise<{ imageUrl: string } | { native: unknown }>
}
export type RuntimeToolFactory = (session: RuntimeSession, ticketId?: string) => Tool[]
export interface SessionSpec { id: string; cwd: string; role: 'orchestrator' | 'worker'; model?: string }
export interface RuntimeArtifact { path: string; mediaType: string; bytes: number; sha256: string }
export interface RuntimeEvent {
  sessionId: string
  requestId: string
  turnId?: string
  type: 'accepted' | 'completed' | 'interrupted' | 'failed' | 'unknown'
  text?: string
  error?: string
  artifacts?: RuntimeArtifact[]
  artifactErrors?: string[]
}
/** Ephemeral public progress only; never includes tool arguments, output or reasoning. */
export interface RuntimeActivity {
  sessionId: string
  requestId: string
  turnId: string
  phase: 'working' | 'searching' | 'writing' | 'running' | 'tool_done' | 'tool_failed' | 'done' | 'failed'
}
export interface RuntimeStore {
  get<T>(key: string): T | undefined
  set(key: string, value: unknown): void
  keys(prefix: string): string[]
  atomic?<T>(work: () => T): T
  afterCommit?(work: () => void): void
}
export interface SessionRuntime {
  ensure(spec: SessionSpec): Promise<void>
  deliver(sessionId: string, requestId: string, text: string, authorize?: () => void): Promise<void>
  holds(sessionId: string, requestId: string): boolean | Promise<boolean>
  interrupt(sessionId: string, keepQueue?: boolean): Promise<void>
  status(sessionId: string): 'idle' | 'running' | 'unknown'
  stop(): Promise<void>
}
