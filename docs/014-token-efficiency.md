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

Thread-page reads also return a bounded excerpt index: at most 320 text characters per message and 6000 across the page, with fair allocation, original message IDs, full lengths and scoped message-read references. Originals and image references stay in the evaluation cache. Root/parent reads retain their original behavior. Text offsets still page the exact serialized index; metadata is additional. A 30-message fixture with about 20k characters each requires at most four index-result pages rather than over 150 full-text pages; reading a selected message reconstructs its exact original text. This measures a synthetic retrieval workload, not tokens or billed savings.

These admission reads serve inferred/proactive assessments. Explicit direct requests use the existing routing/worker path; this index must not be described as a universal change to every private-chat input.

Read state is isolated by both evaluation and trigger. A batch may contain multiple messages from the same conversation, each with a different Source snapshot or reply parent. Their loading state, errors, original text, images, allowed cursors and serialized result pages must not overwrite each other. Releasing the evaluation releases all of its trigger slots. This protects original-message fidelity without changing model instructions or tool definitions.

## On-demand conversation search for workers

Both DSH and Codex workers can discover a literal search resource by reading their existing `thread/<key>` resource through `orchestrator_read`. The new resource is described in that response rather than added to the static tool catalog, preserving existing native Codex tool-schema fingerprints. It also works for the main runtime. Recent-message navigation remains available alongside search.

Search covers only locally stored received trigger text in the selected conversation. It is not a complete platform chat archive, an outgoing-message log, image recognition or semantic search. Missing evidence should be checked through the Source's existing history tools. A matching historical statement may have been superseded: use the returned original-message and recent-thread references to check later corrections, revocations and current task state before acting.

Queries are literal, bounded to 200 characters, with SQL wildcard characters escaped; matching ignores ASCII case only. Results contain up to 320 characters around each match and exact UTF-16 original-text read offsets. Read an original at offset zero to obtain its neighbour references. The first page fixes an arrival-row boundary; subsequent pages use a row cursor so newly arriving messages, including backfilled older timestamps, do not shift the search page. This is not a frozen copy of mutable trigger text. Start a new search to include later arrivals. Every page rechecks the worker's current thread subscription/follow scope; search does not grant access to other conversations.

Default pages return eight hits and accept at most twenty. Retrieving a small index and then the needed original can reduce tool-result input compared with paging a whole conversation, but adds a lookup call and does not shorten native retained history. Tool definitions and stable model prefixes are unchanged by this addition; actual cache hits, billed usage and comprehension still require production measurements.

### Preserve immediate reply references

DSH and Codex task inputs now retain the immediate replied-to message: a preview of at most 160 characters and an original-read reference. The current Source supplies that relationship, including for non-Feishu conversations. A message being queued, previously delivered or present in the acceptance batch is not proof that the model remembers its contents; the short reference is retained on follow-ups as well. Full parent text is not injected. Routing notes remain separate from the source request.

Inline references and on-demand trigger/ticket-input reads apply the same current worker scope. A Source relationship does not grant access to another conversation. Ticket follows are reread from storage after asynchronous link lookup, so a revoked follow cannot supply a stale parent preview.

An employee's own sent messages, or older received messages, may not be present in the local trigger store. When the Source declares a reply parent and supports history reads, an unresolved reply includes a `source-parent/<trigger-id>` read resource. Both runtimes expose it through the existing `orchestrator_read`; no static tool description or schema is changed. Dispatch does not fetch this history. On demand, the host searches at most four Source parent pages per tool call and returns only the referenced message, with a continuation resource for a partial search. Missing/deleted/inaccessible content is not evidence that an earlier agreement never existed. Sources without this capability keep their existing behavior.

