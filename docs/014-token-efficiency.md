# 014 Token efficiency

This development build reduces repeated context and avoids a supervisor rewrite of complete standalone results. Routing selection remains local code: it does not introduce a separate classifier model request. Routes remain editable as described in [013 Runtime routing](013-runtime-routing.md).

## Result delivery

Workers can call `orchestrator_report` with `state: ready`, a concise internal evidence `summary`, and a complete user-facing `delivery_text`. They must verify requested actions and attachment delivery first. The host commits the report, result receipt and completion in one transaction using the existing Engine reply gate and durable outbox. A rejected destination rolls back completion. Source permissions, channel status, pause, ordering and transport retries remain enforced by the original delivery path. The response returns the actual receipt status, initially `pending`; queued does not mean delivered.

This path sends no `worker_report` relay to the main model. The existing context-only completion notice stays, and `orchestrator_read` on `ticket/<id>` shows `result_delivery` for the current assignment, with live receipt status. It does not repeat the full response in runtime instructions. Native tool-call/lifecycle guards prevent replay after worker completion. No new recipient selection or side-channel sending is introduced.

Omit `delivery_text` to retain supervisor delivery. It is refused for non-ready reports, follow-up answers, pending questions/inputs, PR claims and source-bound followed threads. Repository mode does not expose it. The host cannot prove arbitrary prose is factually complete; workers must use the normal review path when coordination or review remains necessary. Do not put internal evidence in the customer field.

## Measured static context

On 2026-11-04, a synthetic fixture captured the same standalone default prompt and core business tool surfaces as the xf.7 audit. Counts use `cl100k_base` as a proxy, compact JSON tool schemas, and one configured DSH backend. The after worker schema includes the new optional field. Results:

| Per-request surface | xf.7 | xf.8 | Reduction |
| --- | ---: | ---: | ---: |
| Main prompt | 1,685 | 1,083 | 35.7% |
| Main tool definitions | 3,940 | 3,765 | 4.4% |
| Main combined | 5,625 | 4,848 | 13.8% |
| Worker prompt | 1,141 | 776 | 32.0% |
| Worker tool definitions | 1,248 | 1,214 | 2.7% |
| Worker combined | 2,389 | 1,990 | 16.7% |

These are not billed DSH/Codex token counts. They exclude native host prompts/tools, Source identity/policy/tools, task context, history, tool returns, output/reasoning, images and message framing. Saved custom team prompts/overrides remain unchanged; their savings differ. The fixture uses a fixed synthetic GitHub login in the shared worker schema, consistently before/after; it does not measure a production employee.

The scripted native-host test records one main turn for dispatch and no additional main turn for a successful direct ready result; the existing supervisor path needs a result-handling turn. Actual model requests within a turn vary, and the worker must choose the new field for this saving. No real-business direct-versus-routed billing comparison or fixed monetary saving is claimed.

## Upgrade and limits

Default prompts and tool descriptions are shorter, with original Source authorization, explicit stops, agent participant identity, task ownership, recovery, pagination and full-length outputs preserved. Acknowledgements still precede substantial work, and normal questions/follow-ups remain responsive. Native contexts are not wiped to improve an apparent count; tool catalogs are not changed per message.

Tool-schema fingerprints include descriptions. Upgrading changes main and worker schemas even in repository mode, so existing native Codex threads require an explicit migration at an idle boundary; preserve history, receipts and unknown-work reconciliation. Do not delete state or silently create replacement threads. Cache hits depend on actual model/prefix behavior and are not guaranteed by session reuse. DSH source policies continue refreshing on every request. This is a local build, not a production employee migration.

Run typecheck, the platform suite, build and extension smoke. Native-host tests use a scripted peer; opt-in live-model and POSIX-only tests must be reported separately. Local before/after audit JSON and capture/count scripts are retained outside the public package as operator evidence.
