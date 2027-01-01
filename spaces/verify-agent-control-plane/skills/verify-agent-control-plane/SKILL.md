---
name: verify-agent-control-plane
description: Verify ACP capabilities using the project feature map, owned scratch services and explicit evidence limits. Use for ACP feature verification and coverage upkeep; service installation and activation remain owner controlled.
---

# Verify agent-control-plane

## Launch

Work from the agent-control-plane checkout. Read its AGENTS.md and `~/praesidium/build_deploy_guide.md` before building. Select the relevant [feature map](features/README.md); read only the families under test. The resident owns workflow/config/measurement/completion and install/service lifecycle. This skill grants no production mutation or external messaging authority.

For an owned scratch session, use `ACP_DEV_ENV_ROOT=/tmp/acpv-<unique-id> bash scripts/dev-env.sh run -- <command>` from the repository root. Use a fresh short root, never an existing/shared root. The wrapper provisions scratch HRC, ACP, agents, DBs and port, then reaps them. It runs source ACP with installed HRC/wrkq substrate; it does not prove a deployed ACP revision. Never bypass a harness boot guard; report the exact refusal and use an authorized runner.

## Doctor

Inspect `acp --help`, `"$(just --evaluate HRC_BIN)" server status --json` (retain only release sourceCommit/version fields), `bun --version`, `just --list` and `git rev-parse HEAD`. Keep installed version/SHA separate from source SHA; unknown installed provenance stays unknown. Do not print credentials or whole environment dumps.

Check that all DBs, sockets, assets, agents and catalog state resolve beneath the fresh scratch root and ACP uses its allocated loopback port, never 18470. dev-env's scratch `"$(just --evaluate HRC_BIN)" server serve` posts `server.started`/`server.stopped` to the `hrc-runtime` timeline of whatever wrkq it resolves: `HRC_WRKQ_DB`, else `WRKQ_DB`, which Bun auto-loads from the checkout's untracked `.env.local` (live) when the real env lacks it. T-11918 posted three false max3 start facts that way. Since d29c2df, dev-env pins both daemons to `<root>/db/wrkq.db`, pins `WRKQ_PROJECT_ROOT`, and empties every wrkq token variable. The scratch acp-server also runs `--no-env-file` with `ACP_MOBILE_AUTH_PATH=<root>/mobile-auth.json` and `ACP_MEDIA_STATE_DIR=<root>`. Keep the caller-side redirect anyway, so the wrapper's own processes never resolve live wrkq: launch every wrapper, including `just verify`, as `env -u HRC_WRKQ_DB -u HRC_WRKQD_TOKEN_FILE WRKQ_DB=<fresh /tmp scratch dir>/wrkq.db …`. Before driving, read the scratch daemons' exec-time environment for those keys only (`ps -E -ww -o command= -p <pid>`, filtered and with values redacted). Check the argv with plain `ps -ww -o command=`. Refuse the drive if any key is off-root or carries a token. Afterwards confirm that `prae project timeline hrc-runtime --type server.started --json` shows no entry after `<start>` for a scratch pid (seat PATHs need not carry `wrkp`). For a scratch C2 controller, set `ACP_C2_VESTA_SEAT` to a fixture seat, as [c2-cards](features/c2-cards.md) requires.

Dev-env sets `PRAESIDIUM_KERNEL_SOCKET` to the unbound `<root>/kernel.sock` for ACP and for the shell exports used by `run` and `env`. Kernel calls fail locally until a fixture is supplied. To use an owned fixture, start it first and set `ACP_DEV_ENV_KERNEL_SOCKET` to its absolute socket path, including a sibling scratch directory. Dev-env refuses the live endpoint and requires `env-down` before reusing a healthy scratch daemon with a different selection.

Every full-profile acp-server also polls Foundry residents every 30 s from boot. `ACP_DEV_ENV_ROOT` moves that registry to `<root>/foundry`, which is empty. Set it for any scratch acp-server launched outside dev-env, along with an isolated `PRAESIDIUM_KERNEL_SOCKET`.

`hrc` refuses a foreground daemon boot inside a Claude Code session (`CLAUDECODE`), so run every wrapper, `just verify` included, from a real terminal (ghostmux tab) and never unset the guard. When another seat has untracked or dirty files in the canonical checkout, its files would join the gate, and its own `just verify` would share the checkout's default dev-env root. Run the canonical gate in a scratch clone of the committed HEAD instead, installed with `LEFTHOOK=0 bun install --frozen-lockfile` as the post-push runner does. Review inherited config before boot: no production bot credentials, enabled schedules, hooks, recipients, a live Jobhunt base, the real HOME's Loggia plugin roots and cardo kernels, or primary ledger scope. If the requested path lacks a proven scratch override, block that drive and state the missing isolation boundary. Do not substitute a live server or ledger to make a gate pass.

## Drive

