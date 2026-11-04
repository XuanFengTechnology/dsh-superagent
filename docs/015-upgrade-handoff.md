# Upgrading a routed installation

This is the generic handoff for the local `0.1.0-xf.9` source baseline. A source checkout or local commit is not a published release or evidence that an installation has been upgraded. Record installed core, Source extension, native transport, host and backend CLI versions separately.

## Preserve continuity

Inventory the operator's identity, authorization, state directory, main session, settings/prompt revisions, routing policy, Tickets, assignments and outbox. A waiting Ticket is not a failed execution. Reconcile running or uncertain submissions and side effects before restarting; do not blindly replay them. Pause the supervisor, verify process/lock release and retain the transport's lease isolation interval. Back up private state under its existing permissions.

Upgrade in versioned directories and retain one verified rollback version. Keep credentials, business databases and conversations out of source archives. Preserve main and durable worker session references; attachment must not create a new identity or reset business consumption cursors. Rollback must account for work after the switch, not overwrite current state with a stale snapshot.

Routing is operator configuration, not an immutable ranking of model capabilities. Preserve explicit choices, policy revisions and existing task backend pins. One available backend handles supported work; attaching another does not move existing tasks. Automatic attachment currently means a DSH host attaching local Codex; do not infer an automatic DSH connector for a Codex-only host.

Worker permissions are operator-owned. Preserve sandbox and verified image capability through `runtime:codex:worker-options`; chat-based routing changes must not widen permissions. CLI compatibility is limited to tested versions. See [Codex runtime](012-codex-runtime.md), [routing](013-runtime-routing.md) and [token efficiency](014-token-efficiency.md).

## Build and acceptance

Use the pinned package manager and lockfile:

```sh
pnpm install --frozen-lockfile
pnpm typecheck
node scripts/platform-tests.mjs
pnpm build
node scripts/smoke.mjs
```

Keep [agent participant](009-agent-participants.md) and [Source session tool](010-source-session-tools.md) regressions. Run the extension and native transport's own tests, and verify the built extension in the actual host's embedded runtime with host peers. A system Node import or cross-compilation does not establish host compatibility. Report platform/environment skips separately.

Confirm authorization, same-session continuation after restart, main-session availability during a blocked worker, durable receipt, pending outbox handling and single-consumer behavior. Test attachments within the actual authorization boundary. Dynamic tool image output, direct image input and native viewing are separate capabilities; file generation is separate from successful delivery. Preserve these distinctions in evidence.

## Transfer and record

A full-history `git bundle create <archive>/dsh-superagent.bundle main` lets another machine recover unpublished local commits. Verify and clone the bundle, compare HEAD to the manifest and run `git fsck`. Record the upstream URL before changing the clone's bundle origin to the normal remote. An incremental bundle requires prerequisite history and is not a standalone handoff.

Record full source revisions, package SHA-256, OS/architecture, prior/next version matrix, sanitized test results and timestamps, untested behavior, and rollback steps. One-off migration/cleanup scripts are historical records, not a generic installer. Deployment-specific employees and private platform logic belong in the external Source repository.
