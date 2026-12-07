# Workflow and effects

## Sub-features

Task transitions, participant runs, evidence, obligations, actions and effects.

Source anchors (repo-relative): packages/acp-core/src/index.ts; tests/conformance/acp-workflow. Exact tracked surface inventory follows; a mapping is not a behavioral assertion.

- Surface: `cli:acp action []`
- Surface: `cli:acp action triage [--actor --force --json --server]`
- Surface: `cli:acp task []`
- Surface: `cli:acp task run [--actor --agent --as --generation --harness --host-session-id --hrc-run-id --idempotency-key --json --lane-ref --launch-id --launch-runtime --resume --role --runtime-id --scope-ref --server --task]`
- Surface: `cli:acp task run-complete [--actor --as --evidence-ref --idempotency-key --json --outcome --run --server --summary]`
- Surface: `package:acp-core`
- Surface: `package:acp-e2e`
- Surface: `route:GET /v1/wrkf/ping @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/wrkq/tasks @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/wrkq/tasks/:taskId @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/workflow-participant-runs @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/workflow-participant-runs/:runId/complete @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/workflow-participant-runs/:runId/fail @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/wrkf/actions/launch @ packages/acp-server/src/routing/exact-routes.ts`

## How to get to it

Discover `bun scripts/discover-acp.ts routes workflow` and `acp task --help`. Kernel automation is inspected with `prae agent schedule status`.

## Driving it

Run `bun test tests/conformance/acp-workflow` for source conformance. Run
`just verify` for the owned ephemeral gate. For a manual transition drive,
use a scratch workflow ledger with explicit actor, project and task, and
keep effects inert. Set `WRKF_PRINCIPAL_REF` for the `wrkf` CLI. T-15954
installed a template with no effects in the dev-env ledger and started a run.
It completed that run through ACP's `POST /v1/workflow-participant-runs/:runId/complete`,
saw a stale `--expect-revision` refused, and committed the transition. Its
`drive.sh` and `wf.json` are in that task's artifact directory. A dev-env
server has no launcher, so creating a participant run answers 503
`HRC_LAUNCHER_UNAVAILABLE`.

## Gotchas

Use the workflow ledger for transition truth. ACP run rows record execution
correlation and cannot prove that a transition committed.

## Proven when

Capture transition before and after, the rejected invalid transition, and durable event IDs.