Run `just verify-feature-map` for structural coverage and `bun scripts/verify-feature-map.ts --self-test` for isolated rejection cases. These checks do not drive features.

Use `ACP_DEV_ENV_ROOT=/tmp/acpv-<unique-id> bash scripts/dev-env.sh run -- bun scripts/verify-acp-scratch.ts` for the narrow real HTTP/CLI/admin SQLite drive. The helper refuses absent/non-scratch state and production port; it records project create/read/conflict/missing plus HTTP health/unknown route. It uses source CLI and explicit scratch actor/project. Keep all fixtures and generated evidence outside this skill directory. The helper writes evidence under the scratch root; copy the report to an artifact directory outside the checkout before wrapper teardown, for example by running a small shell command that invokes the helper then copies `$ACP_DEV_ENV_ROOT/verify-evidence.json` to a preselected artifact path.

Run `ASP_PROJECT=agent-control-plane just verify` for the canonical owned gate. Do not weaken or reorder gates, put verify back in hooks, or bypass normal hooks. Other family drives and failure cases are documented in [features](features/README.md). Discord/mobile/auth/mail/viewers require their own real-path evidence; the helper's health response cannot stand in for it.

## Evidence

Retain exact command, exit code, timestamp, source SHA, separately observed installed SHA/version, scratch root/port and response shape/status. Correlate feature assertions with durable scratch records or rendered artifacts. Label each result **proven** (name the narrow behavior), **undriven** (name the prerequisite), or **source-only** (structural/static/suite evidence). A green aggregate gate never upgrades undriven maps to proven.

Return the pushed source SHA and zero-exit gate evidence to the resident. Report installed provenance separately. Only the owner performs installation and activation.

## Upkeep

Read the last upkeep pass with `prae project timeline agent-control-plane --type verify.upkeep --json`. Review changes since its recorded head against the current feature index, then drive each current feature map within its documented safe boundary. Record the result and any sub-features that still need source-only or live-owner evidence. Count feature maps with an observed drive and an assertion, including documented refusal-only drives. Inventory checks alone do not count as runtime drives.

Use `clean` for a completed pass with no map changes, `changed` for a completed pass with map changes, and `blocked` when a prerequisite prevents the pass from completing. An explicitly live-only sub-feature stays listed as undriven within its map. For a retired capability, follow the current ownership in the [feature index](features/README.md). The former ACP mail injector is outside the current pass and its evidence belongs to the mail-delivery module owner.

When a drive finds a fault in ACP itself, file it with the steps to reproduce it: `prae task create agent-control-plane/inbox/<slug> --kind bug --title "…" --description -`. Foundry's bug night picks work by that kind. Search the open tasks first, and comment on an existing task instead of filing a second one. Fix a fault in the feature map or a helper script in the pass itself.

For an assigned upkeep pass, record the evidence on the task and post one `verify.upkeep` project fact after verification and delivery:

```bash
prae project fact post agent-control-plane --type verify.upkeep \
  --task "$task" --action-id "verify-upkeep:$task" --summary "$summary" \
  --attr "outcome=$outcome" --attr "features=$features" --attr "driven=$driven" \
  --attr "head=$head" --attr "task=$task"
```

Use the measured counts and the source SHA from the pass. Read the fact back by its UUID. Foundry remeasures on upkeep facts or schedule ticks. Preserve historical blocked facts and leave schedule changes to the resident.

## Cleanup

Prefer the owning `dev-env.sh run` wrapper, whose EXIT trap reaps its registered processes and root. Copy evidence out before exit. On interrupted manual provisioning, use the same explicitly owned root with `bash scripts/dev-env.sh down` only after verifying its process registry belongs to this run. Never kill a live daemon or manipulate launchd. Report cleanup failure rather than claiming isolation.

## Helpers

Repo-relative executable helpers used here:

- `scripts/verify-feature-map.ts`: source inventory, map/index/link checks; `--inventory`, `--self-test`, and `--map-root <scratch-copy>` for isolated map validation. Reuse existing route/CLI/package discovery; does not read live DBs.
- `scripts/verify-acp-scratch.ts`: narrow real source CLI/HTTP/admin SQLite drive inside an already owned dev-env; refuses unsafe/missing overrides and writes scratch evidence.
- `packages/acp-cli/src/cli.ts`: source CLI used by the scratch helper; explicit server/actor/project overrides.
- `packages/wlearn/src/cli.ts`: local draft construction commands from the capabilities/learning map; no activation.
- `scripts/dev-env.sh`: existing owned scratch provisioning/teardown; use `run --` instead of leaving daemons running.
- `scripts/discover-acp.ts`: source surface lookup (`packages`, `cli`, `routes`, `all`). `adoption` requires explicit scratch path overrides for the state and interface stores; defaults address live data.

The documented gate is `just verify-feature-map`; [map index](features/README.md) explains the inventory boundary and manual coverage limits.
