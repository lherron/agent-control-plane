# C2 mobile cards

## Sub-features

ACP hosts the always-on C2 controller (`@praesidium/c2-core` 0.15.0, pinned exactly) and the phone's transport for seat questions. Cards are read from the kernel's c2 module (praesidium-kernel `modules/c2`, `c2.view` and `c2.threads`); the controller only acts and does the background work (T-16889). The law for both is c2 `docs/card-contract.md` (wire law §12 "Mobile wire", version 2). A seat's open questions are rows in its own HRC record `{subject: seat, ns: hrc, kind: asks, id: open}` (hrc-runtime seat-asks r1.3). The controller reads those rows and does the following:
- runs the turn-end backstop (one `[c2]` line to a seat that ended a lit turn with no open row, on a `c2.ping`). Since rev 5.23 the line goes out 5 minutes after the turn ended, any new turn cancels it, and a turn that only replied to the line earns no other (`c2: ping … asks skipped own_reply` in the log). ACP's `lastPrompt` answers that from the seat's newest `turn.user_prompt` event;
- respects rev 5.21 timed seat quiet from Vesta’s separate c2/config/quiet record. Suppress review, rotation and backstop messages until expiry or removal. Open rows and basic cards retain actions in All with optional wire 2 `quietUntil` and `waiting: false`. Normal hold deadlines continue independently.
- wakes Vesta after 15 seconds. Rev 5.20 holds unsent, unreviewed questions outside her own record until review or 15 minutes from firstSeenAt. During the hold, wire 2 includes optional `withVestaUntil` and `waiting: false`. All stays answerable. ACP reads the view again at the module's `nextChangeAt`, so waiting status changes at expiry. In rev 5.13, review wakes and acted lines include an `open=N` trailer listing remaining questions from the Waiting on me feed when entries remain;
- sends the rotated line, which a fresh HRC seat handoff for that same seat suppresses (T-12715), as does the seat ending because its own thread closed (rev 5.16, T-15898). HRC is the only handoff store; ACP stopped reading wrkq handoffs in 542d138;
- writes the seat-scoped `c2.item` feed copies, as their only writer (rev 5, T-12642);
- delivers answers under per-row claims with receipts. A row whose claim is pending or unknown refuses a second answer with `card_not_open`; an unknown row id is `invalid_action`. An `answer` or `compose` to a seat that has a row but no live runtime is the steer alone, with c2's previous-session note in front; HRC starts the seat on that steer and ACP makes no start call (rev 5.5 §6b). A W- thread seat is the exception: ACP opens it through its thread first, and a refused open is `not_submitted` with the thread's reason;
- recovers and prunes.

The transport is:
- the card source. ACP follows the `seat`, `seat.ext`, `workstream` and `feed` rows and calls `c2.view` on a change, at most once per 2 s, at `nextChangeAt`, every 30 s and after an action. While the kernel or module is away it serves the last view with `home.stale`, or 503 `home_unavailable` when it has none. `src/c2/card-wire.ts` names every field that may leave ACP: `detailRef` is a private path and becomes an opaque artifact id, and the module's `member`, `complete`, `nextChangeAt` and document revision stay inside. The wire `revision` is a hash of the outgoing card content alone;
- the v2 snapshot and long poll. `view=waiting` selects waiting and answerable feed items and their live dependencies, with exact entries and the same global revision. Repeated `retain` values use the URL-encoded `<seat.sessionRef>#<itemId>` from the mobile feed. The client clears `after` when selection changes. More than 32 distinct retained identities selects full;
- the paint trace. The snapshot logs aggregate fence readiness, the module's `home.state` as `homeState` and its `complete` as `memberOwnersComplete`, and `traceId` (or a UUID `X-Request-Id`) joins the applied snapshot to its paint report;
- actions with receipts and replay. `capabilities.actions` is the module's list (answer, compose, jump, delegate, rotate, elucidate, release, delete, snooze). `delete` (rev 5.12, T-14844) is c2-core's: its preflight, the asks CAS put without the row, the `delete` ledger act and the item closing `deleted`;
- photos on an `answer` or `compose` (T-17773). `imageUploadIds` name uploads staged under the action's `requestId`; ACP appends their local paths to the text before c2 admission. A missing photo, a remote seat or an absent image store is `not_submitted` with the reason;
- read-only reconciliation;
- row explanations (`c2.detail` HTML);
- the acted line to Vesta;
- the `acp c2 scope` operator CLI for the Vesta-seat scope row.

