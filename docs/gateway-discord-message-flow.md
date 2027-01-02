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

## Inbound flow: Discord message → room mail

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
5. The gateway `POST`s to **`/v1/interface/messages`** on its own
   `acp-server` host, with the `source` (gatewayId, conversationRef,
   threadRef, messageRef, authorRef), `content` and any attachments.
6. ACP (`handlers/interface-messages.ts`) downloads the attachments, adds a
   line for each to the text, and says it in the bound seat's room as
   `agent:lance`. The key is `interface:<gatewayId>:<messageRef>`, so a
   repeated message answers with the envelope it already has. Without wrkq
   it answers 503 and the message can be sent again.
7. The answer names the room and envelope. The placeholder shows live
   progress until ledger egress replaces it with the seat's reply. Without
   ledger egress the gateway deletes the placeholder. A failed fetch or
   non-2xx response shows an error in its place.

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

A reaction of `x` / `cancel` / `❌` on an active placeholder posts
`POST /v1/interface/ledger-inputs/:envelopeId/cancel` (`cancelLedgerInput`),
which withdraws the input envelope or interrupts the turn it reached.

## Work cards

Cards in the fixed `#work-activity` channel (`ACP_DISCORD_WORK_ACTIVITY_CHANNEL_ID`)
bypass the binding store. `work-cards.ts` follows the kernel's `task.events` source
and saves its position after each card; see
[Work cards](/docs/agent-control-plane/discord-event-architecture#work-cards).

## Bindings

Bindings map a Discord conversation to an ACP session scope. Facts that bite:

- The CLI surface is `acp admin interface binding ...` — under `admin interface`, not bare `interface`.
- `binding set` upserts on `(gatewayId, conversationRef [, threadRef])`, so re-running with the same channel repoints scope/lane without churning binding IDs.
- `conversationRef` is `channel:<numeric-id>` (thread: add `--thread-ref thread:<id>`) — the numeric Discord ID, never the `#name`.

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
2. Send a unique prompt via `virtu-send.sh`.
3. Check the target seat’s room with `prae room history <roomKey> --json`.
   Match the prompt and recipient to the intended seat.
4. Read the message back from the real Discord channel via the REST API:
   ```bash
   TOKEN=$(consul kv get cfg/dev/_global/discord/master_token)
   curl -sS -H "Authorization: Bot $TOKEN" \
     "https://discord.com/api/v10/channels/<channel-id>/messages?limit=5" \
     | jq -r '.[] | {author: .author.username, ts: .timestamp, content}'
   ```

`interface-messages.ts` records the binding ID and Discord message ref in
`interfaceStore.messageSources` once the mail is sent. Room history alone cannot
prove which binding was used.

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
