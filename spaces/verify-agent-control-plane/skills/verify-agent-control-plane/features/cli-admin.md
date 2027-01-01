# CLI and administration

## Sub-features

Commander commands, actors, interface bindings and input reconciliation.

Source anchors (repo-relative): packages/acp-cli/src/cli.ts; packages/acp-server/src/handlers/interface-bindings-create.ts. Exact tracked surface inventory follows; a mapping is not a behavioral assertion.

- Surface: `cli:acp [--actor --json --server]`
- Surface: `cli:acp admin []`
- Surface: `cli:acp admin contributions []`
- Surface: `cli:acp admin contributions reconcile [--actor --all-pending --input-application-id --json --server]`
- Surface: `cli:acp agent-pulpit []`
- Surface: `cli:acp agent-pulpit send [--actor --agent --binding --gateway-type --idempotency-key --json --lane-ref --project --sender-scope-ref --server --text]`
- Surface: `cli:acp run []`
- Surface: `cli:acp run cancel [--actor --json --project --run --server --table]`
- Surface: `cli:acp run show [--actor --json --project --run --server --table]`
- Surface: `cli:acp runtime []`
- Surface: `cli:acp runtime resolve [--actor --json --lane-ref --project --scope-ref --server --table]`
- Surface: `cli:acp send [--actor --contribution-fallback --contribution-semantics --idempotency-key --intent --json --lane-ref --meta --no-dispatch --project --scope-ref --server --table --text --wait --wait-interval-ms --wait-timeout-ms]`
- Surface: `cli:acp session []`
- Surface: `cli:acp session interrupt [--actor --json --lane-ref --project --scope-ref --server --session --table]`
- Surface: `cli:acp session list [--actor --json --lane-ref --project --scope-ref --server --session --table]`
- Surface: `cli:acp session reset [--actor --json --lane-ref --project --scope-ref --server --session --table]`
- Surface: `cli:acp session resolve [--actor --json --lane-ref --project --scope-ref --server --session --table]`
- Surface: `cli:acp session runs [--actor --json --lane-ref --project --scope-ref --server --session --table]`
- Surface: `cli:acp session show [--actor --json --lane-ref --project --scope-ref --server --session --table]`
- Surface: `package:acp-cli`
- Surface: `package:acp-server`
- Surface: `route:GET /admin/agents @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/admin/deployment-coherence @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/input-attempts/:inputAttemptId @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/runs/:runId @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/session-refs/events @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/sessions @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/sessions/:sessionId @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/sessions/:sessionId/events @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/sessions/:sessionId/runs @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/wrkq/projects/:project/timeline @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /admin/agents/:agentId/inspect @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/admin/contributions/reconcile @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/agent-pulpit/messages @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/inputs @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/runs/:runId/cancel @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/runtime/resolve @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/sessions/:sessionId/interrupt @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/sessions/reset @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/sessions/resolve @ packages/acp-server/src/routing/exact-routes.ts`

## How to get to it

Use `acp --help` and `acp admin interface binding --help` for installed syntax. The scratch helper uses explicit `--server`, `--actor verify-scratch`, and `--gateway verify-scratch-<pid>` to create then list an interface binding.

## Driving it

Run `bun scripts/verify-acp-scratch.ts` inside the owned environment (see SKILL.md). Inspect `binding-set`, `binding-list`, `interface-sqlite-persistence` and the 404 HTTP records. The helper exercises source CLI over real HTTP; separately run installed `acp --help` to establish installed surface availability.

The one-shot request-marker backfill and its hosted plan/apply routes were retired in 9889b66; there is nothing left to drive. Historical evidence stays on T-12366.

## Gotchas

Use explicit scratch bootstrap and route settings for write probes. An
installed help listing establishes command availability only.


## Proven when

Created and listed binding ids agree, the retired project route returns 404, and the scratch DB stays under the owned root. This proves the binding subset only.