The v1 card routes remain registered and answer 410 `wire_version_unsupported`, so an old phone build fails closed. Row policy, receipts and outcomes belong to c2-core. HRC annotations are the only store.

Source anchors (repo-relative): packages/acp-server/src/c2 (config, hrc-adapter, controller-host, routes, artifacts, scope); packages/acp-cli/src/commands/c2.ts; packages/acp-server/test/c2. Exact tracked surface inventory follows; a mapping is not a behavioral assertion.

- Surface: `cli:acp c2 []`
- Surface: `cli:acp c2 scope []`
- Surface: `cli:acp c2 scope set [--allow --json --table --vesta-seat]`
- Surface: `cli:acp c2 scope show [--json --table --vesta-seat]`
- Surface: `route:GET /v1/c2/cards/members @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/c2/v2/actions/:requestId @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/c2/v2/artifacts/:id @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/c2/v2/snapshot @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/mobile/c2/threads/:id/actions @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/c2/v2/actions @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/mobile/c2/v2/refresh-trace @ packages/acp-server/src/routing/exact-routes.ts`
The four v1 routes below answer 410 `wire_version_unsupported` and execute nothing.

- Surface: `route:GET /v1/mobile/c2/actions/:requestId @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/c2/artifacts/:id @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/c2/cards @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/mobile/c2/actions @ packages/acp-server/src/routing/exact-routes.ts`

## How to get to it

The card routes use the existing mobile bearer tier. The exact paint trace POST uses the strict tier and requires an unscoped paired device off socket loopback, including when enrollment enforcement is off. It accepts up to 2 KiB of paint metadata and returns `{"ok":true}` on success. The controller starts wherever acp-server has an HRC client. `ACP_C2_VESTA_SEAT` defaults to `agent:vesta:project:c2:task:primary`, and the node id comes from HRC `status.node.nodeId`.

The production-Vesta instance also observes out-of-scope seats that hold c2 rows; its one-release legacy prune reaches them. An instance with any other Vesta sees only that Vesta and its scope.

The scope row is `{subject: seat, ns: c2, kind: config, id: scope}` on the Vesta seat, and an absent row allows nothing. Vesta's own asks record is shown whatever the scope says. The fixture instance recipe (port 18471, fixture Vesta) is `var/wrkq-artifacts/T-12207/fixture-instance.md`.

The loopback member supplement uses `GET /v1/c2/cards/members?v=2`. Follow its cursor through the same revision and replace the supplement after the final page. Thread workspace v2 returns scoped Cards. The desktop `GET /v1/c2/threads?v=2` drawer counts the same answerable rows. Submit an assigned scoped fixture answer to `POST /v1/mobile/c2/threads/:id/actions` and reconcile by the original continuity and request ID. The working Ready stays on the completion sheet.

## Driving it

Route and controller behavior is proven by `bun test packages/acp-server/test/c2`. That runs the real router and listener on Bun.serve and a real hrc-sdk client over a unix-socket HRC double. The double mirrors rusthrc's annotation admission, attention, sessions, runtimes and fenced literal input. Cards come from a kernel socket double (`fake-kernel.ts`) that projects the HRC double's rows with c2-core. The suite covers:
- the v2 snapshot and long poll, and the v1 410s (no write, no send);
- answer round trip: the question in the text, `sent` stamped per row, the row claim's outcome and one ledger act per row;
- replay and mismatch, a two-client race on one row, reconciliation;
- a literal-input timeout (unknown_outcome, claim held, recovery records unknown and the row becomes `uncertain` with `release`);
- explanation artifact refusals, annotation capacity, scope narrowing, the acted line, the rotated line from the HRC runtime record, and instance ownership.

c2-core's own suite (c2 `packages/c2-core`) covers the row-claim interleavings and the backstop.

Read-only live checks:
- `GET /v1/mobile/c2/v2/snapshot` on 18470/18471 (`wire: 2`);
- `GET /v1/mobile/c2/cards` answers 410;
- `acp c2 scope show --table`.

Actions run only against C2-owner-provided disposable fixture seats (the 18471 fixture instance, or a fixture seat the C2 owner has cleared in production scope), never against a real seat's rows.