Source authorization is checked on each fetch, including continuation of cached text. The host also rechecks the worker's current scope before and after waiting for the Source. Readers are scoped to a session and trigger, with issued cursors and bounded state; a changed message/reference or expired snapshot requires restarting rather than concatenating different originals. Copy the response's canonical `resource` when following `next_offset`: it contains a snapshot identifier. The initial base resource accepts offset zero only and explicitly refreshes the snapshot; old parent-page continuations then fail instead of reading from the refreshed body. Returned text is paginated (4000 characters by default, at most 8000), and the source response uses explicit fields instead of forwarding an arbitrary history body. No fetched parent is inserted as a new incoming trigger or dispatched as new work.

The Codex fixture quotes an 11500-character parent using a 160-character preview, keeping the initial task input below 1200 characters; a separate fixture reads an employee's previously sent reply only after the worker requests it. These validate bounded delivery and navigation with a scripted peer, not a real model's comprehension or billing. Exact business references and recent corrections still need to be checked before acting.

### Browse Source history without a quoted message

Reading an accessible `thread/<key>` or `trigger/<id>` can also expose `history.read`, a `source-thread/<trigger-id>` entry point. This covers Source messages that are absent from the received-trigger store, including employee-sent replies. Discovery performs no history fetch. The employee adapter selects a recent bounded window, whereas another Source may provide an older topic page. Within each Source page, messages with valid timestamps are indexed newest-first so the first chunk can show recent corrections; messages without valid timestamps follow in their original order. This does not make an old Source page the newest page of the entire conversation. `source_initial_window` and `source_complete` report the available evidence, and unknown completeness remains unknown. This is a text/history navigation capability, not an assertion that images have been inspected.

The index defaults to eight messages and allows at most twenty, with at most 320 preview characters per message and a precise `source-message/` reference; identity metadata is additional. Follow `next_offset` using the canonical returned `resource` for more index entries on the same Source page. Only its last index chunk exposes the next Source-page resource. An original-text read returns only the chosen message, defaults to 4000 characters and allows at most 8000; it does not create a trigger or new task. Deleted text is withheld and arbitrary Source body fields are not forwarded.

Each navigation snapshot has a distinct identifier. Only issued page and message references can be read in the same session and ticket. Every index/original read refreshes Source authorization, compares the normalized Source page and its next cursor with the captured fingerprint, and rechecks current ticket scope after waiting. Changed pages require a new base read, so old offsets cannot splice into new content. A retained delivered/origin trigger alone grants no whole-conversation access: the anchor's primary thread must still be subscribed to or followed by the worker's ticket. The Source remains responsible for its external conversation boundary.

Only fingerprints, cursors and issued references are retained; full text is read from the Source on demand. Snapshots and retained page metadata are bounded, and an oversized Source page is rejected explicitly instead of silently dropping messages. A new `refresh_resource` read refreshes the Source view; an older snapshot cannot be assumed to contain later corrections. This adds a Source read when the model needs detail but avoids injecting unrelated history. No static tool definition or stable model prefix is changed, and provider cache/accounting still needs actual measurement.

## Codex runtime notice deltas

Previously every native Codex turn appended all saved runtime notices to developer instructions, including notices already marked applied. Unique receipt names made this prefix grow with completed work. New submissions include only unapplied notices as a frozen state-data suffix of that input. The trusted prompt, remote instructions and access checks still refresh normally. Notice names and text reach the model; version hashes stay in the durable journal.

The delta is saved before submission and its matching versions are marked applied only after native acceptance is confirmed. An unknown result reconciles against the exact frozen input; a newer notice version remains pending. Inputs written before this change keep their original reconciliation text. Cancellation before submission consumes no notice. No native thread, original log or tool-schema fingerprint is replaced by this change.

The 20-turn receipt fixture in `tests/codex-sessions.spec.ts` sends 109885 bytes of repeated notice text under the old scheme versus 13060 bytes of new notice suffixes, an 88.1% reduction in **newly submitted notice bytes**. Native retained history, other instructions, tool results and provider billing are outside this comparison. Cache hits and production savings still require actual measurements.

Removing notices from the developer prefix may itself cause a one-time cache change when upgrading. Subsequent receipt deltas no longer rewrite that prefix. The change does not switch an employee's main runtime or migrate existing DSH tasks to Codex.

