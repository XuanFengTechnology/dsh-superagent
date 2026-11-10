# Codex runtime operation

Local implementation: `0.1.0-xf.6`, 2026-11-03. This is a standalone Source host, not a replacement for the DSH web panel or repository/Feishu integrations.

## Entry and ownership

Import `CodexHost` from `dsh-superagent/codex` (or built `lib/codex.js`). Install this checkout's dependencies with the pinned pnpm lock, then run `pnpm typecheck` and `pnpm build`. Shared modules still use some DSH npm libraries; no DSH process is started. The platform employee launcher lives in its private Source adapter repository.

```ts
const host = new CodexHost({
  stateDir: '/absolute/private/employee-state',
  workspace: '/absolute/private/employee-workspace',
  model: 'gpt-6-astra',
  process: { executable: '/absolute/pinned/codex' },
  sandbox: 'workspace-write',
  imageInput: false,
})
// Register the authorized Source, trusted prompt sections and portable tools here.
// Populate verified Source identity/settings before starting.
await host.start()
// The enclosing launcher must dispose its Source and stop host on host.failure.
```

Use independent absolute state/workspace paths per employee. Workers use `<stateDir>/work/<ticket-workspace>` by default, or the configured absolute `executor.directory`. The state directory has a process lock and `runtime:kind=codex`; an existing DSH database is rejected rather than silently reinterpreted. Role model, workspace and native tool-schema changes require an explicit migration of affected persistent sessions. Existing DSH setup remains separate.

The local `SOURCE_TOOL_PROFILES_API=1` candidate can retain an explicitly supplied historical Source tool profile on a resumed thread: it recomputes the complete definitions and uses that profile only when its digest exactly matches the saved digest. It never rewrites that digest. Current tools are used for new threads, and an unknown schema still fails closed. Source adapters must implement the matching historical profile and maintain its authorization; a matching schema alone does not establish behavior or host isolation. Old threads do not acquire newly added tools through this mechanism. No production rollout is implied by this local API.

The exact verified protocol builds are **codex-cli 0.166.0-alpha.5.1**, **0.166.0**, **0.166.0-alpha.6**, and **0.167.0**, using stdio app-server with `experimentalApi=true`. The 0.167.0 build passed real API Key authentication with `gpt-6.1-sol` on macOS arm64 (2026-11-10): one dynamic-tool call, a main-thread reply while its worker was blocked, same-thread recall after restarting app-server, and usage/cache reporting. Other versions remain rejected. Dynamic tools and per-turn `collaborationMode.settings.developer_instructions` are version-sensitive. Pin the executable and validate its protocol before upgrading. An explicitly configured launcher must remain an existing absolute file; it is never replaced by a discovered installation, which could select a different account. `thread/start`, `thread/resume`, `thread/turns/list`, `turn/start`, `turn/interrupt`, native turn/item events and `item/tool/call` implement the adapter. Follow-ups queue durably instead of relying on steer semantics.

For API-only transport acceptance on a host with the built module and its dependencies, run `node scripts/verify-codex-transport.mjs /absolute/lib/codex.js /absolute/codex-api /private/evidence.json`. This opt-in probe uses synthetic threads and an in-memory runtime store, verifies API Key authentication, and archives only its own test threads. It does not load a business Source or use an employee database.

## Business behavior

The xf.10 remote connector additionally verified the notarized macOS ChatGPT-bundled **0.166.0-alpha.6** on Linda: real native shell/dynamic-tool execution, binary transfers, persistent thread recall after SSH/app-server restart, usage reporting and native image generation/import. This does not change already pinned versions on other hosts. Treat signature acceptance as a destination-specific prerequisite; do not replace a rejected Developer ID signature with ad-hoc signing to get an old binary running.

- Engine, Store, Effects, Outbox, MasterAssessor, routing/acknowledgement/report/reply tools, source authorization and prompt composition are shared with DSH. The adapters translate runtime facts, not the business state machine.
- One persistent main thread and one persistent worker thread per ticket. A busy worker does not occupy main-thread execution or Source receipt. A received input is durable before its receipt cursor advances. Acknowledgement and results use the existing outbox; a native completed turn alone never completes a ticket.
- Every input receives current trusted instructions and Source identity. Context notices are saved without waking the main thread, then added to its next turn; `context_delivery` stays `pending` until native acceptance confirms that update.
- Stable request IDs, content fingerprints and tool receipts prevent automatic re-execution of duplicate inputs/tool calls. A lost response is reconciled against native history. Missing evidence or an in-flight tool receipt remains unknown and requires inspection. There is no unconditional retry of image generation, writes or sends.
- Connection loss changes health to error and notifies the enclosing launcher, which must stop the Source and let its supervisor restart. Startup resumes native histories before normal work. A process restart cannot resume a tool halfway through its execution; it can resume the task using history, reports, artifacts and delivery receipts.
- Usage events retain input/output/cache counts. Persistent thread history supports continuity; it does not guarantee a cache hit on every request.
- Trusted Sources may register for their own worker's ephemeral runtime activity through `registerRuntimeActivity(source, listener)`. The feed contains only session/request/turn identifiers and a small public stage enum; it excludes reasoning, commands, tool arguments and output, is not persisted, and does not itself send a message or complete a ticket. On disconnect a Source should let stale indicators expire rather than infer that an uncertain worker completed.

