# Cache-aware context cost

Reducing input length is useful for attention, latency and context capacity. It does not by itself prove a lower bill. A short cold prefix can cost more than a much longer cached prefix. Context replacement should happen at deliberate boundaries, then keep the new prefix stable while messages append.

## Anonymized observed rates

The 2026-11-09 through 2026-11-15 usage export contained these two `deepseek-flash` price bands, in CNY per million tokens. These are historical observations for the arithmetic benchmark, not a current tariff guarantee. Account identifiers, keys, conversation data and the source export are intentionally absent from this repository.

| Band | Input cache hit | Input cache miss | Output |
| --- | ---: | ---: | ---: |
| A | 0.02 | 1 | 4 |
| B | 0.04 | 2 | 8 |

Both bands charge a miss 50 times the hit rate. Use the actual model and rate applicable to each request; do not average the two bands or infer Codex subscription/API economics from them.

## Reproducible comparison

Let `L` be the old removable prefix length, `S` the new replacement prefix length, `N` the number of model requests until the next replacement, and `h` the fraction of the new prefix that hits after warm-up. These are **tokens**, not characters, user messages or turns. A tool loop can make several requests in one turn.

With hit/miss rates `H`/`M` per token, `K` cold requests and one-time extra cost `A`:

```text
keep  = N × L × H
reset = min(N,K) × S × M
      + max(0,N-K) × S × (h × H + (1-h) × M)
      + A
```

The comparison above assumes the old prefix is fully cached, a conservative baseline for an already warm long session. A real report uses measured old hits and misses. `A` includes any paid summary generation, extra historical reads, output tokens, retries and paid tools. A deterministic local state summary has no additional model request, but its input tokens remain part of `S`.

Add unchanged system prompts, tool schemas, new input and normal output to **both** totals. They cancel from an absolute saving but still belong in total spend and percentage savings. The thread text budget is only one input component; batch triggers, ticket cards, image references, native session history and worker sessions also contribute.

For `L=500,000`, `S=20,000`, band B, one cold request, then fully cached replacement:

| Model requests in this epoch | Keep old prefix | Replace once, then append |
| ---: | ---: | ---: |
| 1 | ¥0.0200 | ¥0.0400 |
| 2 | ¥0.0400 | ¥0.0408 |
| 3 | ¥0.0600 | ¥0.0416 |
| 8 | ¥0.1600 | ¥0.0456 |
| 32 | ¥0.6400 | ¥0.0648 |

Input length falls 96%, but the first request costs twice as much; this scenario becomes cheaper on request 3. With two cold requests it becomes cheaper on request 5. At 90% subsequent hits the eight-request total is ¥0.07304. At only 50% hits it is ¥0.1828, more than keeping the old prefix. The steady-state hit fraction must exceed `25/49 ≈ 51.02%` in this particular length/rate example before any finite warm period can recover the cold-start expense. Resetting on every request never recovers it.

Paid summaries change the result: an additional cached 500k-token read plus 2k output tokens costs ¥0.036 and moves the example to request 4. If that summary's 500k input is cold, its ¥1.016 cost moves recovery to request 55. Fetching old text locally is not itself an API charge; injecting it into a model and generating another response is.

These assumptions are executable in `tests/context-cost.spec.ts` with both price bands, warm-up delays, partial hits, summaries, history retrieval, output and shared costs:

```sh
pnpm exec vitest run tests/context-cost.spec.ts
```

## Cache behavior and rollout thresholds

DeepSeek documents prefix matching and two possible patterns: appending to the same prefix may reuse the previous request, while varying the suffix may need multiple requests before a common prefix is persisted. Cache construction takes time and hits are best effort. Therefore `K=1` and `h=1` are optimistic scenarios, not guarantees. Read the actual `prompt_cache_hit_tokens` and `prompt_cache_miss_tokens` fields. [DeepSeek context caching documentation](https://api-docs.deepseek.com/zh-cn/guides/kv_cache/)

Use the following starting policy for cost evaluation, separately from correctness and hard capacity limits:

1. Keep system text, tool ordering and the replacement summary stable within an epoch. Do not rewrite a rolling summary or reorder old messages on every request.
2. A 160k-character high-water mark is a context-size guard, not a cost break-even threshold. Trigger replacement only at a safe turn boundary. Measure actual token counts before interpreting that number as money saved.
3. For the 500k-to-20k example, require at least an eight-request planning horizon, check both `K=1` and `K=2`, and a conservative 90% warm hit fraction before calling the change a cost optimization. These are evaluation defaults, not hardcoded runtime settings or a universal minimum. Recalculate for the measured lengths/rates. One-shot conversations may never repay a cold start.
4. Do not reset again just to improve a text-count metric. If the new prefix remains cold, diagnose timestamp injection, volatile status, tool schema/order changes, summarization churn and cache build delay. Hard capacity or correctness requirements can still justify replacement; report their cost separately.
5. Collect request-level input hit/miss, output, model/rate band, tool charges, retry count, latency/first-token delay, epoch ID, replaced range, retained size and history-read count. Unknown usage is **unknown**, never zero. Keep raw private text and identifiers out of telemetry and this repository.
6. Compare total billed cost per completed useful reply across matched workloads and at least one whole epoch. Include failed requests and lookup-driven follow-up calls. Validate old commitments, referenced details, later corrections, explicit stop/pause and revoked source access alongside cost. A cheaper wrong answer does not pass.

The arithmetic suite does not send provider requests and cannot establish online savings or response quality. A rollout report must separate measured billing from the counterfactual model, state sample size and warm-up assumptions, and retain the ability to disable replacement without deleting raw session history.
