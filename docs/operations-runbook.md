---
id: agent-control-plane/operations-runbook
title: ACP Operations Runbook
kind: runbook
authority: descriptive
status: active
visibility: internal
provenance: authored
---

# ACP operations runbook

Operational doctrine for running, restarting, and inspecting the local
`acp-server` process and its embedded gateways.

## Server lifecycle

`acp-server` runs under launchd as `com.praesidium.acp-server` (source plist
`launchd/com.praesidium.acp-server.plist`, installed to
`~/Library/LaunchAgents/com.praesidium.acp-server.plist`). The `acp` binary
itself is `bun link`ed from `packages/acp-cli`; `just install` rebuilds,
republishes the ACP package set, and updates the main-checkout links — it
does **not** reload launchd on its own.

Standard restart doctrine (`acp server restart` is Mable primary only; anyone
else asks `mable@<project>:primary`):

```bash
just install
acp server restart
acp server status
```

`ACP_REAL_HRC_LAUNCHER=1` and the embedded `HRC_RUNTIME_DIR`/`HRC_STATE_DIR`
env in the ACP plist tell `acp-server` to spawn real HRC client paths against
the locally-running HRC daemon.

`acp server restart` (`packages/acp-cli/src/server-runtime.ts#runServerCommand`)
detects whether the process is launchd-supervised. For a loaded job it signals the old process with
`launchctl kill SIGTERM` so ACP can finish card actions for up to 10 seconds.
After 13 seconds with the same PID it warns and falls back to
`launchctl kickstart -k`. A direct forced kickstart normally allows only five
seconds on max3. Use `acp server restart` for routine restarts. If KeepAlive
hasn't started a replacement, ACP requests a plain kickstart. Success requires
`/health` to report a new PID matching the loaded job within 15 seconds.
A plain `acp server stop` under launchd supervision is
refused with a pointer to `launchctl unload -w ~/Library/LaunchAgents/<label>.plist` for a real stop. If it is **not**
launchd-supervised (e.g. a manual foreground/daemon run for dev), `restart`
stops the tracked process by pid file and re-daemonizes it directly.

Other `acp server` subcommands:

- `acp server start [--foreground|--daemon]` — refuses to start if a daemon
  is already responsive at the configured endpoint; otherwise kickstarts the
  launchd service if supervised, else forks the process itself.
- `acp server stop [--timeout-ms <ms>] [--force]` — only meaningful when not
  launchd-supervised.
- `acp server status [--json]` — reports `running`, `pid`, `pidAlive`,
  `pidPath`, `endpoint`, `endpointResponsive`.
- `acp server health` — hits the endpoint and exits non-zero if unresponsive.
- `--no-discord` / env `ACP_DISABLE_DISCORD_GATEWAY=1` /
  `ACP_SERVER_NO_DISCORD=1` — start the HTTP server without the embedded
  Discord gateway.

Default endpoint `http://127.0.0.1:18470` (`ACP_HOST`/`ACP_PORT`; `ACP_HOST`
accepts a comma-separated bind-host list, e.g. `127.0.0.1,<tailnet-ip>` in
the shipped plist).

## Config and secrets

Most runtime config is plain environment variables baked into the launchd
plist's `EnvironmentVariables` dict (`ACP_HOST`, `ACP_PORT`,
`ACP_STATE_DB_PATH`, `ACP_INTERFACE_DB_PATH`, `ACP_COORD_DB_PATH`,
`ACP_RUNTIME_DIR`, `ACP_LOG_PATH`,
`ACP_REAL_HRC_LAUNCHER`, `HRC_RUNTIME_DIR`, `HRC_STATE_DIR`, `ASP_AGENTS_ROOT`,
`ASP_HOME`, `ASP_PROJECT`, job-flow-exec allowlist vars, etc.). These are
runtime contracts — do not rename them casually. `acp server restart`
restarts the loaded job without re-reading the plist. An env or path
change in the installed plist takes effect only after a launchd
bootout/bootstrap of `com.praesidium.acp-server`.