Main threads use read-only sandboxing and disable native shell, image generation, apps and web search. Native nested agents are disabled; task concurrency is owned by the shared worker scheduler. Worker native tools use the configured Codex sandbox, account and installed capabilities. These settings are not OS isolation or a generic policy wrapper around arbitrary third-party MCP servers. Provision only the intended capabilities in the employee's existing Codex environment.

`SOURCE_RUNTIME_TOOLS_API=1` provides `RuntimeSession.image()` for portable image inputs. The DSH bridge resolves its current model/attachment capability; Codex uses dynamic-tool image content only when `imageInput` was explicitly enabled after verification. Images, video previews, file identity/version, authorization and sends remain owned by the Source adapter. Native image generation and model image-input support must be checked independently on each destination host.

Completed native image bytes (PNG/JPEG/WebP, at most 20 MiB) are imported into the owning worker's `artifacts` directory with immutable names and content hashes. `runtime_native_artifacts` exposes verified paths to reporting and Source attachment tools, even when a model's shell-copy command is unavailable. An image-producing turn without a completed report receives a durable continuation referencing those existing files; it does not rerun generation. This is artifact custody, not a relaxation of the native shell sandbox. Other native tools still require a correctly provisioned host environment.

## Shutdown and recovery

Stop receipt, revoke the online lease and abort Source work before `host.stop()`. Shutdown interrupts active turns, preserves queued inputs and journals, bounds transport shutdown and closes the state lock. Stale assignment inputs are cancelled on revalidation. Unknown inputs block their thread until inspected; they are not treated as a successful result or reset to queued.

Before replacing an existing consumer: inspect in-flight tasks and uncertain outputs, retain a private backup, stop the old consumer, preserve its verified identity and business cursor, initialize a separate Codex state directory, run model/tool probes, and only then enable the new consumer. Device ACK is not a substitute for the business cursor. Never run two consumers for the same employee, reset progress, or copy authentication contents into configuration/Git.

## Verification

`node scripts/platform-tests.mjs` runs the existing platform-aware suite; Windows excludes the repository's three POSIX fixture suites. `tests/codex-host.spec.ts` exercises the real shared SQLite/Engine/tool/outbox flow; session tests cover deduplication, response loss, native failure, notices, revocation and restoration.

On Windows DESKTOP-4FJ68BE with the pinned CLI and `gpt-6-astra`, live verification confirmed dynamic tool execution, a main reply while the worker tool was blocked, same-thread recall after restarting app-server, usage/cache evidence, and a native generated image imported/validated in the task workspace (1,377,442 bytes). This does not certify another host or image-input capability. Native shell testing exposed an existing Windows sandbox provisioning access error; the runtime's image importer succeeds without changing that sandbox, but general shell execution still requires fixing the destination host's environment. No platform/customer message was sent by these tests.

Live tests are explicit opt-in and use the existing local Codex login/model allowance:

On 2026-11-06, the isolated `tests/codex-activity-live.spec.ts` passed with this Windows machine's Codex CLI `0.166.0-alpha.6` and `gpt-6-astra`: a synthetic dynamic tool call produced working, running, tool-completed and terminal activity without including the synthetic input. This verifies this native session's event path, not a production employee, the platform client, or other CLI versions.

```powershell
$env:SUPERAGENT_LIVE_CODEX = 'C:\absolute\pinned\codex.exe'
$env:SUPERAGENT_LIVE_MODEL = 'gpt-6-astra'
pnpm exec vitest run tests/codex-live.spec.ts
pnpm exec vitest run tests/codex-activity-live.spec.ts
# Optional native image generation test:
$env:SUPERAGENT_LIVE_IMAGE = '1'
pnpm exec vitest run tests/codex-live.spec.ts -t 'native image generation artifact'
```

Supply the host's working proxy environment when required; do not hard-code an operator's proxy into shared code. Desktop connectivity does not establish connectivity for a newly spawned CLI. `SUPERAGENT_LIVE_EVIDENCE` optionally writes safe verification metrics to an operator-chosen path. The test uses a temporary workspace and no platform/customer messages. Production migrations are tracked separately in the owning Source adapter's deployment records.

Operator deployment may set runtime:codex:worker-options to an explicit sandbox and verified imageInput flag for routed Codex workers. Defaults remain workspace-write and false. Only these two validated fields are accepted; chat attachment/routing tools cannot edit them. Preserve the employee's existing authorization during migration and verify model image input before enabling it. Apply changes at a stopped boundary and explicitly migrate any existing native sessions whose permissions change.

On Julian Mac arm64 (2026-11-04), the official CLI 0.166.0 / gpt-6-astra passed dynamic tools, concurrent main/worker execution, persistent restart recall and native image generation/import (1,006,070 bytes). Direct image input and native view_image recognized a synthetic two-color fixture, while dynamic-tool image output did not pass visual recognition. Routed deployment therefore keeps imageInput false and uses the Source adapter's verified native-viewer path, which downloads under current authorization and reports image_loaded:false until the native viewer actually inspects the file. These capability checks are independent; successful generation does not certify dynamic image input.
