# 玄凤科技 Superagent 基座

## 0.1.0-xf.8: fewer orchestration turns (local development build)

Standalone workers may provide a verified user-facing `delivery_text` with their ready report. Report, receipt and completion commit atomically through the existing outbox, without waking the main model to rewrite the result. Internal evidence stays separate, current source permission and retry rules still apply, and ambiguous/question/PR work retains supervisor delivery. Compact inherited prompts and resource descriptions reduce repeated input. See [measurement and migration limits](docs/014-token-efficiency.md). Native schema changes still require explicit session migration; no running employee is upgraded by this build.

## 0.1.0-xf.7: editable backend routing (local development build)

A DSH primary can discover/probe its installed local Codex on an explicit authorized request, retain it across restarts, and route workers through the same Engine/Store/Source/outbox. Single-backend DSH and Codex hosts remain supported. Category defaults are a versioned editable policy; explicit task choices override defaults, while existing tickets stay pinned. Shared worker reservations prevent two backends from doubling concurrency. `SOURCE_BACKENDS_API=1` exposes fresh Source authorization and policy helpers. See [routing operation](docs/013-runtime-routing.md). No production employee is migrated by this build.

## 0.1.0-xf.6: Codex runtime (local development build)

Adds `dsh-superagent/codex`, using the existing Engine, persistent Store, Effects, Outbox, routing/report tools and Source contracts. A pinned Codex app-server runs one persistent main thread and one thread per ticket, with journaled inputs, tool receipts and conservative recovery. Portable Source tools coexist with the legacy DSH interface. DSH's entry and task rules remain in place. See [runtime operation and limits](docs/012-codex-runtime.md). This change does not publish artifacts or migrate production employees.

## 0.1.0-xf.5: source attachment tools and source-specific reply limits

`SOURCE_TOOLS_API = 1` lets trusted, installed adapters register namespaced tools on current and future main/worker sessions, with normal worker lifecycle guards and disposal. Adapters remain responsible for current source authorization, content handling and delivery receipts; the generic core contains no provider endpoints or employee credentials. Standalone prompts no longer claim text-only delivery or a universal 100-word ceiling. Acknowledgement schemas accept up to 20,000 characters; the legacy Feishu policy is enforced only at its transport boundary. Other sources can deliver complete long replies. See `docs/010-source-session-tools.md`.

## 0.1.0-xf.4: authenticated agent communication

Trusted Sources can declare `human: false, participant: 'agent'` without treating a digital colleague as a notification bot or impersonating a person. The complete admission, reply and follow-up lifecycle preserves source scope, deduplication, pause and explicit stops. `SOURCE_PARTICIPANT_API = 1` lets adapters reject incompatible pairings before readiness. Standalone prompts preserve this distinction and avoid acknowledgement loops. See `docs/009-agent-participants.md`; its regression suite and built extension checks are release requirements. Production acceptance remains machine-specific.

This fork retains the upstream MIT license and DeepSeek Harness Team attribution. Original: https://github.com/deepseek-ai/dsh-superagent-prototype . Local adaptations Copyright (c) 2026 玄凤科技.

## Scope

The core adds opt-in `standalone: true` deployment for out-of-tree Sources, native absolute paths and an exported `dsh-superagent/extension` API. Default GitHub deployment remains compatible. Standalone does not write process-wide git configuration or CLI shims; disable the bundled GitHub/Feishu plugins and use the host's permissions. It does not provide OS file access isolation.

The Colleague enrollment/communication adapter is maintained separately. This package alone does not enroll or manage Colleague employees. No release of this core should be described as a completed employee migration.

## Install and maintain

Install the prebuilt plugin archive from this repository's Releases through a compatible DSH plugin installer. Every process references one installed plugin directory; use a separate DSH home, stateDir and workspace for each employee. Runtime peers must match the DSH version in the release manifest. No target-side TypeScript compilation is needed. Package managers may resolve declared JavaScript dependencies; this core contains no native addon of its own.

For source development: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `node scripts/platform-tests.mjs`, `pnpm build`, `node scripts/smoke.mjs`.

Releases run the platform matrix before publication. The matrix validates the core and built extension, not installed desktop apps or real production employee/model behavior. Windows excludes upstream POSIX shell fixture tests; those run on Linux and macOS. Specific test counts are available in each run. Pre-releases are candidates, never automatic production updates.

Daily upstream checks compare `upstream.json` with the official commit and DSH latest. A change opens one deduplicated review issue. It does not auto-merge or auto-deploy. Review changes in a branch, run checks and update the lock only after acceptance.

Windows acceptance on 2026-11-01 used the installed official DSH desktop CLI 0.2.1-rc.5 with two temporary private DSH homes pointing to the same plugin installation. Both orchestrators became ready, used distinct databases and sessions, and pausing/stopping the first left the second ready. No real employee or model task was used; this validates host mounting and process/state separation, not business execution or enrollment.

Before updating a running employee, wait for an idle maintenance boundary, back up its database, and retain its private identity/history. A database migration may make the old binary incompatible; restore the pre-upgrade backup when required. An intentional stop or unresolved tool result must never be bypassed by an updater.

## 0.1.0-xf.3: source-neutral standalone roles

Standalone mode now selects neutral task/role defaults in both main and worker sessions, rather than inheriting the repository-only mandate, coding-only proactive scope or mandatory pull-request delivery. It does not automatically assign a manager or other business job. Existing saved team sections, skills and explicit part overrides remain unchanged; default inherited parts change with the selected profile. Default GitHub/Feishu skills are omitted in standalone mode. Repository mode retains its upstream behavior.

The stable extension exports `SOURCE_PROMPT_API = 1`. Installed trusted Source plugins use `ctx.orchestrator.registerPromptSection(name, render)` to supply current authenticated identity and conduct on every model request, including complete prompts. Registration returns a disposer; missing/failed policy renderers fail closed. These dynamic policies are not saved into editable prompt history. Standalone workers and their subagents use a complete neutral prompt to avoid inheriting the coding-only DSH persona. Source adapters still enforce actual data and action permissions.

This is a core/plugin release, not an automatic upgrade of running employees. An upgraded source adapter must validate the API before enrolling a new identity, preserve existing role/configuration and cursor state, and use the external operator flow for role or access changes.
