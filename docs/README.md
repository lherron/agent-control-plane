# ACP documentation

Start with the [invariants](../architecture/INVARIANTS.md) for the rules that bind
and the [operations runbook](operations-runbook.md) for local operations and
validation.

## Architecture and contracts

| Document | Kind | Code | Grader |
| --- | --- | --- | --- |
| [Invariants](../architecture/INVARIANTS.md) | decisions | | |
| [Mobile and iOS gateway surface](mobile-gateway-surface.md) | guide | `packages/acp-server/src/c2/**`, `packages/acp-server/src/plugin-pages/**`, `packages/acp-server/src/mobile-*.ts`, `packages/acp-server/src/handlers/mobile*.ts`, `packages/acp-server/src/seat-restart-client.ts`, `packages/acp-server/src/serve-mobile-gateway.ts`, `packages/acp-server/src/mobile-auth/**`, `packages/gateway-ios/src/**` | `packages/acp-server/test/mobile-bearer-auth.test.ts`, `packages/acp-server/test/mobile-auth-store.test.ts`, `packages/acp-cli/test/mobile-auth-cli.test.ts`, `packages/acp-server/test/mobile-sessions-create.test.ts` |
| [Discord message flow and virtu testing](gateway-discord-message-flow.md) | guide | | |
| [Discord lifecycle event cards](discord-event-architecture.md) | guide | | |

## Operation and verification

| Document | Kind | Code | Grader |
| --- | --- | --- | --- |
| [Operations runbook](operations-runbook.md) | guide | `packages/acp-server/src/fitkit/**`, `packages/acp-server/src/store-commit-bus.ts`, `packages/acp-server/src/handlers/webhooks-wrkq.ts` | |
| [Retained ACP job history](ACP_JOBS_TASKS_USAGE.md) | guide | | |
| [Advancing producer tuples](producer-advance.md) | guide | | |
| [Suppression guard](SUPPRESSION_GUARD.md) | guide | | |
| [Agent enablement changelog](agent-enablement-changelog.md) | record | | |
| [ACP CLI usage](../packages/acp-cli/README.md) | guide | | |
| [ACP server usage](../packages/acp-server/README.md) | guide | `packages/acp-server/src/wrkf/**`, `packages/acp-server/src/server-config.ts`, `packages/acp-server/src/handlers/wrkq-tasks.ts`, `packages/acp-server/src/handlers/wrkq-project-timeline.ts`, `packages/acp-server/src/handlers/workflow-participant-runs.ts` | `packages/acp-server/test/wrkq-tasks-list.test.ts` |
| [Workflow kernel conformance suite](../tests/conformance/acp-workflow/README.md) | guide | | |
| [Flow preset scenarios](../scenarios/flow-presets/README.md) | guide | | |

The [ACP verification skill](../spaces/verify-agent-control-plane/skills/verify-agent-control-plane/SKILL.md)
maps source surfaces to verification steps and explains what each check can prove.
