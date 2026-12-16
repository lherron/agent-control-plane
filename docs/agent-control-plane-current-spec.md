# Agent Control Plane Current Spec

Updated: 2026-12-16

Status: current implementation spec for this repository. This document describes
what is present in `agent-control-plane` now, not the final target of the
Canonical Workflow Refactor drafts.

## Purpose

ACP is where events become turns: the control-plane layer between
operator/gateway surfaces and HRC runtime execution, with wrkf workflow
authority and local SQLite-backed projections.

ACP owns:

- HTTP and CLI facades for agents, projects, sessions, gateways, mobile,
  deliveries, and workflow execution helpers.
- HRC launch, session resolution, input admission, run records, dispatch
  fencing, delivery targets, and dashboard projections.
- Local admin/interface/conversation/coordination/state stores needed for
  ACP operation and projections.

Canonical task and workflow operations go through `prae` and wrkq. The
in-memory workflow kernel in `acp-core` supports conformance tests and
learning traces.

The embedded Discord gateway uses ACP's public HTTP and SSE surfaces even
though it runs in the same process. Production mobile HTTP and WebSocket
routes live directly in `acp-server`; the standalone `gateway-ios` binary
serves a separate development surface. HRC owns runtime placement, PTYs and
the canonical event stream. ACP reads them through HRC's client surfaces.

## Packages

- `acp-core`: shared domain types, presets, old workflow kernel, learning tools,
  validators, and webhook helpers.
- `acp-state-store`: SQLite repositories for ACP runtime state, run records,
  input admission/queue state, old workflow snapshots, and transition outbox
  rows.
- `acp-admin-store`: SQLite repositories for agents, projects, memberships,
  profiles, heartbeats, and system events.
- `acp-interface-store`: interface bindings, identities, message sources, and
  delivery-related records.
- `acp-conversation`: conversation threads and turns.
- `acp-server`: Bun HTTP server, route handlers, dispatchers, wrkf lifecycle,
  HRC launch bridge, and reconcilers.
- `acp-cli`: installed `acp` operator CLI for server, admin, sessions, runs,
  tasks, delivery, and conversation inspection.
- `gateway-discord`: Discord gateway embedded through `acp server restart` in
  the dev stack.
- `gateway-ios`: mobile gateway surface.
- `hrc-viewer`: HRC-facing presentation sidecar owned and published by ACP.
- `acp-ops-projection`, `acp-ops-reducer`, `acp-viewer`: dashboard/viewer
  contracts and apps.
- `acp-capability-host`: production host wiring for the capability catalog and
  router.
- `acp-e2e`: end-to-end tests against an owned ephemeral environment.
- `coordination-substrate`: coordination ledger.
- `wrkq-lib`: maps the ACP kernel's store ports to typed wrkq/wrkf RPCs
  over a shared `@wrkq/client`. wrkq/wrkf own transactions, actor resolution,
  migrations and their SQLite database.
- `wlearn`: workflow-learning trace/replay CLI helpers.

Collaboration-mail delivery is not part of ACP. It lives in praesidium-kernel
`modules/mail-delivery`.

## Fitkit read surfaces

ACP owns the nine legacy desktop reads under `/v1/fitkit`. The listener
admits loopback peers on loopback and tailnet peers on the explicit max3
tailnet bind. Only those reads offer browser CORS for the approved Taskboard
origins. Foundry provides catalogs, standards, resident measurements and
retained play history. WRKQ provides standup task phases. Taskboard owns
Harvest.

The Foundry app reads `GET /v1/mobile/fitkit/grid` with a paired
`api:foundry-ui` bearer. The grid reports the last usable project reading
and its age, the latest observation status, check adoption and finding
coverage, and current recipe and hook p90 values in milliseconds. Its
requests read the service snapshot without contacting owner services.

The same bearer reads the Measurements projections under
`/v2/mobile/fitkit/measurements`. `POST` to its `dispatch` and `waive` paths
sends the request to Foundry, which owns the finding records.

## Runtime And Config