Discord secrets and channel routing come from **Consul KV**, with env always
taking precedence over Consul so a local override never needs a KV write:

- Bot token: `DISCORD_TOKEN` / `DISCORD_BLASTER_TOKEN` env, else Consul key
  named by `ACP_DISCORD_TOKEN_KV` (default
  `cfg/dev/_global/discord/master_token`), else
  `cfg/dev/_global/discord/blaster_token`. Missing both is a hard startup
  error for the Discord gateway.
- `#job-runs` channel: `ACP_DISCORD_JOB_RUNS_CHANNEL_ID` env, else Consul key
  named by `ACP_DISCORD_JOB_RUNS_CHANNEL_KV` (default
  `cfg/dev/_global/discord/job_runs_channel_id`). Unset disables the
  job-lifecycle Discord egress.
- `#work-activity` channel: `ACP_DISCORD_WORK_ACTIVITY_CHANNEL_ID` env, else
  the equivalent `cfg/dev/_global/discord/work_activity_channel_id` Consul
  key. Unset disables only that egress.
- Virtu test-bot token (for scripted Discord testing, not production):
  `cfg/dev/_global/discord/virtu_bot_token`, read directly by
  `scripts/virtu-send.sh`.

Read any Consul value manually with `consul kv get <key>`.

## Logs

- Launchd-managed stdout/stderr: `/Users/lherron/praesidium/var/logs/agent-control-plane/acp-server.{log,err.log}`.
- `ACP_LOG_PATH` (plist default `/Users/lherron/praesidium/var/logs/agent-control-plane/acp-server.log`)
  is the daemon's own fallback log when not launchd-supervised.
- `ACP_ACCESS_LOG_PATH` — optional Apache-combined access log; unset disables
  it.

The `com.praesidium.log-rotation` LaunchAgent runs every 15 minutes and rotates
every project's logs (`var/logs/*/*.log`, which includes `*.err.log`; never
`var/logs/_archive/`) at 64 MiB, retaining seven gzip archives per file. Until
the remaining projects move to their own directories it also rotates root-level
`var/logs/*.log`. Each run logs one `scan` line listing the set to
`var/logs/agent-control-plane/log-rotation.log`.

It uses copytruncate semantics because launchd owns open descriptors for the
configured paths: the active inode is truncated in place and is never
renamed or recreated. A kernel-backed `lockf` lock prevents overlapping runs
without leaving a stale-lock wedge after process or host failure.

Install or refresh the job only after coordinating active log readers; its
`RunAtLoad` pass may rotate eligible logs immediately:

```bash
just install-log-rotation
launchctl print "gui/$(id -u)/com.praesidium.log-rotation"
```

The retired `/Users/lherron/praesidium/var/logs/acp-access.log` was a stale
artifact, not an active request-rate source. Access logging remains explicitly
opt-in through `ACP_ACCESS_LOG_PATH`; do not infer traffic from that legacy
filename when the variable is unset.

Request lines for the delivery, system-events and project-timeline reads carry
`read: "warm"` or `"poll"` and `waitMs`, the time spent parked. Subtract `waitMs`
from `durationMs` to get the serving time.

## State databases

Default paths, each overridable by its own `ACP_*_DB_PATH` env var:

```
/Users/lherron/praesidium/var/db/acp-state.db
/Users/lherron/praesidium/var/db/acp-admin.db
/Users/lherron/praesidium/var/db/acp-interface.db
/Users/lherron/praesidium/var/db/acp-coordination.db
/Users/lherron/praesidium/var/db/acp-conversation.db
```

The task/workflow store is **not** among these — wrkq/wrkf own their own
database, located via `ACP_WRKQ_DB`/`WRKQ_DB` (or the legacy
`ACP_WRKQ_DB_PATH`/`WRKQ_DB_PATH`), reached through the shared
`@wrkq/client` process, not a local ACP SQLite file.

## Validating a change before calling it done

- `bun test tests/conformance/acp-workflow` — canonical ACP workflow kernel
  conformance suite; run before declaring any ACP work done.
