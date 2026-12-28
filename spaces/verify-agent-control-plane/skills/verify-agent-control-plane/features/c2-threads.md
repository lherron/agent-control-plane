# C2 threads

## Sub-features

The phone and Mac composers stream kernel picks as NDJSON. A Send records the chosen pick and context in the mobile input ledger and returns a thread, comment or fenced seat receipt. Main seats use the project default with overrides in `prae ext get P-00918 route policy main`. Routed new threads bind Vesta in the chosen project and cover it. With no project they use the mobile c2 default.

The loopback thread routes create Lance-owned wrkq workstreams under `c2/threads`, read bodies and etags, edit with fences, open with continuation resume, and close with outcomes. A thread's own seat is named by its `acp/thread/seat` extension and has a W-id scope. Bookmarks use the independent HRC work register. The sweep discovers live dedicated runtimes and applies the idle and attention policy to open and completed threads. Both gateways share a per-thread sequence for Open, Close, Reopen and sweep cleanup. Completed history pages on owner completion time. Reopen keeps the same workstream and can resume a dedicated seat's saved continuation.

A thread's Vesta is its working seat when that seat is Vesta in any project, else its companion record, else the c2 default that project-less creation uses. `acp c2 thread rebind` moves a thread's own seat to the same agent in another project: it rewrites the seat record and a companion naming the old scope under their etag fences, refuses a busy old seat, moves the HRC workstream work to the new session once it exists, and starts or archives nothing.

Open rows on the active mobile list (`GET /v1/mobile/c2/threads?v=2`) carry `summaryAvailability` and an optional status and task `summary`. See [the gateway guide](../../../../../docs/mobile-gateway-surface.md).

An `ask` may carry `imageUploadIds`, staged on the create-image route under the ask's `<exchangeId>/<attempt>` as one percent-encoded path component. A retry keeps the first attempt's uploads. The exchange returns the original question and the ids, and only the delivered envelope has the photo paths (T-17773).