Scratch-only driving is narrow. acp-server hosts the controller only when `ACP_REAL_HRC_LAUNCHER=1` wires an HRC client, and dev-env does not set that flag by default. A default dev-env acp-server therefore has no C2 service. Even with `ACP_C2_VESTA_SEAT` set to a fixture Vesta, it answers as follows (T-12334; T-12767 for the last three v2 routes):
- `GET /v1/mobile/c2/v2/snapshot`: 503 `home_unavailable` within 0 ms, because the route needs the C2 service, not only a kernel;
- `POST /v1/mobile/c2/v2/actions` (an `answer` and a `delete` both, T-14892), `GET /v1/mobile/c2/v2/actions/:requestId` and `GET /v1/mobile/c2/v2/artifacts/:id`: 503 `home_unavailable`, with nothing executed;
- `GET /v1/mobile/c2/cards` and `POST /v1/mobile/c2/actions`: 410 `wire_version_unsupported` with `wire: 2`;
- `GET /v1/c2/cards/members?v=2`: 200 with `status: "unavailable"` and no entries (T-15954);
- `acp c2 scope show --vesta-seat <fixture>` against the scratch HRC: `unknown_host_session` (exit 1), because a fixture seat with no home has no host session.

Launched with that flag, a fixture Vesta and a kernel fixture that refuses `c2.view`, the snapshot is still 503 `home_unavailable`. Photos on a `delete` are 400, and an `answer` naming an unstaged photo is 404 `image_not_found` with `not_submitted` (T-17862).

A positive scratch snapshot or action needs that flag, a kernel fixture that serves `c2.view`, and a homed fixture Vesta. The fixture agents have `harness = "codex"`, so a birth would start a real provider session. That is outside upkeep authority.

## Gotchas

**Real seats**
- Never answer real rows. A POST to production 18470 steers a real seat, stamps `sent` on its HRC record and records ledger acts. If that seat has no live runtime, the steer starts it (§6b), which is a real provider birth. For a deliberate probe use a disposable `tabularasa` W- thread seat, never a mable seat, and delete its asks record, ping, items and receipts afterwards.
- Since rev 4, the controller also sends lines to seats on its own:
  - the backstop line to a seat in scope that ends a lit turn without an open row;
  - the review wake and the rotated line to Vesta.

  Widening the scope row widens that, so treat `acp c2 scope set` as a production change. It writes the live HRC row as `agent:lance` and changes what every host shows and pings within one tick. Run it only with the scope owner's authority (mable@agent-control-plane per D5, at the C2 owner's ruling, or Lance).

**A second controller**
- Any acp-server pointed at the live HRC socket without `ACP_C2_VESTA_SEAT` becomes a second production-Vesta controller, with backstop, wakes, recovery and prune on real seats. That includes an isolated probe instance, so set the fixture Vesta, or don't give a probe the live HRC.

**Uncertain outcomes**
- A literal-input timeout is `unknown_outcome`. The row claim stays held and the row later reads `uncertain`. Only Lance's `release`, after checking the seat transcript, frees it. Never delete a claim or resend by hand.

**Activation**
- Activation is `acp server restart`, by Mable only. `acp` is source-linked to the canonical checkout, so uncommitted C2 work there goes live on any restart or crash.

## Proven when

`bun test packages/acp-server/test/c2` green proves route and controller-host behavior against the HRC double only.

Installed proof is owner-driven and recorded on c2 T-12239. It covers card contract rev 4.1 §11 and seat-asks §8, against installed max3 on a fixture seat the C2 owner cleared. The live readback of one fixture answer must show:
- the seat transcript with the exact text, including the question;
- `sent {by, runId, at, text}` on the row in `seat_annotations`;
- the receipt `done`;
- one `session.annotation.action` per answered row with `requestId`.

It also needs the backstop's single ping and its re-arm, and a rotation that changes no asks record. The phone's half is the §12.7 gates (hrc-ios T-12259). A snapshot alone proves nothing about actions.

The rev 5 additions (feed items, start-on-answer, handoff-suppressed rotation, the answer header of rev 5.6, the offline-Vesta wake of rev 5.8, Delete of rev 5.12, thread-member Cards of rev 5.15 and the thread-close wake suppression of rev 5.16) are source-tested in `packages/acp-server/test/c2`; their installed acceptance belongs to the C2 owner (T-12642, T-12645, T-12715, T-14451, T-14629, T-14844, T-15351, T-15898). This map claims no installed proof for them.