## Optional DSH main-history epochs

`masterContextMaxChars` defaults to `0`, so this feature is disabled until an operator explicitly enables it. A capacity trial can start at `160000` serialized message characters, retaining `masterContextKeepTurns: 4`, with `masterContextMinTurns: 16` and `masterContextMinReductionPercent: 75`. The last two guards suppress frequent replacement and require a substantial size reduction; neither predicts future requests or establishes monetary savings. Characters include message metadata and are not provider tokens. Long recent turns or protected history can exceed the threshold; it is a high-water trigger, not a hard context limit.

The DSH main Session uses the native append-only log's `surfaceOp: replace` at the first admitted step of a new turn. Its ID, old message IDs, original transcript, pending inboxes, durable effects and send receipts remain intact. The model-visible prefix becomes a deterministic state index followed by complete recent turns and their original tool-call/result pairs. The head system message is retained; prompt and tool declarations are not rewritten on each message by this feature. Source policy continues refreshing through its existing mechanism. Workers and Codex primary/worker threads are unchanged.

The state index records pause, open ticket status and outstanding questions, the most recently ended tickets by end time, pending thread evaluations and pending sends. Bounded lists carry counts and current-resource references. It is not a complete semantic summary, permission to resume work, or an instruction to resend a pending reply. Earlier preferences, promises and evidence stay in the original transcript and can be recalled with `orchestrator_context_read`; current authority and status must be rechecked through existing tools. Unknown-producer/operator messages and unsuccessful or unfinished turns protect their history boundary, so automatic replacement can remain deferred until an explicit operator/native compaction handles them. Unresolved tool calls also prevent replacement.

Within an epoch this feature leaves history append-only. It records `beforeChars`, `afterChars`, reduction percentage, retained turns, completed-turn interval and deferred reasons in a bounded diagnostic journal. The logged replacement is authoritative after a crash; replay reconstructs the same surface, while delivery deduplication reads the unchanged full log. `orchestrator_context_read` pages original entries by sequence and character offset. Set `include_usage: true` to read provider-reported input/cache-read/cache-write/output accounting by model, for both the full-log baseline and the current epoch, even when replacement is disabled. Missing cache counters, missing assistant usage and attempts without accounting remain explicitly distinguishable; no token counts or prices are inferred from text length. These counters are evidence, not a complete invoice reconciliation.

A cache miss can cost much more than a hit, and replacement can make the next request more expensive. Sixteen **previously completed turns** is only a cooldown, not a promise of sixteen future requests; each turn can also issue several requests. Evaluate at least a complete epoch using actual cache hits/misses, output, failures, retries and history lookup costs before claiming savings. The arithmetic examples and their assumptions are in `docs/017-context-cost.md`. Disabling replacement again preserves the already committed log and epoch instead of silently restoring a large old context. No production migration or online savings is implied by the local tests.

### Locate original main-session evidence

`orchestrator_context_read` accepts an optional literal, case-insensitive `query` of at most 200 characters. It scans at most 2048 original events per call and returns short matching excerpts with exact `event_seq`/`offset` read references. Follow `next_before_seq` with the same query to continue. The search covers this main Session's transcript only, not all external chat archives; normal pagination remains available.

The 2048-event limit applies to navigation/search. Explicit `include_usage: true` additionally reads the full log for accounting as before.

Reasoning, replacement copies and the recall tool's own parameters/results are excluded from search. A tool result whose call origin is outside the scan window remains unsearched; the response reports the count, up to three example sequences, and `complete: false`. A partial or empty result is not proof that a commitment never existed. Each result retains the original text-read path and does not rewrite model history or task state.

In the 60-turn fixture, locating old evidence by newest-first browsing requires 23 tool-result pages; keyword lookup takes one and returns less than 5% of those serialized result characters. This is a navigation-output comparison, not provider-token accounting or a quality/billing guarantee.
