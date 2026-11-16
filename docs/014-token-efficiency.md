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

## Recent admission context

Admission initially renders only selected messages near the trigger, its loaded reply parent, the opening of the loaded window and the latest corrections. Other loaded messages no longer produce repeated preview stubs. Selected thread text has a 12000-character budget; the trigger, batch cards, ticket cards, image references, system/tool definitions and existing model history are separate, so this is not a total input-token cap. Missing or cut details retain scoped read references and explicit gap counts.

A Source may return `initialWindow: true` with a bounded recent first page. The core then stops eager paging and keeps its cursor for on-demand reads; older Sources retain their existing paging behavior. One reader is retained per trigger/evaluation so the Source can freeze a snapshot that includes corrections present when assessment begins. New page reads resolve current Source configuration and authorization. Already returned text remains in the evaluation cache. Unknown references and conflicting summaries require original-history checks; a partial window is not evidence that an earlier agreement never existed.

This reduces newly injected history while the model session remains append-only. It does not erase a long existing model prefix or guarantee lower charges. The optional capacity mechanism below is separate.

## Optional DSH main-history epochs

`masterContextMaxChars` defaults to `0`, so this feature is disabled until an operator explicitly enables it. A capacity trial can start at `160000` serialized message characters, retaining `masterContextKeepTurns: 4`, with `masterContextMinTurns: 16` and `masterContextMinReductionPercent: 75`. The last two guards suppress frequent replacement and require a substantial size reduction; neither predicts future requests or establishes monetary savings. Characters include message metadata and are not provider tokens. Long recent turns or protected history can exceed the threshold; it is a high-water trigger, not a hard context limit.

The DSH main Session uses the native append-only log's `surfaceOp: replace` at the first admitted step of a new turn. Its ID, old message IDs, original transcript, pending inboxes, durable effects and send receipts remain intact. The model-visible prefix becomes a deterministic state index followed by complete recent turns and their original tool-call/result pairs. The head system message is retained; prompt and tool declarations are not rewritten on each message by this feature. Source policy continues refreshing through its existing mechanism. Workers and Codex primary/worker threads are unchanged.

The state index records pause, open ticket status and outstanding questions, the most recently ended tickets by end time, pending thread evaluations and pending sends. Bounded lists carry counts and current-resource references. It is not a complete semantic summary, permission to resume work, or an instruction to resend a pending reply. Earlier preferences, promises and evidence stay in the original transcript and can be recalled with `orchestrator_context_read`; current authority and status must be rechecked through existing tools. Unknown-producer/operator messages and unsuccessful or unfinished turns protect their history boundary, so automatic replacement can remain deferred until an explicit operator/native compaction handles them. Unresolved tool calls also prevent replacement.

Within an epoch this feature leaves history append-only. It records `beforeChars`, `afterChars`, reduction percentage, retained turns, completed-turn interval and deferred reasons in a bounded diagnostic journal. The logged replacement is authoritative after a crash; replay reconstructs the same surface, while delivery deduplication reads the unchanged full log. `orchestrator_context_read` pages original entries by sequence and character offset. Set `include_usage: true` to read provider-reported input/cache-read/cache-write/output accounting by model, for both the full-log baseline and the current epoch, even when replacement is disabled. Missing cache counters, missing assistant usage and attempts without accounting remain explicitly distinguishable; no token counts or prices are inferred from text length. These counters are evidence, not a complete invoice reconciliation.

A cache miss can cost much more than a hit, and replacement can make the next request more expensive. Sixteen **previously completed turns** is only a cooldown, not a promise of sixteen future requests; each turn can also issue several requests. Evaluate at least a complete epoch using actual cache hits/misses, output, failures, retries and history lookup costs before claiming savings. The arithmetic examples and their assumptions are in `docs/017-context-cost.md`. Disabling replacement again preserves the already committed log and epoch instead of silently restoring a large old context. No production migration or online savings is implied by the local tests.
