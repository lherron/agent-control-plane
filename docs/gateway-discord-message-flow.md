---
id: agent-control-plane/gateway-discord-message-flow
title: gateway-discord Message Flow and Virtu Testing
kind: guide
authority: descriptive
status: active
visibility: internal
provenance: authored
---

# gateway-discord message flow and virtu testing

`gateway-discord` (`packages/gateway-discord`) is the Discord interface
gateway. It is **embedded inside `acp-server`** — there is no separate
gateway-discord process to start or restart independently; `acp server restart` restarts both (activation by Mable primary). It maps Discord channels/threads to ACP session
scopes and renders agent activity and lifecycle events back into Discord.

## Inbound flow: Discord message → ACP run

1. **`Events.MessageCreate`** is registered in `app.ts` and handled by
   `handleMessageCreate` in `discord-ingress.ts`. Non-guild (DM) messages and
   thread-creation system messages are skipped; bot messages are dropped
   unless they come from the configured virtu test bot
   (`DISCORD_VIRTU_BOT_ID`, default `1165644636807778414`). The gateway's own
   bot messages are dropped too.
2. The message's `(channelId[, threadId])` is turned into a
   `(conversationRef, threadRef)` pair (`bindings.ts`,
   `channel:<id>` / `thread:<id>`) and looked up in an in-memory
   `BindingIndex`, refreshed on a fixed interval
   (`DEFAULT_BINDINGS_REFRESH_MS` = 120s, overridable with
   `ACP_BINDINGS_REFRESH_MS`). The gateway also refreshes on a miss or
   when a thread matches only its parent binding. It silently ignores
   messages that still have no binding.
3. **Keyword routing** (`keywords.ts`): a leading `nt <prompt>` in a bound
   channel starts a new Discord thread scoped to its own session lane
   (`buildDiscordThreadLaneRef`) and auto-creates a thread-scoped interface
   binding via `POST /v1/interface/bindings`. Other content passes through
   unchanged (`resolveDiscordIngressContent`, `attachment-ingress.ts` maps
   Discord attachments).
4. A **placeholder message** (`⏳ Processing`) is posted immediately so the
   channel shows something is happening, and registered as a
   `PendingPlaceholder` keyed by session ref / message id.
5. The gateway resolves an `InputIntent` if there's already an active run
   for that session (`resolveInputIntent`): `contribute_to_active_run` with
   `fallback: 'reject'` when a live placeholder is tracked, or
   `fallback: 'queue'` when the mobile dashboard snapshot shows an active
   turn accepting input. Both contribution intents request
   `contributionSemantics: 'interrupt_and_continue'`; otherwise there is no
   intent (ordinary new-turn admission).
6. The gateway `POST`s to **`/v1/interface/messages`** on its own
   `acp-server` host, with `idempotencyKey: discord:message:<messageId>`,
   the `source` (gatewayId, conversationRef, threadRef, messageRef,
   authorRef), `content`, optional `intent`, and any attachments.
7. If `currentState.delivery` is `collaboration_ledger`, the placeholder
   shows live progress until ledger egress replaces it with the correlated
   notice. Without ledger egress the gateway deletes that placeholder.
   For other routes, the gateway binds a returned `runId` to the placeholder
   for live progress. With no run ID, `accepted_in_flight` and
   `admission_pending` produce notices and `rejected` displays the reason.
   A failed fetch or non-2xx response also displays an error.

## Outbound flow: agent activity → Discord

Three parallel outbound paths exist:

- **Delivery queue drain** (`runDeliveryLoop`): requests
  `GET /v1/gateway/:gatewayId/deliveries/stream?since=<cursor>&waitMs=60000`,
  processes each delivery, advances the cursor only after the whole batch is
  processed (a batch interrupted by a failed row is re-read on the next poll),
  and immediately renews. An empty
  page parks until an ACP store commit or the 60 s backstop. A timeout returns
  the initial empty page without a second scan; a commit causes one re-read.
  Omitting `waitMs` keeps the immediate response for external clients.
- **Live per-run progress** (`SessionEventsManager` + `runLiveSubscription`):
  for each distinct session ref among active bindings, the gateway opens an NDJSON
  subscription to `GET /v1/session-refs/events?sessionRef=...&follow=true`
  on its own host, reconnecting with exponential backoff
  (1s → 5s cap) on stream close. Live HRC lifecycle events
  (`adaptHrcLifecycleEvent`) drive throttled placeholder edits
  (`LIVE_PROGRESS_EDIT_THROTTLE_MS` = 1500ms, initial flush at 150ms) so the
  placeholder message updates in place as the agent works, instead of
  spamming new messages.
- **Ledger human egress** (`runLedgerHumanEgressLoop`,
  `ledger-human-egress.ts`): reads wrkq `envelope.created` / `envelope.failed`
  monitor events and posts room-ledger envelopes addressed to the route's human
  principal into the bound conversation, and mirrors ledger traffic to the
  control-plane channel (`ACP_DISCORD_CONTROL_PLANE_CHANNEL_ID`, Consul
  fallback) when configured. It wakes on wrkq commits (`WrkqCommitWaker`)
  with a 25 s backstop.

A reaction of `x` / `cancel` / `❌` on an active placeholder cancels the
underlying run via `POST /v1/runs/:runId/cancel` (`cancelPlaceholderRun`).
A ledger-routed placeholder has no ACP run; its reaction posts
`POST /v1/interface/ledger-inputs/:envelopeId/cancel` (`cancelLedgerInput`),
which withdraws the input envelope or interrupts the turn it reached.

