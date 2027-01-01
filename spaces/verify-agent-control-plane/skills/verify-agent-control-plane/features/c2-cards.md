# C2 mobile cards

## Sub-features

The kernel's c2 module (praesidium-kernel `modules/c2`) is the card controller: it builds the view, carries out every action and does the background work (T-18443). ACP is the phone's transport to it and writes no c2 or `hrc/asks` record (T-18501). The law is c2 `docs/card-contract.md`, §12 "Mobile wire" for the phone and §17 for the module. `controller-host.ts`, `hrc-adapter.ts` and the rest of the old controller stay in the tree, out of use, until T-18442 deletes them with c2-core.

What ACP adds to an action (`src/c2/card-actions.ts`), within 28 s in all:
- it asks `c2.check`, and a finished answer that isn't allowed goes to the phone, a repeat's recorded result included;
- when the check says `openSeatFirst`, it opens the thread's own stopped seat under the thread lock and names that runtime in `c2.act`. The open has its own HRC key: under the requestId, HRC would take the answer for a repeat of the open and drop it. A refused open is `not_submitted {start_failed}`, an unconfirmed one `unknown_outcome`, and neither calls `c2.act`;
- it asks `c2.result` every 100 ms. 503 `not_submitted` needs a finished answer or a refused open. 503 `home_unavailable` means the kernel refused the connection or serves no such operation. Everything else, a lost reply and `program_unavailable` included, is `unknown_outcome`;
- the reconcile GET returns a finished act, answers `unknown_outcome` with `replayed: true` for a running one, and otherwise returns what `c2.receipt` reads, with its reason.

The transport is:
- the card source. ACP follows the `seat`, `seat.ext`, `workstream` and `feed` rows and calls `c2.view` on a change, at most once per 2 s, at `nextChangeAt`, every 30 s and after an action. While the kernel or module is away it serves the last view with `home.stale`, or 503 `home_unavailable` when it has none. `src/c2/card-wire.ts` names every field that may leave ACP: `detailRef` is a private path and becomes an opaque artifact id, and the module's `member`, `complete`, `nextChangeAt` and document revision stay inside. The wire `revision` is a hash of the outgoing card content alone;
- the v2 snapshot and long poll. `view=waiting` selects waiting and answerable feed items and their live dependencies, with exact entries and the same global revision. Repeated `retain` values use the URL-encoded `<seat.sessionRef>#<itemId>` from the mobile feed. The client clears `after` when selection changes. More than 32 distinct retained identities selects full;
- the paint trace. The snapshot logs aggregate fence readiness, the module's `home.state` as `homeState` and its `complete` as `memberOwnersComplete`, and `traceId` (or a UUID `X-Request-Id`) joins the applied snapshot to its paint report;
- actions with receipts and replay. `capabilities.actions` is the module's list (answer, compose, jump, delegate, rotate, elucidate, release, delete, snooze). only the fields of §12.4's Response and `started` reach the phone;
- photos on an `answer` or `compose` (T-17773). `imageUploadIds` name uploads staged under the action's `requestId`; ACP appends their local paths to the text before c2 admission. A missing photo, a remote seat or an absent image store is `not_submitted` with the reason;
- read-only reconciliation;
- row explanations (`c2.detail` HTML);
- the `acp c2 scope` operator CLI, which calls the module's `c2.scope` as Lance.

The v1 card routes remain registered and answer 410 `wire_version_unsupported`, so an old phone build fails closed. Row policy, receipts and outcomes belong to the module. HRC annotations are the only store.

Source anchors (repo-relative): packages/acp-server/src/c2 (card-actions, cards, routes, artifacts, config); packages/acp-cli/src/commands/c2.ts; packages/acp-server/test/c2. Exact tracked surface inventory follows; a mapping is not a behavioral assertion.

- Surface: `cli:acp c2 []`
- Surface: `cli:acp c2 scope []`
- Surface: `cli:acp c2 scope set [--allow --json --table]`
- Surface: `cli:acp c2 scope show [--json --table]`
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

The card routes use the existing mobile bearer tier. The exact paint trace POST uses the strict tier and requires an unscoped paired device off socket loopback, including when enrollment enforcement is off. It accepts up to 2 KiB of paint metadata and returns `{"ok":true}` on success. The card service exists wherever acp-server has an HRC client, and uses the kernel at `PRAESIDIUM_KERNEL_SOCKET`.

The scope row is `{subject: seat, ns: c2, kind: config, id: scope}` on the Vesta seat, and an absent row allows nothing. Vesta's own asks record is shown whatever the scope says.

The loopback member supplement uses `GET /v1/c2/cards/members?v=2`. Follow its cursor through the same revision and replace the supplement after the final page. Thread workspace v2 returns scoped Cards. The desktop `GET /v1/c2/threads?v=2` drawer counts the same answerable rows. Submit an assigned scoped fixture answer to `POST /v1/mobile/c2/threads/:id/actions` and reconcile by the original continuity and request ID. The working Ready stays on the completion sheet.

## Driving it

