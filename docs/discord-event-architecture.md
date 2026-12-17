# Discord Event Architecture (ACP lifecycle → Discord cards)

How ACP lifecycle telemetry becomes Discord embed cards, and how to add a card
for a new event kind. First shipped by T-05245 (`job.dispatched` /
`job.completed` → a fixed `#job-runs` channel).

## Invariant

The **system-events store is an immutable observer projection**, not authority.

- Emit **only after** the authoritative transition has committed.
- **Never** append from a store that owns authority.
  emit from the ACP-server layer that already observes the committed transition.
- A failed, duplicate, or slow emit/render/post must **never** change the
  authoritative state. Discord delivery failure is logged and dropped.

## The three layers

### 1. Emit (acp-server only)

The former ACP jobs engine no longer emits lifecycle events. Its historical
`job.*` events remain readable and the gateway keeps their renderer.

`packages/acp-server/src/handlers/wrkq-event-emitter.ts` observes committed wrkq v2
webhooks from `POST /v1/webhooks/wrkq` and appends recognized `wrkq.*` /
`wrkf.*` lifecycle events. It is also observer-only: malformed recognized
enrichment objects are rejected by the webhook parser before writes to system-events, duplicate system-events are suppressed by
`canonicalEventId`, and append failure never changes the webhook response or
wrkq/wrkf authority.

The wrkq/wrkf system-event payload is a bounded renderer contract, not the raw
producer blob. It preserves existing identity/context fields and may include:

- `comment`: `id`, optional `author`, and sanitized/truncated `preview`.
- `move`: `from_container_path` and `to_container_path`.
- `archive`: compact prior state/path plus optional sanitized `reason`/`note`.
- `changes`: for `state`, `title`, `labels`, `priority`, `due_at`, `start_at`,
  `container_path`, `slug`, and `kind` only.
- `workflow`: compact template/instance/state/transition/action/run metadata,
  roles, next actions, blocked obligations, and checks.

Control characters are stripped, whitespace is collapsed, preview/reason/note
strings are capped at 240 characters, compact labels at 80 characters, and
compact arrays at five items. Raw comment bodies, descriptions/specifications,
workflow payloads, evidence, check output, and arbitrary nested producer data do
not leave the system-events projection. Gateway-discord consumes only this
system-event payload and must not read wrkq/wrkf authority stores, or interface bindings to enrich cards.

### 2. Store + HTTP (generic, reusable)

`packages/acp-admin-store/src/system-events-store.ts` — `createSystemEventsStore`
(opened as `adminStore.systemEvents` by `open-store.ts`):

- `append(...)`, `existsWithPayloadField(...)`, and
  `list({ kind, projectId, occurredAfter, occurredBefore, afterEventId, limit })`.
- `afterEventId` is a **monotonic `event_id` (rowid) cursor** — with no
  same-`occurredAt` skip (occurredAt can collide; rowid cannot).
- HTTP: `GET/POST /v1/admin/system-events`
  (`handlers/admin-system-events.ts`, routed in `routing/exact-routes.ts`).
- After editing acp-admin-store, **`bun run build` it** — acp-server resolves the
  built `.d.ts`, not source.

### 3. Render + egress (gateway-discord, embedded in acp-server)

`packages/gateway-discord/src/job-runs.ts` (`buildJobRunCard`, pure event →
embed, plus `JobRunFailureCardLimiter`), `work-activity.ts`
(`buildWorkActivityCard`), and `lifecycle-cards.ts` (`resolveCardTarget` /
`pollSystemEventsOnce` / `runSystemEventsLoop`, started from `app.ts`):

- Polls `GET /v1/admin/system-events?afterEventId=&limit=200&waitMs=60000` **globally** (no
  kind filter; filters client-side and advances the cursor past every event so
  unrelated kinds aren't re-fetched). Empty pages park on ACP's in-process
  commit bus for up to 60 s, shortened by pending failure-summary deadlines.
  Only a version advance triggers a second read; timeout returns the initial
  empty page and the gateway renews immediately.
- On startup, the gateway reads the highest event ID into memory. A successful
  read skips events that arrived during downtime. If the read fails, the
  gateway logs `gw.jobruns.prime_failed` and starts at `0`, so older cards
  can appear again.
- Posts via the existing webhook manager to **one fixed channel per family**:
  `job.*` goes to job-runs; recognized `wrkq.*` / `wrkf.*` goes to work-activity. The interface
  binding store is **never** consulted — posting is global and unfiltered.
  Failures log `gw.system_events.post_failed` and are dropped.

## Config

Channel is **host config, not a binding**:

- env `ACP_DISCORD_JOB_RUNS_CHANNEL_ID` → Consul
  `cfg/dev/_global/discord/job_runs_channel_id`. Unset disables job cards.
- env `ACP_DISCORD_WORK_ACTIVITY_CHANNEL_ID` → Consul
  `cfg/dev/_global/discord/work_activity_channel_id`. Unset disables work cards.
  The poll loop runs when either family has a destination.
- gateway-discord is **embedded in acp-server** (no separate process); restart
  with `acp server restart` by Mable primary. Discord secrets live in Consul
  (`cfg/dev/_global/discord/*`).

## Adding a card for a new event kind

1. **Emit** the new event in acp-server at the layer that observes the committed
   transition; guard idempotency with `existsWithPayloadField` on a stable id.
2. **Render**: extend the appropriate builder and `resolveCardTarget` family
   dispatch. `buildJobRunCard` handles `job.*`; `buildWorkActivityCard` handles
   recognized wrkq/wrkf lifecycle kinds. A new family can add a sibling builder
   and channel config while reusing the global poll loop.
3. **Test** (bun:test, mirror existing): store cursor/exists, emitter
   (emit-once + idempotent + optional fields), card builder shape, poll loop
   (only relevant kinds posted, cursor advance, binding-bypass).
4. **Validate for real** (mandatory, see AGENTS.md "Discord Gateway
   Validation"): trigger a real event, confirm the card lands in Discord, read
   it back via the Discord REST API. Validate, commit and push, then run
   `just install` and ask Mable primary to activate with `acp server restart`.

## Job card format

The webhook uses `<agent> · jobs` as its username. The avatar and embed
thumbnail use the cached profile image from `/admin/agents`, falling back to
DiceBear (`discord-output.ts` and `identity.ts`).

Both cards show `Agent`, `Project` and `Task`. The renderer prefers
`payload.taskId`, then tries `parseScopeRef(payload.scopeRef)`, then shows
`—`. A Taskboard task ID adds a `Terminal` focus link. Both cards include
`Lane`, `Input`, `Next` and `Last` when supplied.

- **Started** cards use the blurple title `▶ Job started · <slug>` and add
  `Trigger` and `Run`. The subtitle shows the job description on one line
  or a dispatch phrase.
- **Completed** cards show `✓ Job <status> · <slug>` in green or
  `✗ Job failed · <slug>` in red. They include `Run` when supplied and
  `Error` for failures with an error message. If the agent supplied a final
  response, the embed renders it as unfenced Markdown below a `-#` subtitle.
  The combined description is capped at 4096 characters. Whitespace in code
  or ASCII art may reflow.
- **Failure limit** (T-10005): per job slug, at most 3 failed `job.completed`
  cards per 10-minute window. Further failures are counted, and one
  `✗ <n> more failed runs · <slug>` summary card (top error codes, first … last
  run id) posts on the first poll after the window ends. Started and succeeded
  cards are never limited; windows are in memory, so a restart starts fresh.

## Follow-ups

- Hybrid render: preserve fenced code blocks from agent replies.
- Additional event families can reuse the existing family dispatch and poll loop.
