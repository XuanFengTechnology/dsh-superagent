/** Stable extension surface for out-of-tree Source adapters and offline initialization. */
export type { SourceKind, SourceInstance, ContextMessage, ContextPart } from './sources/kind.ts'
export type { SourceHost, SourceContext, Health } from './sources/host.ts'
export { sourceContext } from './sources/host.ts'
export { record, family } from './kv.ts'
export { Store } from './app/store.ts'
export { SettingsSchema } from './policy.ts'
export { defaultPrompts } from './app/prompts.ts'
/** Standalone role defaults plus trusted source policy composition in complete session prompts. */
export const SOURCE_PROMPT_API = 1
/** Authenticated conversational agents retain human=false and support the complete request/reply lifecycle. */
export const SOURCE_PARTICIPANT_API = 1
/** Trusted Source adapters can bind scoped attachment/communication tools to managed sessions. */
export const SOURCE_TOOLS_API = 1
/** Portable session image/tool capability; legacy Agent-bound factories remain available. */
export const SOURCE_RUNTIME_TOOLS_API = 1
/** Exact historical tool-definition negotiation for resumed Codex sessions. */
export const SOURCE_TOOL_PROFILES_API = 1
/** Shared configurable routing and fresh Source authorization for installed backend attachment. */
export const SOURCE_BACKENDS_API = 1
export { routingPolicy, saveRoutingPolicy } from './runtime/routing.ts'
export type { BackendKind, WorkKind, RoutingPolicy } from './runtime/routing.ts'
export type { RuntimeSourceTools } from './sources/host.ts'
export type { RuntimeSession } from './runtime/ports.ts'
export type { SourceSessionTools } from './sources/host.ts'
export type { Tool } from './app/tools/tool.ts'
export * from './core/index.ts'
