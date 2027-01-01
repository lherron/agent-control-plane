# Workflow and effects

## Sub-features

Task transitions, participant runs, evidence, obligations, actions and effects.

Source anchors (repo-relative): packages/acp-core/src/index.ts; tests/conformance/acp-workflow. Exact tracked surface inventory follows; a mapping is not a behavioral assertion.

- Surface: `package:acp-core`
- Surface: `package:acp-e2e`
- Surface: `route:GET /v1/wrkq/tasks @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/wrkq/tasks/:taskId @ packages/acp-server/src/routing/param-routes.ts`

## How to get to it

Discover `bun scripts/discover-acp.ts routes workflow`. Kernel automation is inspected with `prae agent schedule status`.

## Driving it

Run `bun test tests/conformance/acp-workflow` for source conformance. Run
`just verify` for the owned ephemeral gate. For a manual transition drive,
use a scratch workflow ledger with explicit actor, project and task, and keep effects inert. Set `WRKF_PRINCIPAL_REF` for the `wrkf` CLI.

## Gotchas

Use the workflow ledger for transition truth. ACP run rows record execution
correlation and cannot prove that a transition committed.

## Proven when

Capture transition before and after, the rejected invalid transition, and durable event IDs.