- `bun test tests/conformance/acp-workflow/flow-presets-scenarios.test.ts`
  exercises the hotfix, procurement and support flow presets against the
  in-memory kernel. See `scenarios/flow-presets/README.md` for the scenario guide.
- `bun run typecheck`, `bun run lint` (`lint:fix` to autofix),
  `bun run check:boundaries`, `bun run check:manifests`.
- `ASP_PROJECT=agent-control-plane just verify` — the full repository gate
  (suppression, boundary, manifest, CLI-surface, public-surface,
  enablement-changelog, lint, typecheck, and test gates). Setting
  `ASP_PROJECT` explicitly prevents ambient project context from selecting a
  different repository mid cross-repo validation.
- `bun scripts/discover-acp.ts <area> [query] [--json]` — live discovery of
  current routes, packages, CLI commands, and public-surface facts directly
  from the checked-out tree (`areas`: `routes`, `packages`, `cli`,
  `adoption`, `all`). Prefer this over trusting stale docs for exact
  route/command shapes.
- Mobile timeline acceptance gate (opt-in, P-00454/T-07724): `bun run test:acceptance` — spawns an
  isolated real HRC daemon, an isolated real wrkq store and the production `acp-server`, drives
  `/v1/mobile/history` and the timeline WebSocket over real HTTP with bearer auth, and writes
  `var/e2e-reports/mobile-timeline-ordering.json`. Needs `wrkf`/`wrkqadm` on PATH and a non-loopback
  IPv4 interface. It is out of the default `bun run test` gate while it reports an open campaign
  defect; promoting it belongs to the campaign.

For verification in scratch, use a clone with its own Git metadata and run
`just verify` from that checkout with `GIT_DIR`, `GIT_WORK_TREE`, and
`GIT_INDEX_FILE` unset. A source archive that borrows the canonical checkout's
`.git` can let a subprocess rewrite the shared repository config even if the
archive uses a separate index.

Close every real wrkq task created by a smoke or end-to-end test before ending
the run or removing the test database. Use the workflow's terminal transition
when the scenario owns the lifecycle. For rejection-only fixtures, mark the
throwaway task completed or cancelled and record the cleanup in its comments.

For any change to Discord gateway behavior specifically, a real-Discord
smoke test (not a mocked client) is mandatory — see
[gateway-discord message flow](/docs/agent-control-plane/gateway-discord-message-flow).

## ACP viewer

`packages/acp-viewer` is the local read-only dashboard (`bun run dev`, port
`18471` with `strictPort`, proxying `/v1` to `127.0.0.1:18470`). A successful
snapshot can contain sessions with `events: 0` — an empty event stream is not
automatically a rendering bug; dev demo data should only appear when the
snapshot request fails.

## Git hooks

ACP uses Lefthook for light local checks. The pre-push hook reports refs
best-effort, and `just verify` runs after the push on mini's self-hosted runner.
`just install` (or, for a
dependency-only bootstrap, `bun install && bun run install:hooks`) sets the
clone-local `core.hooksPath=.githooks`; the committed `.githooks/pre-commit`
and `.githooks/pre-push` wrappers invoke the local Lefthook binary and fail
if it's missing, so a fresh clone never silently falls back to Git's sample
hooks or an unmaterialized `lefthook.yml`.

For a stalled post-push check, read the Actions log and the evidence under
`~/praesidium/var/postpush-artifacts/agent-control-plane/<run-id>-<attempt>/`
on mini. `verify.log` has the command output. A `diagnostic-*/` directory
contains process, lock and cache probes captured by the watchdog when
verification stops producing output.

## Schedules and event hooks

Use `prae agent schedule status` for current kernel schedules and event hooks,
or `prae agent schedule status <agent>/<name>` for recent runs of one schedule.
For an event hook, use `event-hook:<agent>/<name>`. Source files live under
`var/agents/<agent>/schedules/` and `var/agents/<agent>/event-hooks/`.

For retained ACP job data, see [ACP job history](/docs/agent-control-plane/retained-acp-job-history).

## wrkq webhook

