## agent-control-plane

ACP owns interface gateways, the workflow kernel, task and control-plane state,
the HTTP server, and operator dashboards.

Read the [invariants](architecture/INVARIANTS.md) before changing behavior.
Use the [documentation index](docs/README.md) for reference and runbook pages.
Mail delivery to seats lives in praesidium-kernel `modules/mail-delivery`, not here.
The ACP packages under `packages/` include HRC-facing clients and presentation.

## Build & deploy

Read `~/praesidium/build_deploy_guide.md` before building, installing, or promoting
ASP, HRC, or ACP. Push before canonical `just install`. Install and activation
are separate. Advance the ASP pin before installing HRC and verify
`runningEqualsInstalled` after HRC activation. Use the deploy recipes and check
fleet status when promoting across nodes.

## Validation

- Run `ASP_PROJECT=agent-control-plane just verify` for the full repository gate.
- Run `bun test tests/conformance/acp-workflow` before declaring ACP work done.
- Discover routes, packages and CLI commands with `bun scripts/discover-acp.ts --help`.
- Enablement lessons route through the [Agent enablement changelog](docs/agent-enablement-changelog.md).

## Repo Boundaries

Use published ASP and HRC package entry points. `bun run check:boundaries`
reports forbidden imports and identifiers. HRC-internal enrichment features must never become ACP coupling points.

Remote interface ingress may be forwarded through HRC, but HRC remains the placement and native-message authority. ACP must not derive logical node identity or create a second placement registry.

## ACP Server Lifecycle

After runtime changes, install from the canonical checkout, have ACP's Mable
primary restart the server, and verify that the intended revision is serving.
Use the [operations runbook](docs/operations-runbook.md) for service and validation procedures.

`ACP_REAL_HRC_LAUNCHER`, `HRC_RUNTIME_DIR`, `HRC_STATE_DIR` and the other env in
the ACP plist are **runtime contracts; do not rename them as part of
repo-ownership tidying.**

## Discord Gateway Validation

When changing Discord gateway behavior, smoke test with real Discord. Fake
clients and mocked channel objects are acceptable for automated tests but do
not count as manual smoke validation — verify in an actual channel/thread using
the installed gateway, real bot credentials, and live ACP/HRC services, and
report that result. If real Discord validation is blocked, say exactly what
blocked it; never present fake-client output as a successful smoke.

Use the [gateway-discord message flow](docs/gateway-discord-message-flow.md) for
the live smoke. Lifecycle event cards are observer projections, never authority.
See the [Discord event architecture](docs/discord-event-architecture.md).