An agent can add a file to the response currently being composed with
`acp run attachment add <path>` and no `--run`. The CLI targets
`POST /v1/runs/current/outbound-attachments`; ACP resolves `current` to the
single active run matching the caller's `HRC_HOST_SESSION_ID`, then enforces the
existing host-session and generation dispatch fence. `--run` is reserved for an
explicit ACP id (`run_<hex12>`). An unmapped HRC id (`run-<uuid>`) receives
`run_id_kind_mismatch` instead of a misleading `run_not_found`.

## Lifecycle cards (system-events → Discord)

Separately from per-run progress, gateway-discord polls
`GET /v1/admin/system-events?afterEventId=<cursor>&limit=200&waitMs=60000` globally (no
per-kind filter — the cursor always advances past every event kind so
unrelated kinds are never re-fetched) and dispatches by kind family. It renews
immediately after each response; pending failure-summary deadlines shorten the
wait, and stopping the gateway cancels both page requests. The optional integer
`waitMs` is bounded to 0–60000 on both page routes.

Dispatch by kind:

- `job.*` → the fixed `#job-runs` channel (`ACP_DISCORD_JOB_RUNS_CHANNEL_ID`),
  rendered by `buildJobRunCard` (`job-runs.ts`). ACP no longer emits
  `job.*` events since its jobs runtime was retired (7591fe4; kernel
  schedules and event hooks own automation), so this branch renders only
  events appended through `POST /v1/admin/system-events`.

Cards in the fixed `#work-activity` channel (`ACP_DISCORD_WORK_ACTIVITY_CHANNEL_ID`)
don't use system events. `work-cards.ts` follows the kernel's `task.events` source
and saves its position after each card; see
[Work cards](discord-event-architecture.md#work-cards).

Both channels come from host config. Lifecycle cards bypass the binding
store. On startup, `primeSystemEventsCursor` normally uses the highest
event ID, skipping events emitted during downtime. If the initial read
fails, the gateway logs `gw.jobruns.prime_failed` and starts at zero,
so historical cards can reappear. The cursor advances before each card
post, so a failed post does not block later events. Full design:
`docs/discord-event-architecture.md` in the repo (the invariant: the
system-events store is an **immutable observer projection, never
authority** — a failed/duplicate/slow card post must never change
authoritative task/run state).

## Bindings

Bindings map a Discord conversation to an ACP session scope. Facts that bite:

- The CLI surface is `acp admin interface binding ...` — under `admin interface`, not bare `interface`.
- `binding set` upserts on `(gatewayId, conversationRef [, threadRef])`, so re-running with the same channel repoints scope/lane without churning binding IDs.
- `conversationRef` is `channel:<numeric-id>` (thread: add `--thread-ref thread:<id>`) — the numeric Discord ID, never the `#name`.
- A run's `metadata.meta.interfaceSource.bindingId` is the authoritative proof of which binding routed an inbound.

## Testing with the virtu bot

`virtu` is a second Discord bot identity used as an automated test client —
it is explicitly allowed through the `message.author.bot` filter
(`VIRTU_BOT_ID`) so scripted messages are treated as real user ingress
instead of being dropped as gateway noise.

Send a message as virtu:

```bash
CP_CHANNEL_ID=<discord-channel-id> ./scripts/virtu-send.sh "ping"
```

`scripts/virtu-send.sh` reads the virtu bot token from Consul
(`cfg/dev/_global/discord/virtu_bot_token`) and posts via the `discord-chat`
CLI. `scripts/virtu-typing-smoke.sh` and `scripts/virtu-thread.sh` cover
typing-indicator and thread-creation smoke variants.

To validate the round trip end to end:

1. Bind the target channel to a fresh task-scoped session:
   ```bash
   acp admin interface binding set --gateway acp-discord-smoke \
     --conversation-ref channel:<channel-id> --project <projectId> \
     --scope-ref agent:<agent>:project:<project>:task:<task> \
     --lane-ref main --json
   ```
2. Send a unique prompt via `virtu-send.sh` (or `acp send --scope-ref ... --lane-ref main`
   for non-Discord-shaped input).
3. For ledger delivery, check the target seat’s room with
   `prae room history <roomKey> --json`.
   Match the prompt and recipient to the intended seat. This route creates
   no ACP run. For a new ACP run, check the session history instead:
   ```bash
   acp session resolve --scope-ref <scopeRef> --lane-ref main --json
   acp session runs --session <sessionId> --json
   ```
4. Read the message back from the real Discord channel via the REST API:
   ```bash
   TOKEN=$(consul kv get cfg/dev/_global/discord/master_token)
   curl -sS -H "Authorization: Bot $TOKEN" \
     "https://discord.com/api/v10/channels/<channel-id>/messages?limit=5" \
     | jq -r '.[] | {author: .author.username, ts: .timestamp, content}'
   ```

For a new run, match `metadata.meta.interfaceSource.bindingId` to the binding
created in step 1. For either route, `interface-messages.ts` records the
binding ID and Discord message ref in `interfaceStore.messageSources` before
admission. Room history alone cannot prove which binding was used.

Per repo policy (AGENTS.md "Discord Gateway
Validation"), any change to Discord gateway behavior requires this kind of
real-Discord smoke; mocked/fake Discord clients only count for automated
tests, never as the manual validation step.

Standard dev gateway id: `acp-discord-smoke`. The historical provider-contribution
smoke checklist is preserved as attachment ATT-00140 on T-01381 (AgentSpaces
provider contribution smoke); retrieve it with
`prae task attachment get ATT-00140 --output-file <path>`.
Its branch, feature flag and restart commands describe that finished test, not
current operating instructions.
