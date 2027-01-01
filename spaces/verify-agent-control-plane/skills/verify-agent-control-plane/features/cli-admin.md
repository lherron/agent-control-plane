# CLI and administration

## Sub-features

Commander commands, actors, interface bindings and pulpit posts.

Source anchors (repo-relative): packages/acp-cli/src/cli.ts; packages/acp-server/src/handlers/interface-bindings-create.ts. Exact tracked surface inventory follows; a mapping is not a behavioral assertion.

- Surface: `cli:acp [--actor --json --server]`
- Surface: `cli:acp admin []`
- Surface: `cli:acp agent-pulpit []`
- Surface: `cli:acp agent-pulpit send [--actor --agent --binding --gateway-type --idempotency-key --json --lane-ref --project --sender-scope-ref --server --text]`
- Surface: `package:acp-cli`
- Surface: `package:acp-server`
- Surface: `route:GET /admin/agents @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/admin/deployment-coherence @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/session-refs/events @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/wrkq/projects/:project/timeline @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /admin/agents/:agentId/inspect @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/agent-pulpit/messages @ packages/acp-server/src/routing/exact-routes.ts`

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
