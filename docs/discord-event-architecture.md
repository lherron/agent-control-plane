---
id: agent-control-plane/discord-event-architecture
title: Discord Event Cards
kind: guide
authority: descriptive
status: active
visibility: internal
provenance: authored
---

# Discord event cards

Discord gets one card for each wrkq task event. ACP keeps no events of its own:
the kernel holds them, and ACP renders and posts them.

## Work cards

`work-cards.ts` follows the Praesidium kernel's `task.events` source on
`kernel.sock`, and `work-activity.ts` (`buildWorkCard`) renders each row.

- **One event, one card.** `WORK_CARD_KINDS` lists the kinds requested. A
  `task.updated` row with `workflow_event` makes one workflow card and no
  "updated" card. One with `workflow_refresh` makes none.
- **Where the text comes from.** The row says what happened. wrkq's task read
  gives the title, slug, path and labels as they are now. A purged task's row
  describes itself.
- **Position.** `work_card_positions` in the interface database holds
  `{incarnation, seq}`, saved after each card is posted. A restart of ACP or the
  kernel continues from it. A stop between posting and saving repeats one card.
  With no saved position the follow starts at the newest event.
- **After an outage.** Events more than an hour old are passed over and logged as
  `gw.work_cards.too_old`. If the kernel no longer has the position, the follow
  continues where the kernel can and logs `gw.work_cards.events_missed`.
- **Failures.** A failed post or task read is tried again until the event is an
  hour old. A card Discord refuses is logged as `gw.work_cards.post_failed` and
  skipped.

## Config

The channels are host config, not bindings:

- env `ACP_DISCORD_WORK_ACTIVITY_CHANNEL_ID` → Consul
  `cfg/dev/_global/discord/work_activity_channel_id`. Unset disables work cards.
- env `ACP_DISCORD_JOB_RUNS_CHANNEL_ID` → Consul
  `cfg/dev/_global/discord/job_runs_channel_id`. The gateway reports a failed
  live-progress subscription there (`live-progress.ts`). Unset leaves the report
  in the log only.
- gateway-discord is **embedded in acp-server** (no separate process); restart
  with `acp server restart` by Mable primary. Discord secrets live in Consul
  (`cfg/dev/_global/discord/*`).

## Adding a card for a new task event

1. Add the kind to `WORK_CARD_KINDS` and render it in `buildWorkCard`.
2. **Validate for real** (mandatory, see AGENTS.md "Discord Gateway
   Validation"): trigger a real event, confirm the card lands in Discord, read
   it back via the Discord REST API. Validate, commit and push, then run
   `just install` and ask Mable primary to activate with `acp server restart`.