- Surface: `route:POST /v1/c2/route/pick @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/c2/route/send @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/mobile/c2/route/pick @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/mobile/c2/route/send @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/c2/threads/create-image-uploads/:requestId @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/c2/threads @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/c2/threads/:id @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/c2/threads/options @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:PATCH /v1/c2/threads/:id @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/c2/threads @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/c2/threads/:id/close @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/c2/threads/:id/open @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/c2/threads/:id/reopen @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/c2/threads/:id/rebind @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `cli:acp c2 thread []`
- Surface: `cli:acp c2 thread rebind [--actor --if-match --json --seat --server --table]`

- Surface: `route:GET /v1/c2/threads/:id/activity @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/c2/threads/:id/done @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/c2/threads/:id/sources @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/c2/threads/:id/tasks/:tid/artifacts @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/c2/threads/:id/tasks/:tid/artifacts/*path @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/c2/threads/:id/timeline @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/c2/threads/:id/pins @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/c2/threads/:id/thoughts @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/c2/threads/:id/activity @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/c2/threads/:id/done @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/c2/threads/:id/sources @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/c2/threads/:id/tasks/:tid @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/c2/threads/:id/tasks/:tid/artifacts @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/c2/threads/:id/tasks/:tid/artifacts/*path @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/c2/threads/:id/thought-images/:attachmentId @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/c2/threads/:id/timeline @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/c2/threads/:id/pins @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/c2/threads/:id/thought-image-uploads @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/c2/threads/:id/thoughts @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:PATCH /v1/mobile/c2/threads/:id/thoughts/:commentId @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:PATCH /v1/mobile/c2/threads/:id @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/c2/threads/:id/close @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/c2/threads/:id/reopen @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/c2/threads/create-image-uploads/:requestId @ packages/acp-server/src/routing/param-routes.ts`

- Surface: `route:POST /v1/c2/threads/:id/asks @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/c2/threads/:id/exchanges @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/c2/threads/:id/proposals/accept @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/c2/threads/:id/proposals/decline @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/c2/threads/:id/tasks/link @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/c2/threads/:id/asks @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/c2/threads/:id/exchanges @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/c2/threads/:id/proposals/accept @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/c2/threads/:id/proposals/decline @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/c2/threads/:id/tasks/link @ packages/acp-server/src/routing/param-routes.ts`

## How to get to it

Call ACP's `/v1/c2/threads` routes on loopback. An absent socket peer and a non-loopback peer are denied. The composer options read the existing ASP agent catalog and wrkq project registry, merging matching ACP admin presentation/default fields; bodies come from wrkq. Bookmark choices are running standing seats only: T-/W- scopes are excluded before work reads, and the HRC owner has no bounded enumeration of parked seats. The read never pages historical sessions. Write bodies carry `requestId`, and edits/close carry the `expectEtag` returned by Read. Instance c2 config exposes `threadIdleMs` (default four hours) and `threadSweepMs` (default ten minutes), populated from `ACP_C2_THREAD_IDLE_MS` and `ACP_C2_THREAD_SWEEP_MS`.

## Driving it

Read a paged workspace with `?v=2&history=paged` on either detail route. The initial payload includes `doneCount`, the newest timeline page, and its revision and continuation. Fetch Done rows from `/done` on expansion. Use `/timeline` for both older roots and older children of a thought. Child pages name their parent, even when that thought had zero inline children. A changed owner cursor returns `409 cursor_changed`. Reload the affected section from its first page when that happens. Unpaged v2 clients retain the original output and history windows.

Owner-authorized real-seat acceptance is `~/praesidium/var/wrkq-artifacts/T-13298/run-acceptance.sh`. It uses an isolated ACP router on 18479, real wrkq/HRC, disposable cody seats, and a scratch Vesta/config so it does not become a second production card controller. Read its README before running. It creates real workstreams, starts real providers, sends bookmark mail, writes terminal notes to the project Mable, then retires the seats and archives its rows. The default shortened sweep applies to every recorded thread seat on this node, so run it only with the C2 owner's authority.

Scratch, refusals only (T-13648): a dev-env acp-server has no HRC client for threads (no `ACP_REAL_HRC_LAUNCHER`). There, `GET /v1/c2/threads/options` answers 503 `unknown_outcome` `hrc_unavailable`, a read of an absent W- id answers 400 `refused` `WRKQ_NOT_FOUND` from the scratch ledger, and create/edit/close bodies missing `requestId` or `expectEtag`, or that are not JSON, answer 400 `refused` before any owner call. An empty `thoughts` body is 400, and an `asks` post, `timeline` or thought image for an absent W- id is 404 (T-15954). A `rebind` without `expectEtag`, or with a seat scope that names another thread, is 400, and a well-formed one for an absent W- id is 400 `WRKQ_NOT_FOUND`, as is `acp c2 thread rebind`. The active mobile list answers 200 with no threads, so it proves no summary (T-16558). Without HRC there is no mobile input store: `route/pick` and `route/send`, desktop and mobile, answer 503 `input_store_unavailable`, and a create-image upload with a valid request id is 503 `upload_unavailable` (a bad one is 400 `requestId_required`). A thought edit refuses a malformed thread id with 404, a missing `expectEtag` or `body` with 400, and an absent W- id with 404 `thread_not_found`, as does a task detail read (T-17093). With `ACP_REAL_HRC_LAUNCHER=1` a create-image upload is staged with 201, its repeat returns the same `uploadId`, and an `<exchangeId>/1` key is accepted while `/0` is 400 (T-17862). Never send a valid create, open, close, thought or ask from a scratch probe: it writes a workstream and starts a provider seat.

## Gotchas

Wrkq replay is separate from HRC's start/steer keys and the work etag. Later owner refusal never rolls back a created thread. Named outcomes distinguish `seat_record_refused`, `start_failed`, `work_refused`, `prompt_not_sent`, `seat_refused`, and `conflict`; uncertain starts are never reported started. Open never falls back to a fresh conversation for a seat that has run. Close keeps continuation, and its Mable note is recorded with `note`, which never presents or wakes a seat. Never run the acceptance's shortened sweep as a second production service. Installed ACP activation remains Mable's restart operation.

## Proven when

The rerunnable real-owner result demonstrates a W row and extension, workstream binding, first prompt with the thread line, steer during that turn, edit/conflict, protected attention/bookmarks, idle archive, remembered context after resume, recovery after a refused start, closed outcome, one terminal note without presentation, and cleanup. The isolated router proves source behavior against real installed owners. Claim installed ACP activation only after Mable restarts it and the live 18470 routes are smoked.
