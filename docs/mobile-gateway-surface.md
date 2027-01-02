---
id: agent-control-plane/mobile-gateway-surface
title: Mobile and iOS Gateway Surface
kind: reference
authority: descriptive
status: active
visibility: internal
provenance: authored
---

# Mobile and iOS gateway surface

There are **two distinct mobile-facing surfaces** in this repo. They are easy
to conflate because both are described as "the mobile gateway" in
higher-level docs, but they are different code, different ports, and
different maturity levels.

## 1. `/v1/mobile/*` — embedded in acp-server (production surface)

This is the surface a real iOS/mobile client should point at. It is served
directly by `acp-server` on its normal port (`127.0.0.1:18470`), implemented
in `packages/acp-server/src/handlers/mobile.ts` and `mobile-ws.ts` (routed
in `packages/acp-server/src/routing/{exact-routes,param-routes}.ts`) — the
same process and port as every other ACP HTTP route, restarted the same way
(`acp server restart`).

Routes:

| Route | Kind | Purpose |
|---|---|---|
| `GET /v1/mobile/health` | http | Health/capability probe. |
| `GET /v1/mobile/quota` | http | Read Codex, Claude, and Antigravity subscription quota from the local kernel. |
| `GET /v1/mobile/load` | http | Read local load or a single named peer. |
| `GET /v1/mobile/foundry/observations` | http | Foundry UI only. Returns snapshots sorted by project. Use `?project=<name>` for one project (404 if unknown). A failed snapshot has unavailable coverage. When Foundry can't be reached, the last good answer comes back with `stale: true`, or 503 if there is none. |
| `GET /v1/mobile/pairing`, `POST /v1/mobile/pair` | http | Device pairing. |
| `GET /v1/mobile/jobhunt/triage` | http | Forward to Jobhunt `GET /api/hunt/mobile/triage`. |
| `GET /v1/mobile/jobhunt/leads/:id` | http | Forward to Jobhunt `GET /api/hunt/mobile/leads/:id`. |
| `POST /v1/mobile/jobhunt/leads/:id/decision` | http | Forward to Jobhunt `POST /api/hunt/mobile/leads/:id/decision`. |
| `POST /v1/mobile/jobhunt/leads/:id/ask` | http | Forward to Jobhunt `POST /api/hunt/leads/:id/ask`. |
| `GET /v1/mobile/jobhunt/summary` | http | Forward to Jobhunt `GET /api/hunt/mobile/summary`. |
| `GET /v1/mobile/jobhunt/wordings` | http | Forward to Jobhunt `GET /api/hunt/mobile/wordings`. |
| `GET /v1/mobile/jobhunt/wordings/:id` | http | Forward to Jobhunt `GET /api/hunt/mobile/wordings/:id`. |
| `POST /v1/mobile/jobhunt/wordings/:id/decision` | http | Forward to Jobhunt `POST /api/hunt/mobile/wordings/:id/decision`. |
| `GET /v1/mobile/jobhunt/resumes` | http | Forward to Jobhunt `GET /api/hunt/mobile/resumes`. |
| `GET /v1/mobile/jobhunt/resumes/:jobId` | http | Forward to Jobhunt `GET /api/hunt/mobile/resumes/:jobId`. |
| `GET /v1/mobile/jobhunt/resumes/:jobId/pdf` | http | Forward to Jobhunt `GET /api/hunt/mobile/resumes/:jobId/pdf`. A 200 `application/pdf` passes as bytes. |
| `GET /v1/mobile/dashboard` | websocket | Session dashboard snapshot + live updates (`dashboard_snapshot` envelope) — this is what gateway-discord itself polls to detect steerable active runs. |
| `GET /v1/mobile/history` | http | Progressive history / timeline paging. |
| `GET /v1/mobile/projects` | http | Every wrkq project for the New Session picker: `projects` (sorted slugs) and `shortByProject` (slug to short name, when one is set). |
| `GET /v1/mobile/dm/targets` | http | DM target discovery. |
| `POST /v1/mobile/messages/query`, `POST /v1/mobile/messages/dm` | http | Collaboration-ledger query and room-envelope send. |
| `GET /v1/mobile/messages/watch` | http/ws | Message watch stream. |
| `POST /v1/mobile/sessions` | http | Provision a new session — a suffix-roster slot for the quick-pick lanes, or the one exact scope the operator named. The client supplies a stable `requestId` per button press; transport retries reuse it. |
| `POST /v1/mobile/seats/:seat/open` | http | Open a seat HRC already knows, by its percent-encoded handle. See [Opening a seat](#opening-a-seat). |
| `POST /v1/mobile/sessions/:hostSessionId/input` | http | Submit input to a session. With `sourceKind: remote_runtime_projection`, text goes to the seat's home node and needs `sessionRef` and both fences; the row's `capabilities.literalInput` says whether that home supports it. After `input_not_admitted` or `input_uncertain`, sending the same body again is safe until an outcome carries `final: true`. |
| `POST /v1/mobile/sessions/:hostSessionId/interrupt` | http | Interrupt a session. With `sourceKind: remote_runtime_projection` it runs on the seat's home node and needs `sessionRef` and both fences; the row's `capabilities.interrupt` says whether that home supports it. After `interrupt_uncertain`, sending it again is safe. |
| `POST /v1/mobile/sessions/:hostSessionId/restart` | http | End the session's conversation and relaunch the same scope fresh through HRC's semantic restart. |
| `POST /v2/mobile/sessions/:hostSessionId/restart` | http | Fenced session restart, including a model and effort change. |
| `GET /v1/mobile/sessions/:hostSessionId/timeline`, `.../diagnostics` | websocket | Per-session timeline frames and raw diagnostics; the path's `hostSessionId` is the only routing authority. |
| `POST /v1/mobile/sessions/:hostSessionId/read-aloud` | http | Start the spoken summary of one finished answer. See [Reading an answer aloud](#reading-an-answer-aloud). |
| `GET /v1/mobile/sessions/:hostSessionId/read-aloud?sessionRef=…&generation=N&hrcSeq=N` | http | How that summary is going. It never starts one. |
| `GET /v1/mobile/sessions/:hostSessionId/files/:hrcSeq/:index` | http | Read a linked assistant file by event and occurrence. |
| `GET /v1/mobile/sessions/:hostSessionId/images/:hrcSeq` | http | Fetch the raw image of an exact timeline tool result using its `ledgerIncarnationId`. |
| `GET /v2/mobile/sessions` | http | Paginated session index. `pageInfo.nodeNames` maps each peer node ID to its machine's hostname (`svc` to `mini`), read from the peer's HRC endpoint; a name that can't be found within 250 ms is left out. The v2 dashboard snapshot carries the same `pageInfo`. |
| `GET /v2/mobile/sessions/:hostSessionId/revival?generation=N` | http | Read Continue and Recap eligibility for the exact selected host and generation. |
| `POST /v2/mobile/sessions/:hostSessionId/revival` | http | Continue a retained native session or start a fresh recap of the selected reaped session. |
| `GET /v2/mobile/sessions/:hostSessionId/revival/requests/:requestId?generation=N` | http | Read the receipt for an exact revival attempt. |
| `GET /v1/mobile/session-generations?sessionRef=…&limit=…&before=…` | http | A seat's sessions, newest first, with what can be resumed. See [Resuming an earlier session](#resuming-an-earlier-session). |
| `POST /v2/mobile/sessions/:hostSessionId/resume` | http | Stop the seat's live session and continue this earlier one as a new generation. |
| `GET /v2/mobile/sessions/:hostSessionId/resume/requests/:requestId?sessionRef=…&generation=N` | http | Read the receipt of a resume request. It never acts. |
| `GET /v2/mobile/dashboard` | websocket | Dashboard snapshot over the paginated, federation-aware session index. |
| `/v1/mobile/c2/v2/*` (`snapshot`, `actions`, `actions/:requestId`, `artifacts/:id`) | http | C2 mobile cards host (`packages/acp-server/src/c2/`). The v1 C2 paths (`/v1/mobile/c2/cards`, `actions`, `artifacts`) answer `410 wire_version_unsupported`. |
| `POST /v1/mobile/c2/route/pick` | NDJSON | Stream ranked destinations as a draft changes. |
| `POST /v1/mobile/c2/route/send` | http | Deliver the accepted destination once per draft id. |
| `GET /v1/mobile/c2/threads`, `GET /v1/mobile/c2/threads/:id` | http | C2 thread rows and thread detail. |
| `GET /v1/mobile/c2/threads/options`, `POST /v1/mobile/c2/threads`, `POST /v1/mobile/c2/threads/:id/open` | http | C2 composer options, dedicated-seat creation and session navigation. |
| `POST /v1/mobile/c2/threads/create-image-uploads/:requestId` | http | Stage a PNG or JPEG for a new thread's note. |
| `POST /v1/mobile/c2/threads/:id/vesta/open` | http | Open the canonical W-thread's exact main-lane Vesta session with `{requestId}`. Reuse the dedicated working Vesta when bound, or open a separate discussion seat. Completed threads return `thread_closed`. |
| `POST /v1/mobile/c2/threads/:id/reopen` | http | Reopen the owner record and resume its dedicated seat from a saved continuation. |
| `POST /v1/mobile/c2/threads/:id/thought-image-uploads` | http | Stage one PNG or JPEG for a thought. |
| `POST /v1/mobile/c2/threads/:id/thoughts` | http | Add a thought with optional staged images. |
| `PATCH /v1/mobile/c2/threads/:id/thoughts/:commentId` | http | Edit or add to one of Lance's thoughts on an open thread. |
| `GET /v1/mobile/c2/threads/:id/thought-images/:attachmentId` | http | Read a thought image with `?commentId=C-…` or a thread note image with `?source=note`. |
| `POST /v1/mobile/app-design/:project/open` | http | Open the working seat of the registered design thread. |
| `GET /v1/mobile/app-design/:project/comments` | http | List page comments and open counts by page. |
| `POST /v1/mobile/app-design/:project/comments` | http | Save a comment under the current design task. |
| `PATCH /v1/mobile/app-design/:project/comments/:id` | http | Complete or reopen a comment. |
| `GET /v1/mobile/app-feedback/:project/target` | http | Read the project's current feedback thread ID and title. |
| `POST /v1/mobile/app-feedback/:project/image-uploads` | http | Stage one PNG or JPEG for the project's feedback thought. |
| `POST /v1/mobile/app-feedback/:project/thoughts` | http | Save an app feedback thought and schedule the thread seat wake. |
| `GET /v1/mobile/sessions/:hostSessionId/attach-info` | http | Loopback-only attach descriptor for an embedded terminal (HRCMac). |
| `POST /v1/mobile/auth/pairing-code` | http | Loopback-only. Mint the single outstanding pairing code. |
| `GET /v1/mobile/auth/devices` | http | Loopback-only. Paired devices + enforcement posture. |
| `POST /v1/mobile/auth/devices/revoke` | http | Loopback-only. Revoke one device's bearer token. |
| `POST /v1/mobile/auth/devices/sessions` | http | Loopback-only. Allow or deny one Foundry UI or Signal Dial device the agent-session routes. |
| `POST /v1/mobile/auth/enforce` | http | Loopback-only. Arm/disarm bearer enforcement. |

### Semantic router

Both requests take `{requestId, text, imageUploadIds?, context?}`. Stage images on
`threads/create-image-uploads/:requestId`. The optional context fields are
`app`, `screen`, `project`, `seat` and `thread`. The loopback Mac routes omit
`/mobile` from all three paths.

Keep the id across edits. A new pick supersedes the previous pick for that id.
Read each `{ok:true,result}` line as it arrives. The first may be provisional
(`final:false`) with zero to three destinations. The settled line has
`final:true`. Keep provisional choices if the slow step fails.

Send the same body with the displayed result's `pickRef` and the accepted
`destination` id. A manual choice without a pick can omit `pickRef`. Ids are
`thread:W-12345`, `new:project`, `new:`, `main:project` or `seat:agent@project:task`.
Main-seat agent overrides live in `prae ext get P-00918 route policy main`.
A new thread runs Vesta in the chosen project or defaults to c2 without coverage.
Seat images require a local seat because its runtime reads local upload paths.
For a remote seat, ACP returns 422 with `remote_seat_images_unsupported`.
A pre-delivery refusal has `outcome: refused` with a reason.
Retry Send unchanged. A changed payload conflicts. On `uncertain`, show “may
have arrived” and open the seat.

The kernel's `threads.deliver` sends to seats and creates threads without
images, and keeps those outcomes. ACP waits up to 55 seconds for its answer,
then answers `uncertain`. If the kernel can't be reached and nothing was sent,
ACP answers `outcome: refused` with `thread_service_unavailable`. ACP itself
saves a message to an open thread and attaches a new thread's images. The `route_sends`
row in the mobile input ledger ties each request id to its message, destination
and pick. It holds a receipt only for what ACP delivered.

### Subscription quota

`GET /v1/mobile/quota` uses the shared mobile bearer gate. The HTTP 200
body is the `result` object from `prae quota get --json`, with `accounts`
and `notChecked` at the root. It includes provider-specific fields and all
reported windows, including Antigravity's Gemini and Claude and GPT groups.

The local kernel serves readings up to 60 seconds old by default. A client
can send one `maxAge` query parameter with an integer from 10 to 3600 seconds.
Pull to refresh uses `?maxAge=10`. An invalid age returns HTTP 400.
A provider failure stays in its account in the HTTP 200 body. When the kernel
has retained a good reading, the original `readAt` accompanies `errorAt`.
A failed kernel call returns HTTP 503 with `quota_unavailable`.

`?cached=1` returns the readings the kernel already holds, at any age, in the
same shape. It never contacts a provider, so check each account's `readAt` for
its age. It can queue for up to about 4 seconds behind another caller's live
read, because the kernel module handles one call at a time. A provider not read
since the kernel module started is named in `notChecked`, and `accounts` can be empty. Any other
`cached` value, a repeated `cached`, or `cached` with `maxAge` returns HTTP 400.
A kernel too old for cached reads returns the 503 above; ACP does not fall back
to a normal read.

### Machine load

`GET /v1/mobile/load` uses the shared mobile bearer gate. It returns `averages`,
the 1, 5 and 15 minute load averages, and `cores` for the machine running ACP.
With `?machine=mini` or `?machine=alphawin` it returns `machine` and `reachable`.
A successful sample adds `cores` and `value` (one-minute load on mini, processor
queue length on Windows). A reachable peer may have no sample. Peer readings come from HRC's
`GET /v1/node/load?node=svc|alphawin`.
`diskFreeBytes` is the free space on the volume that holds `~/praesidium`, for each of the three
machines. It is left out when unknown.
The response is `no-store` and HRC Mobile reads it every five seconds while its menu is open.

### Session timeline coverage

If HRC reports partial input presentation, ACP uses its classic timeline
projection for that generation and HRC ledger. The WebSocket snapshot's
`history` and the HTTP history response include optional
`inputPresentationGap: {reason: "input_presentation_incomplete", message: "Some input details are unavailable."}`.
This notice applies to the projection epoch. Its fields carry no source
position. Canonical atoms and the history high-water remain the source of
reconnect progress.

If HRC reports partial coverage during live follow, ACP sends a replacement
snapshot on the same WebSocket and continues from that snapshot's high-water.
Older cursors from the replaced epoch require a fresh snapshot. Healthy
epochs omit the notice.

User prompts that HRC lost and added back later carry a `recovered` object in
their payload and a newer sequence than their time. The timeline orders by
sequence, so it leaves them out of snapshots, history and live updates.
`prae seat find` and `prae seat history` return them.

Tool calls and their output older than 30 days are left out of snapshots, history
and live updates, so `timelineOrdinal` can skip numbers. Prompts and replies stay.

### Session timeline images

A tool-result block in `atom.payload.frame.blocks` can include
`image: {hrcSeq, ledgerIncarnationId, toolUseId, mime, width, height, bytes}`.
Use the exact host session that supplied the atom, including when reading
an older generation. Pass the reference's `ledgerIncarnationId` as a query
item on the image GET. For federated reads also pass the history selection's
`sessionRef`, `generation` and `sourceKind=remote_runtime_projection`.

The image GET uses the timeline's mobile bearer policy and returns raw PNG or
JPEG with private immutable caching. It returns 404 when the selection,
incarnation or sequence has no image. A temporarily unavailable session home
returns a retryable 503. Timeline and history frames carry image metadata and
retain sibling tool text. Claude Read supplies image bytes. A Codex
`image_view` result carries only a file path, so it has `files` instead.

### Files linked in assistant messages

HTTP history, WebSocket snapshots and live timeline updates include optional
`files` on the assistant Markdown block in both frames and atom payloads.
The original text stays intact. Each entry contains `hrcSeq`,
`ledgerIncarnationId`, zero-based local link `index`, `label`, `status`,
optional one-based `line`, and UTF-16 `start` and `length` covering the entire
link or image syntax in the block. Ready entries include `mime`, `bytes`
and, for images, `width` and `height`. The server inspects up to four files
concurrently with a 35 ms response budget. A `pending` entry can still be
fetched. Metadata is computed on response copies so it can change on replay.

Send `sessionRef`, `generation` and `ledgerIncarnationId` as query parameters
on the file GET. Off loopback this requires an unscoped or `api:vox` paired
bearer even when general enforcement is disabled. ACP rereads the exact assistant event
and selects the same link occurrence. A stale fence or absent occurrence
returns 404. File refusals have `{ok:false,code}` with `missing` (404),
`denied` (403), `too_large` (413), `unsupported` (415) or `remote` (409).
Any file on the gateway's machine that the event names is served, whatever its
folder, once links are resolved. `denied` covers a short list in
`mobile-message-files.ts`: SSH and GPG private keys, macOS keychains, and browser
password and cookie stores. Files of an unlisted type are served as `text/plain`
when they are UTF-8, and are otherwise `unsupported`. Text is limited to 1 MiB,
images and HTML to 10 MiB, and video to 64 MiB.
Skip remote links. Successful responses contain current bytes with
`private, no-store`. Refresh on redisplay.

A successful Codex `image_view` result carries the same `files` array on its
tool-result block, with one entry at index 0, zero `start` and `length`, and
the file name as its label. Only the four image types are served. If the file
was written after the view, its status is `changed` and the GET refuses it with
409, because those aren't the pixels the agent saw. The comparison uses the HRC
event's time, which trails the view by up to about 50 ms.

Three calls carry `files` on their tool-call block: a Neon `read_file` of an
image, Console `render_image` (`input.path`) and `SendUserFile`
(`input.files`). The last two accept the four image types, `.mp4` and `.mov`,
and `index` counts only accepted paths. The same `changed` rule applies from
the call's time. A call is recorded before its tool runs, so clients should
wait for a successful result before showing the files.

ACP follows HRC's events and keeps a clone of each picture or clip as a local
seat views, shows or links it, in `var/state/acp-server/viewed-pictures`. When
the original is `missing`, or `changed` since the view, metadata and the file
GET describe and serve the clone as `ready`. Without a clone, those statuses
stand. After a start or a break in the stream ACP looks back over the last 200
tool and message events. Clones go after 14 days, or oldest first above 10 GB.

A `context.compacted` event is a `session_status` frame whose block has that
status. Each keeps its own place in the timeline and never replaces another
status row. The payload may carry `data.preTokens` and `data.postTokens`.

ACP recognizes up to 32 local inline links or images per message, with
percent decoding, `:line` and `#L` fragments, and spaces before the destination. Absolute paths and local
`file:///` URLs can cross projects. ACP accepts files in these locations.

- Everything under `~/praesidium`, whatever its folder or name. Links inside it
  are followed, but a link that leads outside it is `denied`.
- Darwin's `/tmp` and the current user's `/var/folders/…/T` directory, including
  both `/private` spellings. ACP expands these aliases lexically.
- Pictures and clips in the conversation folders of `~/.codex/generated_images`
  and `~/.codex/visualizations`.

Relative locators such as `../var/wrkq-artifacts/T-16401/sections.png` and
`../var/state/<slug>/…` name the shared folders under `~/praesidium`. Other
relative paths resolve against the canonical wrkq checkout under `~/praesidium`
for the exact project in the verified HRC session scope. ACP ignores the
runtime working directory. A missing project or eligible checkout gives
`denied`. A relative link to a file present only in a worktree gives `missing`,
as does an absolute link to a removed file.
Outside `~/praesidium` the Darwin reader rejects symlinks in all components,
multiple hard links, hidden and sensitive names, and nonportable path
components. Special files are always rejected. Files under `~/praesidium` are
not checked for secrets.

PNG, JPEG, GIF and WebP have a 10 MiB and 40 megapixel limit. UTF-8 Markdown,
JSON, source and plain text have a 1 MiB limit. ACP serves logs, CSV, TSV,
JSONL, `.out` and files named exactly `justfile`, `Makefile` or `Dockerfile`
as `text/plain`. Other types are unsupported.

ACP serves `.mp4` as `video/mp4` and `.mov` as `video/quicktime` up to 64 MiB
when the file starts with an ISO `ftyp` box. Timeline metadata reads that
signature and looks for the first sized track header in at most 32 top-level
boxes and the first 256 KiB of `moov`. A ready entry without `width` and
`height` is one where that search found nothing. The GET returns the
whole file and has no Range support. Clients download the clip before playing.

ACP serves UTF-8 `.html` and `.htm` as `text/html` up to 10 MiB, rejecting
NULs. Timeline `bytes` and status describe the source alone. Only a file GET
embeds static local `<img src>` images as data URLs. The page can name images
that the message never linked. Absolute paths, local `file:///` URLs and paths
relative to the page directory must pass the same linked-image checks above.
Parent components (`..`) are resolved before those checks.

ACP tries up to 128 local references in document order, including failed
opens. It budgets 25 MiB for image reads, including invalid images and short
reads, and separately limits the response to 25 MiB after base64 encoding.
Skipped attributes stay unchanged. ACP fetches no network resources and
leaves scripts, stylesheets and other content intact.

### Thread note images

Use the same create `requestId` to stage each image and submit the thread.
Each upload takes raw PNG or JPEG bytes, the matching `Content-Type`, and a
stable per-image `Idempotency-Key`. The upload response returns `uploadId`,
`contentType`, `sizeBytes` and `expiresAt`. Uploads are limited to 10 MiB
each and staging expires after seven days.

Add up to four staging IDs as the ordered `imageUploadIds` array on
`POST /v1/mobile/c2/threads`. Use the same body for retries. ACP fits all
images before creating a workstream, then verifies the owner attachments
before publishing the thread and starting its seat. Mobile thread detail
includes optional `thread.noteAttachments` entries with `kind`, `id`,
`contentType`, `sizeBytes`, `width`, `height` and a fetchable `url`.
The viewer can use its existing thought-image reader and 512 KiB limit.
Remote clients need a paired, unscoped bearer to stage, create with images,
and fetch note images.

### Active session execution

The session index and timeline snapshot expose optional `session.execution`
for rows backed by an HRC runtime that publishes its launch selection. In the
index the field is on each item in `sessions`. It contains `harness`, `model`,
`reasoningEffort` (string or null) and `effortApplies` (boolean or null).
`effortApplies: false` marks a selection without an effort setting. Null
applicability means unknown. Applicable effort can also be unknown. The
gateway omits `execution` when the owner supplies no selection, including on
older runtimes and thin federation reads without a runtime record.
`context.model` continues to report the context reading's model.

To change a session's execution selection after operator confirmation, send
`{mode: "change_execution", requestId, model, reasoningEffort, fences: {expectedGeneration}}`
to the v2 restart route. The path identifies the selected predecessor. An
optional `fences.expectedHostSessionId` must match it. Send the full selected
model and effort even when only one changes. Effort is `low`, `medium`,
`high`, `xhigh`, or null for a selection without an effort setting.
`GET /v1/mobile/health` advertises `capabilities.sessionRestartProvision`
when the gateway supports this action and HRC is healthy.

The request rotates the conversation using HRC's cold restart. Within the
owner's replay window, the same predecessor and key replay the original
result, a changed request under that key returns a conflict, and a new
request against a stale predecessor is refused. Reconcile with
`{mode: "change_execution", requestId, reconcile: true}` on the same path.
A restarted receipt identifies the committed successor. Confirm the change
against that successor's effective `execution`, including
`effortApplies: false` for a selection without effort.

### Reaped-session revival

The eligibility read returns `state`, `canContinue`, `canRecap` and, when
available, the owner's `currentSession` and `reason`. Both actions can be
offered only for `state: "reaped"`. A stale selection can carry the current
identity. The read has no startup effects.

Submit `{requestId, mode, fences: {expectedGeneration}}` with `mode` set to
`continue` or `recap`. If `fences.expectedHostSessionId` is supplied, it must
match the host in the URL. HRC owns eligibility, the durable key and the
successor binding. Continue uses the native continuation. The seat-restart
module supplies the prompt for Recap from the selected predecessor's transcript.

| Status | Meaning |
|---|---|
| `200 started` | `session` is the attempt's exact current interactive successor and includes its `runtimeId`. An optional `firstTurn` reports confirmed recap delivery separately from startup. |
| `202 unknown` | The attempt is pending or unconfirmed. Read its status with the original host, generation and key. |
| `503 start_retry` | `session` identifies the staged successor. An explicit retry submits the same original POST with `retryStart: true`. |
| `409 refused` | The fence, request key or successor conflicts with owner state. Use `currentSession` when the owner supplies it. |
| `404 refused` with `code: "request_not_found"` | The owner has no receipt for the queried `requestId`. The response omits `mode`. The client can offer an explicit resend of the original POST. |

Status reads never start or resend an attempt. Known receipts carry their
original `requestId` and `mode`.

### Resuming an earlier session

Where revival continues a seat's latest ended session, this stops the live session and
continues an earlier one. It works for a seat on any machine. HRC decides and acts;
ACP passes its facts and its receipt on.

`GET /v1/mobile/session-generations` has these fields when HRC answers for them within
2 seconds. Without them the list is complete otherwise.

| Field | Meaning |
|---|---|
| `resume` on a row | `{available: true, context?}` or `{available: false, reason}`. `context` is how full the conversation was: `usedTokens`, `windowTokens?`, `model?`, `observedAt`. |
| `continues` on a row | `{hostSessionId, generation}` of the session whose conversation this one was started with. |
| `empty: true` on a row | The session ended without ever taking a turn. |
| `current` on the answer | The seat's newest session. `working` is there only while something runs. |

Submit `{requestId, sessionRef, generation, replaces?}`. The path and `generation` name
the session to resume. `replaces` is `{hostSessionId, generation}` of the live session,
which is stopped even while it works. Leave it out when nothing runs; if something
does by then, the request is refused and nothing stops.

| Status | Meaning |
|---|---|
| `200 started` | `session` is the new session. Its generation is higher than every earlier one, not a particular number. `resumed` and `stopped` name the other two. |
| `202 unknown` | Not settled. It is the normal first answer when the start takes longer than 5 seconds: HRC carries on, so read the GET about once a second. It can last: with `code: "stop_unconfirmed"` HRC can't yet prove that the live session ended. |
| `503 start_failed` | The session in `stopped` has ended and the earlier one didn't start. Trying again, or resuming the stopped session, is a new request with a new id and no `replaces`. |
| `409 refused` | `stale_context` (the seat changed; see `currentSession`), `continued_later` or `idempotency_key_conflict`. Nothing was touched, as for every `refused`. |
| `503 refused` | `seat_home_unreachable`, or `resume_unavailable` when this machine's kernel doesn't serve the operation. |
| `400`, `403`, `422 refused` | The request is wrong, not allowed, or the session can't be resumed. |
| `404 refused`, on the GET only | `request_not_found`: HRC never recorded this request. |

**After `unknown`, a timeout or a lost connection, only read with the GET.** Repeat the same
POST, with the same id, only when the GET answers `request_not_found`. A blind repeat can
be refused as unreachable although the first one already stopped the session. ACP itself
never sends a request twice.

Only a full key or loopback gets `resume`, `current` and the two action routes, and
`capabilities.sessionResume` in `GET /v1/mobile/health`. App keys get `continues` and `empty`.

### Reading an answer aloud

The kernel's `read-aloud` module writes and keeps the summary. ACP finds the answer and the
chat before it in its timeline cache, so it also works for a session HRC has pruned and for a
machine that is off.

POST `{sessionRef, generation, hrcSeq}` for a tap, then GET about once a second. `hrcSeq` is the
number in the answer's `hrc-<number>` frame id. Both answer 200 with a `state`:

| State | Meaning |
|---|---|
| `writing` | Being written. It ends within 20 seconds. |
| `ready` | Finished; `text` is plain and ready for a voice. |
| `failed` | Not written, with `code` and `message`. Another POST may try again. `unavailable` means that the kernel or the module didn't answer. |
| `refused` | Trying again won't help. ACP answers `answer_not_found` and `not_an_answer`; the other codes are the module's. |
| `none` | From GET only: nothing was asked for, or it has expired. |

The context ACP sends is at most 12 rows and 12,000 characters: what was sent to the agent,
and its finished answers. Notes between tool calls are left out.

`capabilities.readAloud` in `GET /v1/mobile/health` is true when the module is installed,
running or not. Only a full key or loopback gets the routes and the flag.

### C2 threads

List returns `{ok:true, threads}`, oldest first with a numeric ID tiebreak.
Use `id` as the row key. `title` may change after creation. Rows include
`projectId`, `createdAt`, `updatedAt`, `completedAt`, `lastActivityAt`,
`state`, `closed`, `seatKind`, `canOpen` and `seats`. Closed rows stay in
the list for 24 hours and have a null `state`. `lastActivityAt` includes
seat activity and thread updates. The detail route returns `{ok:true, thread}`
with the same fields plus `note`, `outcome` and `coveredTasks`
(`id`, `title`, `state`). The list excludes acceptance fixtures by default.
Use `?fixtures=include` to see them.

For open mobile threads, `Waiting on you` means an available open question
or an unsent ready-to-complete ask, even when the seat has stopped. The
workspace seat then says `waiting` and both status views say `needs_you`.
A partial read can establish an open question.
The kernel's `c2` module (`c2.threadStatus`) decides an open thread's status,
seat and readiness; ACP only words the answer. While the module doesn't
answer, the list and the thread still open: a list row has a null `state` and
`summaryAvailability: "unavailable"`, and the workspace has no `status`. A
thread with a seat of its own can still be opened from there, and its
workspace seat then says `unavailable`. ACP never repeats an older answer.
A completed thread's status comes from its linked tasks alone: a task that is
still open is `waiting`, with a null `seatStatus` even while a seat works on it.
Turn-end classifier attention alone leaves the seat status unchanged.
A live harness prompt without a question says `Session needs input`
(workspace seat `needs_input`).

On the active mobile list (`?v=2`), open rows include `summaryAvailability` and can include a `summary`
with `statusKind` (`needs_you`, `working`, `waiting`, or `quiet`),
`openTaskCount`, `workingTaskCount`, and up to three `tasks`.
Each task has `taskId`, `title`, `state`, and a `seatStatus` of `busy`,
`idle`, `inactive`, or null. Busy tasks sort first, followed by idle
tasks. Both counts cover all open linked tasks. Availability is `complete`
when task, seat, and question coverage is known. `partial` retains the
summary with confirmed task counts and seat status while question coverage
is incomplete. `unavailable` omits the summary when the tasks or seats can't
be confirmed.

Use `GET /v1/mobile/c2/threads/:id?v=2` for owner-backed workspace detail.
Each `status.rows[]` and `/done` item carries the task's project slug in
`project`, or null if unresolved.

`GET /v1/mobile/c2/threads/:id/tasks/:tid` returns `{ok:true, task}` for a
covered task. Other task IDs return 404 with `reason: "task_not_found"`.
The task includes full description, specification and outcome, principal
references, claim scope and dates. `comments.total` counts all visible
comments and `comments.items` holds the newest 20, newest first.
`seats` includes task scope, work, claim and dispatch matches, ordered by
live runtime then recent activity. A null runtime status means no known live
runtime. A null seats list means the seat read failed.

`results` holds every result recorded for the task in this thread, newest
first, whether or not the task is finished. Each has `id`, `task`, `title`,
`delivered`, `reportedBy`, `reportedAt`, `addedBy`, `addedAt`, `limitation`
(or null), `verification` (`status`, `text`) and `sources` (`kind`, `ref`,
`label`), as in the workspace's `outputs`. The list is empty when nothing was
recorded. The paged workspace leaves out a finished task's results, so read
them here. A result whose task isn't linked to the thread is in the
workspace's group with a null `task`, and keeps its own task ID in `task`.
`/sources` and the artifact route open anything the thread or its tasks own,
and anything that one of the thread's results cites.

An open workstream with a live Vesta main seat tracking it can include
`observedSeat` on the list row and at the top level of v2 detail when there
is no working seat or standing bookmark. The list displays
`Vesta tracking · <status>` in `state`. The observation contains
`scopeRef`, `laneRef`, display `state`, and an optional `session` with
`scopeRef`, `laneRef`, `sessionRef`, `nodeId`, `hostSessionId`, numeric
`generation`, and `runtimeId`. The observation is display data. Existing
seat fields still govern Open and Ready.

The v2 workspace includes a top-level `timeline` in chronological order.
Each row has `kind`, `id`, and `at` (UTC). Ties sort by row ID.
Linked actions appear once in their thought's `children` array, in the
same order and with their original timestamps. The older workspace fields
remain available.

| Kind | ID | Additional fields |
| --- | --- | --- |
| `thought` | Comment ID | `body`, `author`, `refs`, `etag`, `editedAt` (once changed), `children` (empty when childless) |
| `note` | Comment ID | `body`, `author`, `refs` for a non-Lance thread comment |
| `task_filed` | `task_filed:<task-id>` | `task` with `id`, `title`, `project` (owner slug or null), `state` |
| `task_done` | `task_done:<task-id>` | Same `task` and nullable `evidence` with `title` and `build` |

Task rows use the owner's creation and completion times. Completion evidence
uses the latest reported output for the task. Its `build` is the build label
or the output's `delivered` label. `truncated.timeline` indicates that the
250-comment or 50-covered-task read window omitted older comments or further
covered tasks.

The workstream stores its read model inputs in the `acp thread` extensions
`progress` (summary and history), `evidence` (outputs and pins), and
`actions` (optional links). The working seat can record which covered tasks
and system notes a thought produced:

```json
{"v":1,"links":[{"thought":"C-12345","tasks":["T-12345"],"notes":["C-12346"]}]}
```

Read the current extension and merge your changes before writing it with
its etag. Use `--if-match 0` when the record is absent.

```sh
prae ext get W-12345 acp thread actions --json
prae ext put W-12345 acp thread actions --if-match "$actions_etag" --body @actions.json
```

Explicit links take precedence. A thought with an explicit row, even with
empty arrays, uses only its recorded links. If an action has multiple
explicit parents, the first valid entry wins. Otherwise a note naming
one visible thought may attach to it, along with covered tasks it names
that were created at or after that thought. If notes suggest different
thoughts for the same task, the task stays at top level.

Upload a raw PNG or JPEG with the matching `Content-Type` and a stable
`Idempotency-Key` of 1–128 characters. The staging response includes
`uploadId`, `contentType`, `sizeBytes`, and `expiresAt`. Images may be up to
10 MiB at upload and must be submitted on the same thread before the staging
receipt expires. A thought accepts up to four distinct `imageUploadIds` in
display order alongside `requestId` and `body`. Send an empty `body` for an
image-only thought. Retry with the same request ID, text, and ordered upload
IDs after an uncertain outcome.

The thought response and workspace include image refs with `kind: "image"`,
`id`, `contentType`, `sizeBytes`, `width`, `height`, and a relative `url`.
Follow the returned URL to read the stored bytes. ACP may resize or re-encode
an image to fit the 512 KiB wrkq attachment limit. Image uploads and reads
require an unscoped paired-device bearer from remote peers.

### Edit a thought

`PATCH /v1/mobile/c2/threads/:id/thoughts/:commentId` takes
`{requestId, expectEtag, body, imageUploadIds?}`. `expectEtag` is the thought's
`etag` from the timeline, the detail or an earlier response. `body` replaces
the whole text, so send the old text followed by the new to add to a thought.
`imageUploadIds` are staged like a new thought's images and join the ones
already there, four in all. Existing images stay. `body` may be empty when the
thought has an image.

Success returns `{ok:true, comment, vestaWake}`, with the comment's new `etag`
and `editedAt`. The thought keeps its ID, its `at` time, its place in the
timeline and its children. The edit changes the timeline revision, so an open
timeline cursor answers `409 cursor_changed`. When neither the text nor the
images would change, the route writes nothing and omits `vestaWake`.

ACP keeps the context line at the end of a feedback thought. Reads return it
as part of `body`: remove it before showing the text for editing, and send
only Lance's words.

| Status | `reason` | Meaning |
| --- | --- | --- |
| 409 | `thought_changed` | `expectEtag` is stale. `comment` is the thought as it is now. Save again with its `etag` and a new `requestId`. |
| 409 | `request_id_conflict` | This `requestId` already carried a different edit. |
| 409 | `thread_closed` | The thread is not open. |
| 403 | `not_your_thought` | Someone else wrote the comment. |
| 404 | `thought_not_found` | No such live comment on this thread. |
| 400 | `too_many_images` | More than four images with the existing ones. |
| 400 | `body_required` | `body` is missing, or is empty on a thought without images. |

Upload and image errors match a new thought's. After a `503`, repeat the same
request: it changes the thought once and wakes Vesta once. Her message starts
`[c2] Lance edited a thought on W-… (C-…):` with the new text, or
`[c2] Lance added to a thought on W-… (C-…):` with only the added part when the
old text is intact. It lists only the added image IDs. `thread.thought.edit`
logs the outcome and duration.

### App feedback

Use the canonical wrkq project slug in the path and a paired bearer. The scoped
Signal Dial bearer can use `signal-dial`; a full bearer can use any project with
a configured destination.
ACP reads the project's `acp app feedback-thread` extension on each operation.
The extension body is `{"v":1,"workstreamId":"W-..."}`. The destination must
be an open workstream. The target GET returns `{ok:true,threadId,title}`
without loading tasks or timeline. Hide feedback when the target read fails.

Stage each optional image on the project upload route using the thought image
protocol above. Submit `{requestId,body,imageUploadIds?,screen,appVersion,build}`
on the project thought route. The context fields are nonblank, single-line
strings up to 120 UTF-16 code units after trimming. ACP appends the app name,
screen, version and build on one line. An empty body requires at least one
staged image. The normal thought response includes a pending Vesta wake.

Missing or closed destinations return 404 with `reason:"no_open_feedback_thread"`.
An uncertain retry reuses the same request ID and inputs. Reusing a committed
request ID after the project has moved to another open workstream returns
409 with `reason:"request_id_conflict"`. Refresh the target and keep the draft.

### Workspace reads

It uses the same v2 document as loopback C2. The workspace and its activity,
source and covered-task artifact reads do not start a seat. Activity and
artifact listings page with `cursor` and return `nextCursor`. Detail v2 with
`history=paged` returns an exact Done count and the newest timeline page; read
further with `GET :id/done` and `GET :id/timeline`. A `409 cursor_changed` means
the thread changed: drop the loaded pages and read the detail again. Source reads
return up to 4 KiB of UTF-8. Text and image previews return typed bytes up to
64 KiB and 2 MiB respectively. Larger files return metadata with
`outcome:"too_large"`.

Add `state=completed` to the collection GET for completed history beyond the
default drawer window. History returns `{ok,threads,nextCursor}` in completion
order. Detail v2 shows `readyToComplete` when the bound seat has a matching
ready row. Activity retains each owner completion and its original outcome.

Workspace `thoughts` and `pins` writes use a request ID. Pins, edit
(`PATCH :id`), close (`POST :id/close`) and reopen (`POST :id/reopen`)
also require `expectEtag`. Reopen reports its seat result separately from
the committed open state.
Close accepts an optional `outcome` string. Omitted and whitespace-only
outcomes are recorded as empty. A committed close returns HTTP 200 and
`closed:true` and `cleanup: {status:"pending",ok:false,reason:"pending"}`.
Mobile thought saves and
W-thread closes return `vestaWake: {status:"pending",ok:false,reason:"pending"}`
with the committed result. The kernel's `threads` module wakes Vesta and retires
the seats after the answer; ACP only returns the fields.

The same module carries out create, open, close, reopen and edit. ACP sends it the
request ID and waits for the answer, up to 55 seconds on phone routes. `thread.request`
logs the operation, outcome and duration. A `503` with `unknown_outcome` means the
request may be done: send the identical request again. While the kernel is down the
reason is `thread_service_unavailable` (create, open) or `owner_unavailable` (the
workspace writes), and nothing was done. A used request ID with other values is a
409 `request_id_conflict`.
Closing an acceptance fixture wakes no Vesta seat and returns no `vestaWake`.
To test the wake itself on a fixture, close it with `wakeVesta: true`.
`thread.thought.save` logs the attachment preparation and write time,
the comment commit time, and the total save time, with the
write's replay key as `requestId`. To correlate an HTTP attempt, send
that same ID in the optional `X-Request-Id` header. It accepts 1–128
letters, digits, underscores or hyphens.

Ask Vesta was removed (T-18436). Phone builds that still have its screen get
constant answers: `GET :id/exchanges` returns an empty page, and
`POST :id/asks`, `:id/proposals/accept` and `:id/proposals/decline` return 422
`refused` with a reason, so the phone puts the text back in the box. Past asks
stay in the thread's activity.

Options accepts `?project=<projectId>` and returns `projects`, `agents` and
`defaultAgent` from the C2 composer catalog. Create takes
`{requestId, project, agent, title, note?}`. The mobile adapter stores the
explicit title and uses the nonblank note or the title as the first prompt.
Reuse the same request ID and body on retry. The shared service uses one
initial HRC invoke per thread and reconciles uncertain admissions from HRC.

A committed Create returns HTTP 200 with `created:true` and `threadId`.
Only `outcome:"created"` has `ok:true`. A `seat_record_refused` partial
can be repaired by retrying Create with its original key and body. For
`start_failed` or `unknown_outcome` with a `seatScopeRef`, use Open.
`work_refused` with `started:true` means the first prompt was admitted.

Open takes `{requestId}` and, on success, returns `session` with
`sessionRef`, `hostSessionId`, `generation`, `runtimeId`, `scopeRef`,
`laneRef` and `nodeId`. Navigate using that identity. A successful key
replays for two minutes while that exact runtime remains current.
`session_changed` requires a new Open action. A bookmark opens its current
running session. Legacy and seatless threads are read-only. Wire refusals use
400, missing thread 404, key conflicts 409, and unconfirmed outcomes 503.

Jobhunt routes use the **strict** mobile auth class: a loopback socket peer or a
valid paired bearer is required even when global enforcement is off. The
forwarder (`handlers/mobile-jobhunt.ts`) supplies `X-Principal: user:lance` and
copies no phone headers. `ACP_JOBHUNT_URL` defaults to
`http://127.0.0.1:18455`; a non-loopback host disables forwarding with 503
`gateway_jobhunt_unavailable` and a logged reason. Lead IDs match
`^[A-Za-z0-9_.:-]{1,128}$`; wording IDs and job IDs are hex UUIDs
(8-4-4-4-12, any version). Other IDs are 400 before any hop. POSTs accept only
JSON objects up to 64 KiB. Upstream bodies over 10 MiB are 502.
Queries, body bytes, upstream status and JSON response bytes pass through
unchanged, with `Cache-Control: no-store`. There is one attempt, no redirect
following, and a complete-response deadline of 10 s for GET, 30 s for POST.
Refused connections return 503 `gateway_jobhunt_unavailable` (POST:
`details.submitted: false`). Other transport failures return 504
`gateway_jobhunt_timeout` for GET or `gateway_jobhunt_uncertain` for POST
(`details.submitted: "unknown"`). Non-JSON upstream responses return 502
`gateway_jobhunt_bad_response` for GET or `gateway_jobhunt_uncertain` for POST
(with `details.submitted: "unknown"` and `details.status`). The one exception
is `GET /v1/mobile/jobhunt/resumes/:jobId/pdf`: a 200 `application/pdf` reply
passes through as bytes with its `Content-Type` and `X-Resume-Source`
(`working` or `version`). Its JSON errors, such as 409 `render_blocked` with
`details.blockers`, pass through like any other route. The phone must read
the lead again after an uncertain write. These errors use
`{error: {code, message, details}}`. Jobhunt owns lead semantics and fences.

To return a decided lead to the triage feed, POST to
`/v1/mobile/jobhunt/leads/:id/decision` with `{"decision":"untriaged","seen":"…"}`.
Use the `seen` value from the displayed lead. An applied reset returns HTTP 200
with `lead.decision: null`, `decision.applied: true`, and `tailoring: null`.
Jobhunt returns HTTP 409 `lead_changed` with the current `details.lead` for a
stale decision, or HTTP 409 `tailoring_running` with the message
“Tailoring is running for this lead; reset after it finishes” during an active
tailoring run. ACP forwards both refusals unchanged.

### Mobile session input

Submitting text or images to a local terminal session requests an HRC steer.
The input can join a running turn or start one on an idle seat. ACP checks
supplied generation and host-session fences before sending. An explicit
`enter: false` types without submitting. Codex Desktop uses its own input queue.

### Mobile session creation

`POST /v1/mobile/sessions` accepts `agentId`, `projectId`, `requestId`, and
optional `taskId`, `viewerWindow`, `harness`, `model`, `reasoningEffort`,
`force`, `scopeConfirmation`, `initialPrompt`, and `imageUploadIds`. The server derives an HRC idempotency
key from `requestId`, names the
`agent:<agentId>:project:<projectId>:task:<taskId>` scope, and returns the scope
HRC actually claimed. `taskId` is trimmed and defaults to `primary`; it is not
restricted to a server-side allowlist — well-known lanes (`primary`, `minisvc`)
and operator-typed task ids alike are accepted as long as
they satisfy the canonical agent-scope token grammar (`[A-Za-z0-9._-]{1,64}`).
Tokens outside that grammar are rejected as `malformed_request` before any HRC
call.

An ordinary start is one call to HRC, `POST /v1/seats/summon`. HRC places the
seat, resolves its launch, claims it, starts it on its home node and delivers
the first message. Every start sends `continuation: "fresh"`: a stopped seat gets a new
conversation, and its saved one isn't continued. The task token selects what HRC may claim:

| `taskId` | Summon | When the seat is taken |
|---|---|---|
| `primary`, `minisvc` with `scopeConfirmation.mode: "require"` | `confirm`, and `confirmed_task_id` once confirmed | Starts nothing. Refuses with `session_scope_confirmation_required` and a proposal at `detail.scopeConfirmation`. |
| `primary`, `minisvc` from an older build | `fresh` | Starts the first free seat of the roster (`primary` → `primary-nova` → ...). |
| Every other valid token | neither | Refuses with `session_scope_occupied`. |

The answer (`claimedScope`, `sessionRef`, `hostSessionId`, `runtimeId`, `status`,
`replayed`) is the seat HRC claimed, never the one ACP asked for. Repeating a
request with the same `requestId` returns the same seat with `replayed: true`
and never sends the message again.

`initialPrompt` is an optional string. ACP trims it and treats an empty value
as absent. A trimmed string over 16 KiB of UTF-8 returns HTTP 400
`malformed_request` with `details.field: "initialPrompt"`. HRC appends the
message to priming and delivers both in one first turn. Acting Force requests
that support an opening prompt pass it to HRC as `firstTurn` and report the
owner's delivery receipt.

When the request has text or photos, a successful answer includes
`initialPrompt: { delivered: true, runId, submissionId }` or
`initialPrompt: { delivered: false, reason }`. ACP passes HRC's reason on. On a
repeat, installed phones throw the typed text away for `runtime_reused` and
`runtime_not_fresh`, and keep it for any other reason. `runtime_reused` means
that the seat was already running. `delivery_not_confirmed` means that HRC
can't tell whether an earlier attempt delivered the message; ACP sends it as
`delivery not confirmed; check the session before resending`. When HRC answers
`initial_message_undelivered`, the seat did start, and ACP returns the session
with `delivered: false`. A request without text or photos omits the field.

`imageUploadIds` names up to four photos staged on
`POST /v1/mobile/c2/threads/create-image-uploads/:requestId` under the same
`requestId`. On an ordinary start ACP passes the local
paths of the photos to HRC, which sends the bytes along when the seat lives on
another node. `force` starts with photos keep ACP's preflight check and refuse a
seat on another node with HTTP 422 `remote_seat_images_unsupported`, because
they call the seat-restart module.

When the first message is delivered with photos, ACP records it as an accepted
input named `start:<requestId>`, so `GET /v1/mobile/sessions/:hostSessionId/inputs`
lists it like a sent message, and `.../uploads/:uploadId` serves ACP's own copy of
each photo for as long as the upload is kept. This covers `force` starts and seats
on other nodes. The input's `timelineIdentity.hrcSeq` is the number of the row that
the timeline shows the message at. For a Claude launch that is the startup row,
whose frame also lists a `turn.user_prompt` source event at its own number. If
recording fails, the start still succeeds and ACP logs
`mobile.session.start_photos_not_recorded`.

HRC's refusals `session_scope_occupied`, `session_scope_confirmation_required`,
`session_roster_exhausted`, `idempotency_key_conflict` and
`roster_claim_superseded` are HTTP 409 with a stable message. Any other refusal
is the nested error envelope with HRC's code, message and detail. Its status
matters: after a 4xx the phone takes it that nothing started, and its next press
is a new request. A refusal code that ACP doesn't know is therefore HTTP 502,
unless HRC itself answered 400.

`viewerWindow` has no ACP default: when the client omits it, HRC derives the
presentation from the scope shape; a supplied value is forwarded as
`viewer_window`. Explicit selection takes a `harness` of
`claude-hrcpty` or `codex-hrcpty` and a nonempty `model`. The optional
`reasoningEffort` accepts `low`, `medium`, `high`, or `xhigh`. The Fable picker
sends `medium`. Requests with only model or effort remain supported.
Ordinary creation forwards the supplied fields as `provision`. The response
includes the `summonDirectives` the launch was resolved with. ACP logs
`mobile.session.directives_not_preserved` when they differ from the request, and
refuses nothing, because the seat has started by then. If HRC refuses an incompatible live runtime, the route
returns HTTP 409 `successor_provision_conflict` with the owner’s detail,
including the committed identity.

`force` acts on the exact requested scope and never walks the suffix roster.
The route uses the same bearer tier as other non-exempt mobile routes.

| `force.mode` | Provision and request behavior |
|---|---|
| `new_context` | With no selection, ACP omits provision and HRC uses the current declaration defaults. An explicit pair uses the current declaration with the requested selection. |
| `launch_successor` | Requires `force.expectedHostSessionId` and `force.expectedGeneration`. With no selection, ACP omits provision and HRC reopens the saved successor intent. To repair the selection, send an explicit pair with a new `requestId` and omit `initialPrompt`. |
| `reconcile` | A read-only lookup by the original `requestId` and exact scope. ACP forwards only the scope, mode, and key. |

Acting Force responses retain the owner’s host, generation, and `launch`
receipt. A committed startup failure returns HTTP 200 with `launch.status:
"failed"` and any staged `summonDirectives` the owner reports. An owner refusal
of `stale_context` or `successor_provision_conflict` returns HTTP 409 with the
owner’s detail. An explicit reconcile with an unknown key and a current head
returns HTTP 502 `force_outcome_unknown` with the original `requestId` and
`detail.active` containing `sessionRef`, `hostSessionId`, and `generation`.
Only a promptless exact Launch with the same key and all three matching
identity fields is eligible for a user-initiated resend after that response.

### Bearer auth

ACP listens on loopback and the tailnet address. One function decides every
`/v*/mobile/*` request, HTTP and WebSocket alike: `authorizeMobileRequest` in
`packages/acp-server/src/mobile-auth/gate.ts`. Locality comes from the socket
peer, never from a forwarded header. A new mobile route or API version needs a
bearer unless the gate lists it as open.

| Class | Routes | Off loopback |
|---|---|---|
| `exempt` | `GET /v1/mobile/health`, `GET /v1/mobile/pairing` | Open. A device needs them before it is paired. |
| `pair` | `POST /v1/mobile/pair` | The pairing code is the credential. |
| `strict` | Jobhunt, the API relay, app feedback, app design, linked files, thread images, the C2 refresh trace and the Foundry routes | A paired bearer, even with enforcement off. |
| `bearer` | Everything else | A paired bearer while enforcement is on. |

A missing and an invalid bearer get the same `401 {"ok":false,"code":"unauthorized"}`.
Loopback callers need no bearer, except on the Foundry and app-design routes. Creating a thread
with `imageUploadIds` follows the strict rule too. `GET /v1/mobile/pairing` must
never return a pairing code: the route is open, and the iOS app would redeem it.

`acp mobile pairing-code` mints an eight-character code that works once within
five minutes and voids the previous one. Redeeming it returns the device token
once; ACP stores only its SHA-256. Tokens do not expire, so revoke a lost device.

```bash
acp mobile auth status
acp mobile pairing-code
acp mobile devices list
acp mobile devices revoke --device <deviceId>
acp mobile devices sessions --device <deviceId> --allow   # or --deny
acp mobile auth enable
acp mobile auth disable
```

The state is `~/praesidium/var/state/acp-server/mobile-auth.json`, or
`ACP_MOBILE_AUTH_PATH`. Only the server writes it, and changes apply without a
restart. Pair a device before enabling enforcement: with none paired, every remote
client is locked out, so the command refuses without `--force`. Test an enforcement
change over HTTP and WebSocket, on `/v1` and `/v2`, from the tailnet with and
without a token. Gateway-discord connects to the first `ACP_HOST` entry, so keep
that entry loopback.

`--scope` limits a device to registered routes. `api:signal-dial` reaches that relay
and its project's app feedback. `api:foundry-ui` reaches Foundry and its own
feedback. A full bearer cannot use Foundry or app design. Foundry and Vox
credentials are checked on loopback too. A route outside the device's scope
returns `403 {"ok":false,"code":"scope_denied"}`. When the app sends
`expectedScope` with its code, a mismatch returns 401 and leaves the code usable.

`devices sessions` lets one `api:foundry-ui` or `api:signal-dial` device use the
[agent-session routes](#agent-session-access-for-app-keys). Every device starts without
it, and a pairing can't ask for it. It takes effect on the next request and survives a
restart. Another scope gets `409 sessions_not_grantable`: a full bearer and a Vox key
already have those routes. A live view that is open when access is denied stays open
until it reconnects. Each change is logged as `mobile.device.sessions`.

`signal-dial` is the only registered relay. Its origin defaults to
`http://127.0.0.1:18551`, and ACP forwards underneath `/api/dial/`.
`--tag <string>` binds an opaque string of up to 128 characters to the device that
redeems the code, and the device roster shows it. The relay sends the device ID as
`X-Praesidium-Mobile-Device` and the tag as `X-Praesidium-Mobile-Device-Tag`, with
percent signs, whitespace and non-ASCII characters escaped for `decodeURIComponent`.
It discards either header when a client supplies it.

Refusals are logged as `mobile.unauthorized`, with the credential class `absent`,
`malformed` or `invalid`, or as `mobile.scope_denied`. Tokens are never logged.

There are no user accounts, per-route roles or token rotation, and Tailscale
provides the encryption.

`GET /v1/mobile/sessions/:hostSessionId/attach-info`
(`packages/acp-server/src/handlers/mobile-attach-info.ts`) requires a loopback
peer. It lets a local embedded-terminal client fast-attach to a session's durable
broker-tmux (it was built for HRCMac, which hrc-ios decommissioned on
2026-10-28), and it **proxies** hrc-server's attach descriptor
(`hrcClient.getAttachDescriptor`) — `argv` is hrc-server's verbatim, and
`socketPath`/`target` are read back out of that same argv rather than recomputed,
so exactly one place knows how to build an attach command.

Two fail-closed gates, both answered with `404 {"reason":"not_local"}`:

- the socket peer must be loopback — an *unobservable* peer is not loopback, so a
  listener that does not thread `server.requestIP()` through
  `createAcpServer().handler(request, { peer })` denies rather than assumes local
  (the peer is never read from `X-Forwarded-For`, which a remote caller controls);
- the session must live on the hrc node this gateway is co-resident with, which is
  exactly "the local hrc control socket knows this `hostSessionId`" — `listSessions`
  reads that node's own store and never federated projections.

A local session with nothing to attach to (no durable broker lease, dead runtime,
headless-without-tui) is `409 {"reason":"not_attachable"}`. Both codes are routing
signals, not errors: the app falls back to the frame timeline. Success is
`{ local: true, argv, socketPath, target, bindingFence }`, where `bindingFence`
carries `runtimeId` + `generation` so the client can refuse to attach across a
runtime rotation.

The probe cannot start anything, which is what makes it safe to call on every
window open. It asks hrc-server for a descriptor by **explicit `runtimeId`**, and
`GET /v1/attach` passes `strictRuntimeId: true` — so a session whose runtime is
not an attachable broker is refused (`runtime_unavailable` → 409 not_attachable)
rather than reprovisioned into one. A client that polls attach-info against a
headless session therefore never conjures a tmux lease as a side effect.

`handlers/mobile.ts` covers federation-node projection types
(`FederationNodeRuntimeProjection`, `FederationPeerHealthObservation`, ...)
imported from `hrc-core`, meaning this surface is federation-aware — it can
represent remote-node session/runtime projections (`remote_runtime_projection`
source kind), not just this node's local sessions. For a session on another
node, timeline and history reads work when the local HRC declares federated
session reads, text input works when the session row's
`capabilities.literalInput` is true, and interrupt when its
`capabilities.interrupt` is. Its timeline also sends `session_updated` when a
turn starts or ends, because the dashboard has no live state for it. Image
input and the diagnostics stream are local only. Refusals use the code `remote_control_unavailable`.

## Which one to use

- Building or debugging the real mobile app integration → `/v1/mobile/*` on
  `:18470` (surface 1).

## Agent-session access for app keys

An `api:vox` key has these routes by its scope. An `api:foundry-ui` or
`api:signal-dial` key has them only when the operator allowed that one device. They
read and control **any agent session**, so treat such a key as access to every agent
on the machine. Revoke it if lost.

| Method | Path |
| --- | --- |
| GET | `/v2/mobile/sessions`, `/v1/mobile/history`, `/v1/mobile/session-generations` |
| GET with WebSocket upgrade | `/v2/mobile/dashboard`, `/v1/mobile/sessions/:host/timeline` |
| POST | `/v1/mobile/seats/:seat/open` |
| POST | `/v1/mobile/sessions/:host/input`, `…/uploads`, `…/interrupt` |
| GET | `/v1/mobile/sessions/:host/inputs`, `…/inputs/:id`, `…/uploads/:id`, `…/images/:hrcSeq`, `…/files/:hrcSeq/:index` |
| POST | `/v2/mobile/sessions/:host/restart`, `…/revival` |
| GET | `/v2/mobile/sessions/:host/revival`, `…/revival/requests/:id` |

A plain dashboard GET returns 426. Session creation, attach info, diagnostics,
v1 restart, C2 threads and cards, direct messages, other apps and auth administration
remain closed to all three apps.

### Opening a seat

`POST /v1/mobile/seats/:seat/open` takes `{requestId}` and answers as the thread Open
route does: `{ok, outcome, reason?, seatScopeRef, session?}`. `:seat` is a handle such as
`mable%40foundry%3Aprimary`, always on lane main. It sends no message and never
creates a seat, so repeating a call is safe.

| The seat | Answer |
| --- | --- |
| Runs on this machine | 200 `already_running` |
| Is stopped, with a conversation to continue | 200 `resumed`, in a new session |
| Is stopped without one | 200 `started`, fresh on exactly that seat |
| Is a stopped thread seat (`W-…`) | 400 `thread_seat`. Open its thread. |
| Lives on another machine | 400 `seat_on_another_machine`. Look for it in the session list. |
| Is unknown to HRC | 404 `unknown_seat` |
| Has a malformed handle | 400 `invalid_seat` |
| Can't be confirmed as running | 503 `unknown_outcome`. Send the same call again. |

An archived session counts as stopped. HRC's ensure decides whether the conversation
goes on: a dropped or cleared one doesn't come back. This needs HRC 1dd8a7da or later.

## Vox design Open

The `api:vox` bearer reaches app feedback and app design for `runewright` only.

`POST /v1/mobile/app-design/runewright/open` takes `{requestId}`. It reads the
project registration and checks the open workstream and its runewright seat.
It uses the mobile thread Open handler to start, resume or return that seat,
including the same `session` object and errors. A retry can reuse its request ID
for two minutes. Use a fresh ID after `session_changed`. A closed comments task
does not block Open.

## Vox design comments

Only an `api:vox` bearer for `runewright` can use these routes, including on loopback.
Missing credentials return 401. Other scopes and full access return 403.
The project's `acp app design-thread` record holds `{v:1, workstreamId, commentsTask}`.
Every request checks the open thread, its own seat's project, and the linked comments task's project and state.
Absent registration or closed work returns 404 `no_open_design_thread`. Invalid bindings and owner failures return 503.

- GET with `?page=gear` returns `{ok,target,threadTitle,comments,openCounts}`. Counts cover all pages with comments. A comment has `id, etag, at, text, state, page, appVersion, build` and any supplied `pageTitle, section, heading, quote`.
- POST with `{requestId,target,text,page,appVersion,build}` and optional context returns `{ok,comment}`. Use the opaque target from GET. A different thread or comments task returns 409 `design_thread_changed` with `threadTitle`. Text accepts 16 KiB, quote accepts 2,000 characters, and other fields accept one line up to 120 characters. Repeat an identical request to recover a lost result or missing extension. Reusing the ID with changed content returns 409.
- PATCH with `{state,expectEtag}` returns `{ok,comment}`. State is `open` or `done`. Matching state succeeds without writing. A stale fence otherwise returns 409 with the current comment.

Each comment is a named subtask derived from the request ID. Its description carries the words and one context line. The `acp app design-comment` extension preserves the full quote and page context. Completed and cancelled comments read as done. Comments never wake the seat.