Mobile New Session accepts an optional `initialPrompt` on
`POST /v1/mobile/sessions`. A successful session response with a nonempty
prompt includes `initialPrompt: { delivered: true, runId, submissionId }`,
`initialPrompt: { delivered: true, idempotencyKey }` for a fallback steer, or
`initialPrompt: { delivered: false, reason }`.
[Mobile session request and delivery contract](mobile-gateway-surface.md#mobile-session-creation)

The mobile projects endpoint supplies the New Session picker with
`{ projects, shortByProject }`. The `projects` array contains sorted,
deduplicated wrkq project slugs. The `shortByProject` map keys configured wrkq
short names by canonical project slug and omits projects with no short name.
The registry read is independent of the sessions visible on the phone. The route returns
`503 wrkq_unavailable` when the wrkq client is unconfigured.
[Project picker handler](../packages/acp-server/src/handlers/mobile-projects.ts)

The installed `acp` CLI defaults to `http://127.0.0.1:18470`.

The launchd-managed ACP server uses:

- plist source: `launchd/com.praesidium.acp-server.plist`
- HTTP endpoint: `http://127.0.0.1:18470`
- logs: `/Users/lherron/praesidium/var/logs/agent-control-plane/acp-server.{log,err.log}`
- state DBs: `/Users/lherron/praesidium/var/db/acp-*.db`

Server CLI/environment options include:

- `ACP_WRKQ_DB` or `WRKQ_DB`: canonical wrkq locator, accepting either a local
  path or an authenticated `rpc://` wrkqd endpoint. `ACP_WRKQ_DB` has precedence.
- `ACP_WRKQ_DB_PATH` or `WRKQ_DB_PATH`: legacy path-only compatibility inputs;
  `rpc://` values are rejected. CLI/environment precedence is `--wrkq-db`,
  `--wrkq-db-path`, `ACP_WRKQ_DB`, `WRKQ_DB`, `ACP_WRKQ_DB_PATH`, then
  `WRKQ_DB_PATH`.
- `ACP_COORD_DB_PATH`: coordination DB, default
  `/Users/lherron/praesidium/var/db/acp-coordination.db`.
- `ACP_INTERFACE_DB_PATH`: interface DB, default
  `/Users/lherron/praesidium/var/db/acp-interface.db`.
- `ACP_STATE_DB_PATH`: ACP state DB, default
  `/Users/lherron/praesidium/var/db/acp-state.db`.
- `ACP_ADMIN_DB_PATH`, `ACP_CONVERSATION_DB_PATH`: optional
  sibling DB overrides.
- `ACP_HOST`, `ACP_PORT`, `ACP_ACTOR`: server bind and default actor.
- `ACP_SIGNAL_DIAL_URL`: loopback upstream origin for the mobile Signal Dial
  relay. It defaults to `http://127.0.0.1:18551` and can point a scratch
  server at a fixture. A non-loopback origin fails startup.
- `WRKF_BIN`: wrkf executable, default `wrkf`.
- `WRKF_HOOK_CATALOG`: required wrkf hook-catalog path. The launchd-managed
  server uses `config/wrkf-hook-catalog.json`, an explicit empty v0 catalog;
  deployments that need hooks replace that file with their managed catalog.
- `ACP_WRKF_DISABLED=1|true`: bypass wrkf startup for local dev/test.
- Dispatcher knobs:
  `ACP_INTERFACE_DISPATCHER_DISPATCH_STALE_TIMEOUT_MS`,
  `ACP_INPUT_QUEUE_STALE_PENDING_RUN_TIMEOUT_MS`,
  `ACP_INPUT_QUEUE_LEASE_TIMEOUT_MS`.

`/v1/wrkf/ping` reports whether the server has a live wrkf port:
`{"wrkf":"available"}` or `{"wrkf":"unavailable"}`.

## Workflow Boundary

Current route behavior:

- `GET /v1/wrkq/tasks` is the read-only wrkq board feed. It calls the existing
  `wrkq.task.list` port with summary mode forced on and returns
  `{ tasks, nextCursor }`; task rows contain only `id`, `title`, `state`,
  `priority`, `kind`, `path`, derived project slug, and `updatedAt`. Optional
  native filters are `project` (root path, recursive by default), `path`,
  repeatable or comma-separated `state`, `limit` (default `100`, maximum `200`),
  `sort`, `direction`, `recursive`, and `cursor`. The default ordering is
  `updated_at desc`. This route exposes a read-only projection.
- `GET /v1/wrkq/tasks/:taskId` is the read-only wrkq task-inspector feed. It
  requires a canonical `T-<digits>` id, calls the typed `wrkq.task.show`,
  `wrkq.comment.list`, and `wrkq.relation.list` client facades, and returns
  `{ task, comments, relations }`. `comments` defaults to the latest `5`, accepts
  `0...25`, and is collected through the canonical ascending cursor so the
  facade does not depend on the CLI compatibility projection. The task body,
  ownership, claim, schedule, workflow metadata, outcome, comments and
  relations are read projections only; this route exposes no mutation surface.
- `GET /v1/wrkq/projects/:project/timeline` is the read-only project timeline
  feed, the `wrkp log` read through the facade. By default it makes one
  `wrkq.container.timelineView` call with `container = :project` (a project
  slug or container id, resolved by wrkq), `scope = "subtree"` and
  `entriesOnly = true`, and returns the result unchanged (`container`,
  `campaign`, `entries`, `nextCursor`, `snapshotEventId`, ...). Optional query
  parameters map 1:1 onto the call: `cursor`, `limit` (default `100`, `1...500`),
  `order` (`asc`/`desc`; default `desc` on a fresh non-tail read, omitted when a
  cursor or `tail` is given), comma-separated `types` (`wrkp log --type`
  grammar), `allTypes` (`true`/`false`; `turn.*` stays hidden by default),
  `since`, `before`, `task`, and `tail` (`true`/`false`). `tail=true` with no
  cursor returns the forward cursor at the head and no entries (what
  `wrkp cursor` prints); a forward read of new appends sends `tail=true` with
  that cursor (what `wrkp log --after` sends). Bad query values are `400` with
  `field`; an unknown container is `404 WRKQ_NOT_FOUND`. Optional `waitMs`
  (`0...25000`, default `0`) parks an empty read on the shared commit waker,
  then re-reads once. A coarse wake can still return no entries; clients resume
  from the returned cursor. ACP owns one commit-wait loop on a dedicated
  stdio transport, shared by all mobile room/timeline followers and timeline
  HTTP requests. Consumers capture its token before reading their own bounded
  view; the durable cursor remains authoritative. Request cancellation releases
  only the local waiter. The listener idle timeout is `255` seconds.
- `POST /v1/workflow-participant-runs` starts a wrkf run, launches HRC through
  ACP's role-scoped launcher, stores ACP execution metadata in the run store,
  and binds external HRC metadata back to wrkf.
- Participant run completion/failure routes delegate to wrkf `run.finish` and
  `run.fail`.

The wrkf boundary lives in `packages/acp-server/src/wrkf/`:

- `client-lifecycle.ts`: starts the shared `@wrkq/client` connection that serves both
  wrkf and wrkq, with separate connections for other principals and for the
  commit waiter.
- `port.ts`: ACP-local TypeScript surface for wrkf methods.
- `errors.ts`: maps wrkf domain errors to HTTP statuses.
- `participant-launch.ts`: wrkf run start/replay, ACP run-store correlation,
  HRC launch, and external bind.

## Sessions, Runs, And Inputs

Session selectors are `SessionRef` values from `agent-scope`, with a scope ref
and lane ref. Common scope refs look like:

- `agent:<agentId>`
- `agent:<agentId>:project:<projectId>:task:<taskId>`

ACP resolves sessions through HRC and stores local run metadata for dispatch
fencing, outbound messages, attachments, active-run contribution reconciliation,
and wrkf launch correlation. This state is execution metadata, not workflow
truth.

Inputs enter through `/v1/inputs`, interface messages, mobile messages, or
gateway bindings. The input admission path records attempts,
queue/apply state, session admission sequence, and stale/lease behavior in the
ACP state store.

For the paginated mobile session index, ACP batches HRC session and runtime
reads for the page. A live runtime takes precedence over a newer terminated
runtime in the same generation.
[Mobile route reference](mobile-gateway-surface.md)

The mobile session input route takes session-scoped image references from
the sibling `uploads` route. Local terminal sessions use literal input.
A session on another node takes text only, delivered by its home node.
A registered local Codex Desktop
binding advertises `queueInput` and takes text and images through its queue,
with host-session and generation fences. For queued input, admission and
execution are distinct. The input outcome read by `clientInputId` supplies
the canonical user timeline identity after execution starts. A lost queue
reply is reconciled with the original HRC key before resubmission.
[Mobile session input and upload routes](../packages/acp-server/src/routing/param-routes.ts)

The mobile C2 v2 actions advertise `delete` for supported cards. C2 owns the
fenced ask-row deletion and the terminal `deleted` outcome.

## Wrkq lifecycle webhook

`POST /v1/webhooks/wrkq` validates wrkq v2 task and workflow events and
projects recognized transitions to the admin system-event store for Discord.
The write is idempotent by the source-qualified event ID. Kernel schedules and
event hooks own automation execution. See the operations runbook for archived ACP
job history.

The route ingests only the task and workflow event families. wrkq's `envelope.*`,
`promise.*` and `container.*` webhooks use their own bodies without
`schema_version`, and the route rejects them with 400 (`... for event <name>`).
ACP's global subscriptions on the wrkq root container are therefore narrowed:

```bash
wrkq container set P-00000 --add-webhook-url <acp>/v1/webhooks/wrkq --webhook-events task,workflow
```

Do not register ACP with `wrkq webhook add`. It writes a bare subscription, and
when the URL is already registered it resets the URL's narrowing to bare (T-12175).

The wrkq v2 adapter keeps the producer payload and the Discord/system-events
renderer contract separate. Minimal v2 payloads still require only
`schema_version: 2`, `event_id`, `event_seq`, and `event`; current wrkq
`changed`/`changes` maps may contain non-renderer keys and remain valid. When
recognized enrichment objects are present, ACP validates their shape
fail-closed before observer append:

- `comment`: optional `id`, `author`, `preview`, and raw producer fields.
- `move`: optional `from_container_path` and `to_container_path`.
- `archive`: optional `prior_state`, `prior_container_path`, `reason`, and
  `note`.
- `workflow`: compact identity, state, transition, action/run, role,
  next-action, obligation, and check summary fields.

The system-events projection for wrkq/wrkf lifecycle events is explicit and
bounded. It preserves only existing card identity/context fields plus safe
optional summaries for `wrkq.comment_added`, `wrkq.moved`, `wrkq.archived`,
`wrkq.purged`, `wrkq.updated`, `wrkf.workflow_attached`, and
`wrkf.workflow_transitioned`. Comment previews, archive reasons/notes, compact
labels, and compact arrays are sanitized/truncated; raw comment bodies,
descriptions, specifications, workflow payloads, evidence, check output, and
arbitrary producer blobs are excluded from system-events.

## CLI Surfaces

Use `acp --help` and subcommand help as the source of truth for flags. The
current installed task commands are:

- `acp task run`
- `acp task run-complete`

Other current command families include governed task actions, admin/interface
binding management, agents, projects, memberships, system events,
runtime/session/run inspection, `send`, `agent-pulpit`, `tail`, `render`,
mobile pairing and auth, the C2 cards host, coordination messages, delivery
retries, and server lifecycle.

## Persistence And Concurrency

SQLite stores are split by concern rather than by package ownership alone:

- wrkq/wrkf DB: task/workflow authority owned by wrkq/wrkf.
- ACP state DB: run records, input admission/queue records, old workflow
  snapshots, and runtime metadata.
- ACP admin DB: agents, projects, memberships, heartbeats, system events,
  profiles.
- ACP interface DB: bindings, identities, message sources, delivery metadata.
- ACP coordination DB: coordination messages and handoff/wake-related substrate.
- ACP conversation DB: threads and turns.

Idempotency and concurrency rules are source-specific:

- wrkf owns workflow mutation idempotency, stale revision checks, effect leases,
  and canonical transition legality.
- ACP owns input admission leases, run dispatch fences, delivery retries, and
  HRC launch correlation.
- ACP must not persist wrkf projections as durable workflow truth.

## Documentation Set

The [documentation catalog](README.md) links the maintained contracts, records
and operating guides. The [workflow conformance suite](../tests/conformance/acp-workflow/README.md)
covers the in-memory kernel.

## Known Limits

- `acp-core` still exports the old in-memory workflow kernel while server task
  participant run routes use wrkf.
- Some CLI compatibility flags remain accepted even when the wrkf-backed server
  route ignores the corresponding old ACP-kernel field.
- Discord gateway changes require real Discord smoke validation; fake clients
  are not sufficient for completion claims.

### ACP-local store notifications

The daemon shares one in-process `StoreCommitBus` across its coordination,
interface, state and admin stores. Changed writes publish after the
outer transaction commits; rollback publishes nothing. Only writes to relevant
tables advance each topic, so unrelated heartbeat and projection writes do not
wake the consumers. Dispatchers snapshot
versions before scanning, then wait for a commit, their next deadline, or a
60 s backstop. Pending/running work that completes in HRC retains its existing
2 s reconciliation cadence. Stores remain authoritative and notifications are
hints that are never persisted. Startup performs a full scan.

`GET /v1/gateway/:gatewayId/deliveries/stream` and
`GET /v1/admin/system-events` accept optional integer `waitMs` (0–60000).
An empty initial page waits; only a version advance triggers a second read.
A timeout returns the original empty page. The embedded Discord gateway renews
immediately with a 60 s wait, shortened for pending lifecycle summaries.
`store_scan.count` debug lines expose cumulative scans for all six consumers.

The delivery, system-events and wrkq project-timeline request logs distinguish
`read: "warm"` from `read: "poll"`. Their `waitMs` field is measured parked
time, zero for a warm read. Subtract it from `durationMs` to measure serving
time.
