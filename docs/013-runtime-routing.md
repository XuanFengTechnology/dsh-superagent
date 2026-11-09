# Configurable runtime routing

Implemented in `0.1.0-xf.7`. Superagent owns admission, identity, business state, acknowledgements, input journals and result delivery. DSH/Codex execute native sessions behind that shared host. The native Codex requirements and recovery constraints in [012](012-codex-runtime.md) continue to apply.

## Routing policy

Initial policy (a configuration default, not an assertion about future model capabilities):

```json
{"revision":0,"routes":{"standard":"dsh","deep":"codex","image":"codex","cad":"codex","complex":"codex"}}
```

The main agent classifies work; `RoutedExecutor` selects the configured route. A direct explicit task request such as “这个任务交给 Codex” takes precedence. Quoted instructions and simple negated/explanatory mentions are excluded. Classification is semantic via `work_kind`, with text heuristics only when it is omitted. Categories describe the task, not the provider's permanent capabilities.

If only one backend is configured, supported work uses it regardless of category defaults. An explicitly requested or configured but offline backend produces an error instead of silently selecting another engine. Configured and available are separate states; a disconnect after side effects must not cause replay elsewhere.

`execution.backend` and `execution.workKind` persist on each ticket. Follow-ups, retries and recovery retain that backend. Legacy unlabeled tickets belong to their original primary. Changing defaults affects future tickets only. Do not rewrite ownership of running/unknown work.

Main tools:

- `runtime_backends`: read configured/available backends and policy revision.
- `runtime_routing_update`: on “以后生图默认用 DSH”, supply the source trigger ID, current `base_revision` and changed category mappings. The store checks revisions and records a request receipt. Identical retries return the original result; conflicting reuse is rejected.
- `runtime_backend_attach`: on “接入本机 Codex”, verify the installed runtime and existing account before registration. Already connected backends are reused.

Trusted operator code may import `routingPolicy` and `saveRoutingPolicy` from the extension entry, using the employee Store. Chat tools require a fresh participant request, explicit current admission, unpaused scope and a Source-provided live authorizer. Reauthorization after a probe prevents a revoked request from registering a backend. Notifications, backlog and quotations do not authorize configuration. Every main turn reads the latest policy; worker prompts omit management instructions.

Ordinary conversation can be answered by the main session when its backend matches the current standard route or is the sole backend. Otherwise the main agent routes the answer as standard work and coordinates acknowledgement/delivery. Customer messages keep one employee identity; backend names are diagnostic information, not routine handoff announcements.

## Connection and background work

The DSH primary discovers native Codex through a saved path, desktop runtime environment, PATH and known desktop installation directories. It checks the pinned protocol, paginates the model catalog and runs an isolated read-only/no-tool READY probe with existing login. Only executable/model/version are persisted in `runtime:backends:codex`. No credentials are collected or copied; no package installation, privilege changes or supervisor restarts occur.

Optional backend recovery starts after DSH receipt. Missing Codex does not keep DSH offline. Codex workers use separate durable effect queues and share one `WorkerSlots` reservation pool with DSH. Each ticket has a persistent native thread; receipt and outbox continue during work. Disconnects retain unknown outcomes for reconciliation. Explicit reconnect or restart restores saved configuration and histories.

DSH-hosted Codex workers receive portable Source tools and guards, including authorized attachments. Transcripts are read from the ticket's actual backend. Identity, conversation grants and delivery IDs remain shared. A DSH worker opened with a Codex-owned ticket ID cannot use its business tools.

## Supported combinations and limits

From xf.12 an operator can add `"fallbacks":{"codex":"dsh"}` to `runtime:routing-policy` at a backed-up deployment boundary. Category updates preserve this field. If the preferred backend is disconnected or unavailable, a new unbound task can use the configured, ready fallback; its execution records both `backend` and `fallbackFrom`. An explicit preference can use the authorized fallback, but an exclusive backend requirement waits. No configured fallback retains previous refusal behavior. Existing bindings (including pending, running, failed or unknown work) never move between engines, and a fallback task stays on its selected backend after the preferred backend recovers. Fallback is one hop and does not certify tool capabilities.

From xf.15 routed load uses the Codex backend's connection-aware active-work count. A failed startup with existing Codex tickets must not make the status endpoint fail or prevent the DSH source from accepting new unbound work. Connected sessions that are still executing remain counted even while the backend is unavailable; existing effects and uncertain work remain pinned for reconciliation.

For a configured Codex fallback, a failed native turn opens the unavailable state for future tasks; the failing task retains its failure and original backend. Transport loss or startup failure also makes fallback eligible. Recovery retries the existing pinned connector after 60/120/240 seconds, capped at 300 seconds, and requires its real readiness probe to succeed. Healthy connections incur no periodic model probes. Before replacing a live connection after a failed turn, other running tasks drain; disconnected sessions reconcile their existing native histories. Shutdown cancels retries. There is no automatic cross-backend replay of already submitted work, and a connection failure first discovered after assignment must be reconciled on that assigned backend.

| Deployment | Behavior |
| --- | --- |
| DSH primary only | DSH executes all supported categories |
| Codex standalone only | Codex executes all supported categories |
| DSH primary plus local Codex | Editable category routes and explicit per-task choice |
| DSH primary plus operator-provisioned SSH Codex (xf.10) | Same routing and journals; native execution on the destination, task-scoped file transfers |

Automatic discovery is **DSH primary → installed local Codex**. From xf.10 an operator may provision a pinned SSH endpoint; existing attach/recovery reuses that verified selection, while chat cannot pick arbitrary remote hosts or keys. See `docs/016-remote-codex.md`. The Codex-only entry has no DSH process connector and reports that limitation; do not describe it as a supported reverse migration.

A text probe establishes session connectivity, not image generation, image input or FreeCAD installation. Those depend on the selected account and installed tools. Optional Codex workers use `workspace-write` and leave dynamic-tool image input disabled; native image outputs use the verified artifact path in 012. Model, workspace, schema and CLI protocol changes require verification/migration. Upgrading an existing xf.6 Codex main changes its tool schema and is rejected until explicitly migrated, retaining the old history and outstanding work. Changing routing policy alone does not change schemas.

## Validation

`tests/runtime.spec.ts` drives DSH connection, Codex work, continued receipt, policy updates, a second DSH task, ownership guards, reports and shared replies. `tests/runtime-routing.spec.ts` covers single-backend behavior, explicit overrides, policy durability/conflicts/replay, task pinning and shared slots. `tests/local-codex.spec.ts` tests probes/cancellation and optionally the installed account (`SUPERAGENT_LIVE_LOCAL_CODEX=1`, optional `SUPERAGENT_LIVE_MODEL`). Tests use isolated state and send no customer messages.

Run typecheck, platform tests, build and built-extension smoke. Windows excludes existing POSIX-only deployment/environment/service-script fixtures; report opt-in live checks separately. Production migration still requires checking active/unknown work and preserving the consumer cursor and native session history.