wrkq posts task and workflow events to `POST /v1/webhooks/wrkq`, which feeds the
Discord work-activity cards. The route answers 400 to any other event family, so the
subscription on wrkq's root container is narrowed:

```bash
wrkq container set P-00000 --add-webhook-url <acp>/v1/webhooks/wrkq --webhook-events task,workflow
```

## Stale ACP inputs

The input dispatcher reconciles stranded rows before it checks session blockers
or dispatches queued work. Never-started inputs expire after seven days
(`stale_never_dispatched`): runs become cancelled, queued items expired, and
admissions failed. Deliberately held inputs, future retries, and inputs with
execution correlation are excluded. Already-terminal queue history is preserved.

Running inputs without a supported completion route fail after 24 hours
(`stale_unroutable`) only when their own HRC execution is no longer live.
Unrelated newer runtimes do not protect an old execution. Foreign/unknown
placement, unavailable HRC evidence, live runtime/run evidence, and changed
ACP state all prevent that transition. Terminal run outcomes also reconcile
stranded queue/admission siblings (`stale_orphan`).

Inspect exact proposed actions without opening the stores for writes:

```sh
bun scripts/acp-stale-orphans-dry-run.ts > /tmp/acp-stale-orphans.json
```

Optional `--state-db` and `--hrc-socket` select an
isolated environment. There is no apply option. Review the action inventory
before activating a new reaper policy; activation uses the normal ACP lifecycle.
After activation, repeat the dry-run and compare dispatcher `store_scan.count`
log deltas over ten minutes. Idle interface/input consumers should scan
about once per minute; live work and real commits legitimately wake
them earlier. `stale_orphan.reaped` records each applied table, row ID, outcome,
and cause.

Old pending/accepted contribution applications with terminal target runs become
`ambiguous` only after their own HRC execution is proven dead. This records an
unknown contribution outcome and preserves historical admission evidence.
Foreign-owned and targetless applications remain protected in the dry-run.
Applications have no automatic two-second HRC ledger consumer; their commits
and the minute backstop wake orphan inspection without a separate fast timer.

## Fitkit reads

The primary ACP server starts a read-only Fitkit snapshot after listener
startup. Common reads refresh every 30 seconds and standup phases every
60 seconds. ACP routes Foundry reads through `foundry resident list` and
`foundry direct` with `PRAESIDIUM_CALLER=acp:fitkit`. The service log's
`fitkit.refresh` event records separate Foundry collection and WRKQ standup
timings, full refresh duration, peak process concurrency and the project and
standup counts. WRKQ provides
standup task phase data.

Taskboard uses `http://127.0.0.1:18470/v1/fitkit` from the two loopback page
origins and `http://max3.tail53cc3b.ts.net:18470/v1/fitkit` from the approved
remote page origins. The numeric tailnet URL `http://100.73.60.81:18470` is
also supported. Other listeners refuse these desktop routes. Harvest remains
on Taskboard. Wait for a usable ACP snapshot and verify the local and remote
browser flows before switching the Taskboard reads.

A paired Foundry bearer reads `GET /v1/mobile/fitkit/grid` and
`/v2/mobile/fitkit/measurements`. These reads use the snapshot and never contact the
owners. The v2 index and check and project details include the latest check
display fields, including `field_unit` and `probe_unit` on limits. Each issue
reports the highest severity among its open, unwaived findings when the check
defines severity. Finding details can include `archivedProject` and the
project probe's `level`. All three responses include the full standards
catalog when available. An absent catalog lets the app use bundled standards,
while an empty list on a check means the owner supplied no entries.

Before a usable snapshot the grid returns `503 fitkit_snapshot_unavailable`. After a failed
project observation it can report retained rows with `stale: true`, the
latest observation status, and the time of the retained read.

If registry discovery fails after a successful read, ACP serves retained
desktop cohort responses with `X-Fitkit-Stale: registry` and preserves
their JSON and original measurement time. Only approved browser origins can
read that header through CORS. Recovery clears it on successful discovery.
A lookup for a project outside a retained cohort returns a retryable 503
until discovery can establish whether the project exists.