Route behavior is proven by `bun test packages/acp-server/test/c2`. That runs the real router and listener on Bun.serve and a real hrc-sdk client over a unix-socket HRC double. The double mirrors rusthrc's annotation admission, attention, sessions, runtimes and fenced literal input. A kernel socket double (`fake-kernel.ts`) projects the HRC double's rows and carries out actions with c2-core, in the shapes a real kernel answered with. The suite covers:
- the v2 snapshot and long poll, and the v1 410s (no write, no send);
- answer round trip: the question in the text, `sent` stamped per row, the row claim's outcome and one ledger act per row;
- replay and mismatch, a two-client race on one row, reconciliation;
- ACP's own rules for an action: call order, the open, and what each kernel error tells the phone (`card-actions.test.ts`);
- explanation artifact refusals.

The module's own tests cover claims, recovery, the nudge, wakes and the rotated line (`modules/c2/test_cards.py`).

End to end, `var/wrkq-artifacts/T-18501/rig.py` starts an isolated HRC, wrkqd, kernel and ACP. Its `a1` to `a5` scripts answer live and stopped seats through the routes, and take ACP or the kernel away in the middle.

Read-only live checks:
- `GET /v1/mobile/c2/v2/snapshot` on 18470 (`wire: 2`);
- `GET /v1/mobile/c2/cards` answers 410;
- `acp c2 scope show --table`.

Actions run only against C2-owner-provided disposable fixture seats (on the isolated rig, or a fixture seat the C2 owner has cleared in production scope), never against a real seat's rows.

Scratch-only driving is narrow. acp-server has the card service only when `ACP_REAL_HRC_LAUNCHER=1` wires an HRC client, and dev-env does not set that flag by default. A default dev-env acp-server therefore has no C2 service. It answers as follows (T-12334; T-12767 for the last three v2 routes):
- `GET /v1/mobile/c2/v2/snapshot`: 503 `home_unavailable` within 0 ms, because the route needs the C2 service, not only a kernel;
- `POST /v1/mobile/c2/v2/actions` (an `answer` and a `delete` both, T-14892), `GET /v1/mobile/c2/v2/actions/:requestId` and `GET /v1/mobile/c2/v2/artifacts/:id`: 503 `home_unavailable`, with nothing executed;
- `GET /v1/mobile/c2/cards` and `POST /v1/mobile/c2/actions`: 410 `wire_version_unsupported` with `wire: 2`;
- `GET /v1/c2/cards/members?v=2`: 200 with `status: "unavailable"` and no entries (T-15954).

Launched with that flag and a kernel fixture that refuses `c2.view`, the snapshot is still 503 `home_unavailable`. Photos on a `delete` are 400, and an `answer` naming an unstaged photo is 404 `image_not_found` with `not_submitted` (T-17862).

A positive scratch snapshot or action needs that flag and an isolated kernel with the module. The fixture agents have `harness = "codex"`, so a birth would start a real provider session. That is outside upkeep authority.

## Gotchas

**Real seats**
- Never answer real rows. A POST to production 18470 steers a real seat, stamps `sent` on its HRC record and records ledger acts. If that seat has no live runtime, the steer starts it (§6b), which is a real provider birth. For a deliberate probe use a disposable `tabularasa` W- thread seat, never a mable seat, and delete its asks record, ping, items and receipts afterwards.
- The module also sends lines to seats on its own:
  - the backstop line to a seat in scope that ends a lit turn without an open row;
  - the review wake and the rotated line to Vesta.

  Widening the scope row widens that, so treat `acp c2 scope set` as a production change. It changes what every host shows and pings within one pass. Run it only with the scope owner's authority (mable@agent-control-plane per D5, at the C2 owner's ruling, or Lance).

**The live kernel**
- An acp-server started without `PRAESIDIUM_KERNEL_SOCKET` uses the live kernel, so a card action sent to it acts on Lance's real cards. Give every probe an isolated kernel, or send it no action.

**Uncertain outcomes**
- A send that timed out is `unknown_outcome`. The row claim stays held and the row later reads `uncertain`. Only Lance's `release`, after checking the seat transcript, frees it. Never delete a claim or resend by hand.

**Activation**
- Activation is `acp server restart`, by Mable only. `acp` is source-linked to the canonical checkout, so uncommitted C2 work there goes live on any restart or crash.

## Proven when

`bun test packages/acp-server/test/c2` green proves ACP's routes against the HRC and kernel doubles only.

Installed proof is owner-driven and recorded on c2 T-12239. It covers card contract rev 4.1 §11 and seat-asks §8, against installed max3 on a fixture seat the C2 owner cleared. The live readback of one fixture answer must show:
- the seat transcript with the exact text, including the question;
- `sent {by, runId, at, text}` on the row in `seat_annotations`;
- the receipt `done`;
- one `session.annotation.action` per answered row with `requestId`.

It also needs the backstop's single ping and its re-arm, and a rotation that changes no asks record. The phone's half is the §12.7 gates (hrc-ios T-12259). A snapshot alone proves nothing about actions.
