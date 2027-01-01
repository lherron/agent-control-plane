# Interfaces and gateways

## Sub-features

Discord ingress/replies/lifecycle cards, mobile auth/history/timeline, interface bindings/delivery attachments, conversation threads. Also the scoped mobile API relay (`/v1/mobile/apis/:apiId/*path`, T-14650), mobile session restart modes (T-14530), the paged mobile session index (`GET /v2/mobile/sessions`, T-14817) and the single-delivery status read (`GET /v1/gateway/deliveries/:id`).

- **Mobile API relay.** The registry in `packages/acp-server/src/mobile-apis.ts` maps `signal-dial` to `http://127.0.0.1:18551` under `/api/dial/`. `ACP_SIGNAL_DIAL_URL` overrides the origin for a scratch acp-server; production leaves it unset, and a non-loopback value fails at load. ACP forwards content-type, accept, if-none-match, idempotency-key (plus range and if-range on reads) and adds the trusted `X-Praesidium-Mobile-Device` and optional `X-Praesidium-Mobile-Device-Tag` headers. It buffers at most 4 MiB (413 `body_too_large`), allows 30 s to the response head (504 `timeout`, with `outcome: unknown` on writes) and answers 503 `upstream_unavailable` when the hop fails. Each hop logs one `mobile.api.call` line. `acp mobile pairing-code --scope api:<apiId>` mints a code whose paired device carries that scope. Optional `--tag` binds a tag to the device on redemption. An API-scoped token used outside its API answers 403 `scope_denied` from a non-loopback peer. The Foundry routes below have no loopback exemption, so their denials can be driven on loopback.
- **Shared widgets.** `/v1/mobile/widgets*` stores the HTML widgets that Mac Loggia and HRC Mobile share, in the ACP state DB (`mobile_widgets*`; spec: `~/praesidium/loggia/docs/mobile-widgets-spec.md`, T-18233). State patches take an optional `expectedRevision` (409 on mismatch). A send steers the target seat once per `idempotencyKey`, and a repeat returns the stored outcome. Changes reach `widgets/events` (long poll), `widgets/stream` and the `/v2/mobile/dashboard` socket. The event sequence lives in memory and restarts at 0 with ACP. An ordinary bearer or loopback is enough.
- **Restart modes.** `POST /v1/mobile/sessions/:hostSessionId/restart` takes an optional `mode`; without one it keeps the legacy response. `POST /v2/…/restart` requires `fresh`, `handoff` or `recap`. fresh and recap are keyed by `requestId`, and `reconcile: true` is a read-only lookup. handoff is unkeyed and never resent. Every mode except a reconcile lookup sends the caller's host and generation fence, and each calls the seat-restart module on the real seat.
- **Delivery status.** `GET /v1/gateway/deliveries/:id` answers `queued`, `delivering`, `delivered` or `failed`, with `failure {code, message}` on a failure, and 404 `not_found` for an unknown id.
- **Mobile session input.** The session summary advertises `queueInput` for a registered local Codex Desktop binding. Desktop text and screenshots use the existing input and upload routes with both host and generation fences. A queued receipt confirms admission. The exact input outcome supplies the canonical user frame identity after execution starts. A lost reply reconciles using the original HRC key. A same-ID retry is allowed only after an exact empty owner read at the recovery boundary. Terminal sessions continue through literal input. An interrupt with `sourceKind: remote_runtime_projection` runs on the seat's home node and needs `sessionRef` and both fences; the row's `capabilities.interrupt` says whether that home supports it (T-17581).
- **Fitkit reads.** ACP serves the Taskboard-compatible Fitkit desktop reads on explicit loopback and tailnet listeners, with CORS for the configured Taskboard origins. The exact `api:foundry-ui` bearer reads the versioned snapshot grid. Foundry owns Fitkit facts and WRKQ owns standup phase.
- **Foundry scheduled jobs.** `GET /v1/mobile/foundry/jobs` reads the local kernel scheduler with the exact paired `api:foundry-ui` bearer. It returns safe display metadata and up to five recent runs per local schedule or event hook, including node-less refused and unclaimed entries. The read returns `503 schedule_status_unavailable` when the scheduler status is unavailable or malformed.
- **Foundry observations.** With an `api:foundry-ui` bearer, `GET /v1/mobile/foundry/observations` returns sorted resident snapshots. Check that `?project=<name>` selects one resident, an unknown project returns 404, and an unsupported snapshot yields unavailable coverage for that resident. A failed registry read returns 503.
- **Foundry Dispatch and Waive.** `POST /v2/mobile/fitkit/measurements/dispatch` and `/waive` write through `foundry direct` in each enrolled resident's root, as the paired device. They need the exact `api:foundry-ui` bearer.
- **App feedback.** `GET /v1/mobile/app-feedback/:project/target` and `POST …/image-uploads` and `…/thoughts` serve a project's open feedback thread. Their templates come from `app-feedback-paths.ts`, so the inventory does not list them. A saved thought wakes the thread's seat. The `api:vox` bearer reaches these routes for `voxelworld`.
- **Vox sessions and design Open.** POST `/v1/mobile/app-design/:project/open` with a requestId on a scratch voxelworld thread. Confirm a session for first start, replay, running and stopped seats, even with a closed comments task. The exact `api:vox` methods in `mobile-auth/scopes.ts` reach any session. Verify on loopback and tailnet with dashboard and timeline upgrades, history, input receipt, upload and linked file. Expect 403 for session creation, attach info, diagnostics, v1 restart, C2, other apps, DMs and auth admin. Use only the throwaway host returned by Open for writes.
- **Vox design comments.** Pair `api:vox` on scratch and GET `/v1/mobile/app-design/:project/comments?page=gear` for voxelworld. POST a comment twice with the same target and requestId, check one named subtask and the full quote, then PATCH `…/comments/:id` done and open. Check counts across pages and stale etag and target conflicts. Missing bearer gets 401 even locally. Full access, Foundry and another project get 403.
- **Subscription quota.** `GET /v1/mobile/quota` returns the local kernel's `quota.get` result with `no-store`. One optional `maxAge` accepts 10 to 3600 seconds, otherwise 400. `cached=1` passes `{cached: true}` instead, so the kernel answers only from readings it holds; any other value, a repeat, or `maxAge` alongside it is 400, and a kernel that refuses `cached` is 503 with no second call. A failed or malformed kernel answer is 503 `quota_unavailable`. The kernel owns the provider reads.
- **Machine load.** `GET /v1/mobile/load` returns `{averages, cores}` for the machine running ACP with `no-store`: three load averages that match `sysctl -n vm.loadavg` read at the same moment, and the core count. With `?machine=mini|alphawin` it returns `{machine, reachable, value?, cores?}` from HRC's `GET /v1/node/load` for `svc` or `alphawin`; any other name answers 400.
- **Linked files and tool images.** Assistant Markdown blocks carry `files`, and tool-result blocks can carry `image`. A Codex `image_view` result and the Neon `read_file`, Console `render_image` and `SendUserFile` calls carry `files` too, and `.mp4` and `.mov` are served whole. `GET /v1/mobile/sessions/:hostSessionId/files/:hrcSeq/:index` rereads the exact assistant event and serves the file it links, from the allowed roots only. It is in the strict mobile class: off loopback it needs an unscoped or `api:vox` paired bearer even with enforcement off. `GET …/images/:hrcSeq` serves the image of one exact tool result under the ordinary bearer class. Roots, limits and refusals are in [the gateway guide](../../../../../docs/mobile-gateway-surface.md#files-linked-in-assistant-messages).
- **Partial timelines.** When HRC reports partial input presentation, ACP serves its classic projection and adds `inputPresentationGap` to the snapshot and history.
- **New Session project picker.** `GET /v1/mobile/projects` returns `{projects: string[]}` from the paged wrkq project registry. It trims the slugs, drops blanks and returns them sorted and deduplicated. Projects are eligible without any recorded session. With the wrkq client disabled, the route returns 503 `wrkq_unavailable`.

Source anchors (repo-relative): packages/gateway-discord/src; packages/gateway-ios/src/routes.ts; packages/acp-server/src/routing. Exact tracked surface inventory follows; a mapping is not a behavioral assertion.

- Surface: `cli:acp admin interface []`
- Surface: `cli:acp admin interface binding []`
- Surface: `cli:acp admin interface binding disable [--actor --conversation-ref --gateway --json --server --thread-ref]`
- Surface: `cli:acp admin interface binding lint [--actor --all --gateway --json --project --server --show-ok]`
- Surface: `cli:acp admin interface binding list [--actor --conversation-ref --gateway --gateway-type --json --project --server --thread-ref]`
- Surface: `cli:acp admin interface binding set [--actor --conversation-ref --gateway --gateway-type --json --lane-ref --project --scope-ref --server --session --thread-ref]`
- Surface: `cli:acp delivery []`
- Surface: `cli:acp delivery list-failed [--actor --gateway --json --limit --project --server --since --table]`
- Surface: `cli:acp delivery retry [--actor --delivery --json --project --requeued-by --server --table]`
- Surface: `cli:acp mobile []`
- Surface: `cli:acp mobile auth []`
- Surface: `cli:acp mobile auth disable [--actor --json --server --table]`
- Surface: `cli:acp mobile auth enable [--actor --force --json --server --table]`
- Surface: `cli:acp mobile auth status [--actor --json --server --table]`
- Surface: `cli:acp mobile devices []`
- Surface: `cli:acp mobile devices list [--actor --json --server --table]`
- Surface: `cli:acp mobile devices revoke [--actor --device --json --server --table]`
- Surface: `cli:acp mobile pairing-code [--actor --json --scope --server --table --tag]`
- Surface: `package:acp-conversation`
- Surface: `package:acp-interface-store`
- Surface: `package:gateway-discord`
- Surface: `package:gateway-ios`
- Surface: `route:GET /v1/mobile/c2/threads @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/c2/threads/options @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/mobile/c2/threads @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/c2/threads/:id @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/c2/threads/:id/open @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/c2/threads/:id/vesta/open @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/interface/bindings @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/media/attachments/:spoolId/:filename @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:DELETE /v1/mobile/apis/:apiId/*path @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/apis/:apiId/*path @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:HEAD /v1/mobile/apis/:apiId/*path @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:PATCH /v1/mobile/apis/:apiId/*path @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/apis/:apiId/*path @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:PUT /v1/mobile/apis/:apiId/*path @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/auth/devices @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/dashboard @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/dm/targets @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/health @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/history @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/session-generations @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/messages/watch @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/pairing @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/fitkit/overview @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/fitkit/standups @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/fitkit/measurements @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/fitkit/definitions @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/fitkit/plays @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/fitkit/projects @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/fitkit/plays/:play/history @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/fitkit/standards/:scope/:slug/revisions @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/fitkit/projects/:name @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/fitkit/grid @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v2/mobile/fitkit/measurements @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v2/mobile/fitkit/measurements/activity @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v2/mobile/fitkit/measurements/checks/:check @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v2/mobile/fitkit/measurements/projects/:project @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v2/mobile/fitkit/measurements/dispatch @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v2/mobile/fitkit/measurements/waive @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/foundry/jobs @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/foundry/observations @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/projects @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/load @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/quota @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/sessions/:hostSessionId/attach-info @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/sessions/:hostSessionId/files/:hrcSeq/:index @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/sessions/:hostSessionId/images/:hrcSeq @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/sessions/:hostSessionId/uploads @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/sessions/:hostSessionId/uploads/:uploadId @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/sessions/:hostSessionId/inputs/:clientInputId @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/sessions/:hostSessionId/inputs @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/plugins/events @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/plugins/events/tail @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v2/mobile/dashboard @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v2/mobile/sessions @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v2/mobile/sessions/:hostSessionId/revival @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v2/mobile/sessions/:hostSessionId/revival/requests/:requestId @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/gateway/deliveries/:deliveryRequestId @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/gateway/deliveries/:deliveryRequestId/ack @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/gateway/deliveries/:deliveryRequestId/fail @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/gateway/deliveries/:deliveryRequestId/requeue @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/interface/bindings @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/interface/ledger-inputs/:envelopeId/cancel @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/interface/messages @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/mobile/auth/devices/revoke @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/mobile/auth/enforce @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/mobile/auth/pairing-code @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/mobile/messages/dm @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/mobile/messages/query @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/mobile/pair @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/mobile/sessions @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/mobile/sessions/:hostSessionId/input @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/sessions/:hostSessionId/interrupt @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/sessions/:hostSessionId/restart @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:DELETE /v1/mobile/widgets/:id @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/widgets @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/widgets/:id @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/widgets/events @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/widgets/stream @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:PATCH /v1/mobile/widgets/:id/state @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/widgets @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/mobile/widgets/:id/edit @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/widgets/:id/errors @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/widgets/:id/send @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:PUT /v1/mobile/widgets/:id/html @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:PUT /v1/mobile/widgets/:id/target @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v2/mobile/sessions/:hostSessionId/restart @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v2/mobile/sessions/:hostSessionId/revival @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/plugins/events/resolve-cursor @ packages/acp-server/src/routing/exact-routes.ts`

- Surface: `cli:acp run attachment []`
- Surface: `cli:acp run attachment add [--actor --alt --content-type --filename --json --project --run --server]`
- Surface: `cli:acp run attachment clear [--actor --json --project --run --server]`
- Surface: `cli:acp run attachment list [--actor --json --project --run --server]`
- Surface: `route:GET /v1/gateway/:gatewayId/deliveries/stream @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/gateway/deliveries @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/health @ packages/gateway-ios/src/routes.ts`
- Surface: `route:GET /v1/history @ packages/gateway-ios/src/routes.ts`
- Surface: `route:GET /v1/runs/:runId/outbound-attachments @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/sessions @ packages/gateway-ios/src/routes.ts`
- Surface: `route:POST /v1/input @ packages/gateway-ios/src/routes.ts`
- Surface: `route:POST /v1/interrupt @ packages/gateway-ios/src/routes.ts`
- Surface: `route:POST /v1/runs/:runId/outbound-attachments @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/runs/:runId/outbound-messages @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/sessions/refresh @ packages/gateway-ios/src/routes.ts`

## How to get to it

Use `bun scripts/discover-acp.ts routes mobile`, `acp admin interface binding --help`, and the owned server URL printed by dev-env.

## Driving it

For reaped-session revival, use a disposable local session archived with continuation keep. Record its host, generation and native context before reading eligibility. Use a separate fixture for each mode. Compare the POST and the read-only status receipt by the original request key, and verify the owner still names the same interactive successor after replay. The mobile gateway runbook describes the request and receipt shapes.

Scratch helper fetches mobile health and verifies an unknown HTTP route is rejected. For mobile timeline ordering, the opt-in `bun run test:acceptance` owns isolated real HRC/wrkq/ACP, writes var/e2e-reports/mobile-timeline-ordering.json, and needs non-loopback IPv4 plus wrkf/wrkqadm. Read its source before running.

For the project picker, create two project slugs in reverse order in the verified scratch wrkq DB and read `GET /v1/mobile/projects` on the owned ACP port. Check both slugs are present once and that the list is sorted. No sessions are needed for this drive.

Shared widgets on scratch: create one with `POST /v1/mobile/widgets`, patch its state twice with the same `expectedRevision` (200, then 409), read `widgets/events?since=0&waitMs=0`, and archive it with DELETE. Send with `dryRun: true` only. A real send steers the target seat.

The live signal-pipeline service listens on 127.0.0.1:18551, the default Signal Dial origin. A scratch acp-server must set `ACP_SIGNAL_DIAL_URL` to an owned fixture upstream before it relays anything; without the override, call only the refusals that return before the hop. With a fixture, a relayed GET and POST under `/v1/mobile/apis/signal-dial/` reach the fixture at `/api/dial/<rest>` with `X-Praesidium-Mobile-Device` and the allowed headers, and each logs one `mobile.api.call` line (T-14892, signal-dial-override). The pre-hop refusals: an unknown API is 404 `unknown_api`, and a path that leaves the prefix (`signal-dial/..%2F..%2Fadmin`) is 400 `invalid_path`. `mobile pairing-code --scope api:verify-none` is 400 and `--scope api:signal-dial` pairs a device whose scratch auth-file row carries `scope: api:signal-dial` (T-14892). Zero `mobile.api.call` lines in the scratch log show that no hop happened. A dev-env acp-server without `ACP_REAL_HRC_LAUNCHER=1` has no HRC client, so `POST /v2/mobile/sessions/:id/restart` and `GET /v2/mobile/sessions` answer 400 `hrcClient not configured` there, before the mode is parsed. A missing or bad mode is observable only with that flag. Never send a well-formed restart at a real host session from scratch: it restarts that seat. An unknown delivery id is 404 `not_found` on scratch.

Foundry routes on scratch (T-15954): first confirm `foundry resident list --state-root <root>/foundry` prints no residents. Start an owned kernel fixture and select it with `ACP_DEV_ENV_KERNEL_SOCKET` before launching dev-env. Pair one unscoped device, one `api:signal-dial` device and one `api:foundry-ui` device. On loopback, a Foundry route answers 401 without a bearer and 403 `scope_denied` to the first two. The `api:foundry-ui` token gets 403 `scope_denied` on other mobile routes and on the wrong method. With it, `foundry/jobs` projects the fixture's `schedule.status`, the grid and measurements reads answer 503 `fitkit_snapshot_unavailable`, and a Dispatch or Waive for an unenrolled project returns `failed` `fitkit_project_not_found`. Never send either write to a server that can see enrolled residents: it requests or waives real findings. The app-feedback target is 404 `no_open_feedback_thread`; send `thoughts` only an empty body (400).

Quota, linked files and tool images on scratch (T-16558): with the kernel fixture answering `quota.get`, the quota read passes the fixture's accounts and `maxAge` through, refuses an age of 9 or a repeated age with 400, and answers 503 `quota_unavailable` when the fixture refuses or returns a malformed result. `cached=1` reaches the fixture as `{cached: true}` and passes its answer through; `cached=true`, a repeated `cached` or `cached` with `maxAge` is 400 before any kernel call (T-17093). Without a fixture, the unbound default socket also gives 503. Never point this read at the live kernel from scratch: a low `maxAge` makes it read the real providers. The file and image routes answer 404 to a missing or invalid fence. A well-formed fence reaches the missing HRC client and answers 400 `hrcClient not configured`. A served file or image needs a recorded session event, so it is not observable on dev-env.

Machine load and Vox on scratch (T-17862): `GET /v1/mobile/load` matches `sysctl -n vm.loadavg` read beside it. With voxelworld, two workstreams and their comments tasks seeded in the scratch ledger, `var/wrkq-artifacts/T-17862/vox-comments.ts` drives the whole comments cycle: binding refusals, create, replay, repair of a missing extension, counts, done, reopen, stale etag and changed target. An `api:vox` device gets 403 `scope_denied` on the routes outside its list, on loopback too, and reaches the missing HRC client on `/v2/mobile/sessions`. Open without an HRC client answers 503 `open_outcome_unconfirmed`. Never call Open with a valid `requestId` when dev-env has an HRC client: it starts a real provider. Run the seeded drive after the C2 thread steps, because the mobile thread list answers 503 `thread_service_unavailable` once an open thread exists and there is no HRC client.

With `ACP_REAL_HRC_LAUNCHER=1` (T-17862, `drive-hrc.sh`), `GET /v2/mobile/sessions` answers 200 with no sessions, a missing or bad restart mode is 400, a well-formed file or image fence for an unknown session is 404, and a remote interrupt without its fences is 400. Still give that launch a fixture `ACP_C2_VESTA_SEAT`, because it hosts a C2 controller.

Image uploads on scratch: launch dev-env with `ACP_REAL_HRC_LAUNCHER=1`. Without it ACP has no HRC client and no image store, so an upload answers 503. The client reaches only the scratch HRC, and dev-env stores the attachments under `<root>/db/attachments`. For app feedback, first seed the scratch wrkq DB with the project, an open workstream and the project's `acp`/`app`/`feedback-thread` record. Then post the image to `image-uploads` and pass the returned `uploadId` in `thoughts` as `imageUploadIds`. Never start a turn on a fixture agent there: it would launch a real provider session.

Discord requires an approved real channel/credentials drive; this task does not send messages. Ledger-input cancel (the Discord ❌ on a ledger-routed placeholder, T-12177): on a scratch acp-server, `POST /v1/interface/ledger-inputs/EN-1/cancel` with `{"gatewayId":"x","roomUuid":"y"}` must answer 404 `ledger_route_not_found`, which proves only routing and the route-store lookup. A real cancel needs a recorded ledger route, a wrkq envelope and an HRC turn. Drive it with a virtu ❌ on an approved bound channel (skill `discord-virtu`).

## Gotchas

Health is not history/timeline or bearer-auth proof. Source fake-client tests are not Discord smoke. Never reuse live bindings, bot tokens, pairing state, delivery requests or production jobs. Since d29c2df, the dev-env scratch acp-server sets `ACP_MOBILE_AUTH_PATH=<root>/mobile-auth.json`. Confirm that in its exec-time environment before running `acp mobile auth|devices|pairing-code` or pair requests against it. Any other scratch acp-server without the override resolves the live `var/state/acp-server/mobile-auth.json`. Redact pairing codes and device tokens by value in retained evidence. dev-env binds loopback, which always passes the mobile gate, so bearer deny and `not_local` need the acceptance fixture's non-loopback bind. `binding disable` changes only `status`; a binding upsert that omits `gatewayType` or `status` keeps the stored value (T-11922). Ledger-input cancel acts as the route's `humanPrincipalRef`. It acks the envelope and then interrupts the HRC turn named on the envelope's receipt, at `{node, runtimeId, inputId}`. A real call therefore stops a live seat, including one on another node (`hrc-runtime.federated-input-interrupt`). Never point it at a live binding's envelope from a scratch server. Inbound Discord attachments spool to `var/state/acp-server/media/attachments/<discord-message-id>/` (override `ACP_MEDIA_STATE_DIR`), and `GET /v1/media/attachments/:spoolId/:filename` serves them so seats on other nodes can fetch them (T-12176). dev-env and the timeline acceptance stack set the override to their own root; any other scratch acp-server without it reads and writes the live spool. The acceptance gate was documented with an open campaign defect but exited 0 (13/13) on T-11918; report the actual exit.

## Proven when

Mobile New Session accepts a trimmed `initialPrompt` of up to 16 KiB on ordinary, confirmation and force-primary requests. On loopback, create a disposable tabularasa seat with a distinctive prompt and check `initialPrompt: { delivered: true, runId, submissionId }`. Check that the first HRC turn contains the prompt appended to priming and that ACP sent no steer. Repeat the same requestId while the runtime is live and check `replayed: true` with `initialPrompt: { delivered: false, reason: "runtime_reused" }` and no second turn. A create without a prompt omits the field. For photo first turns (`imageUploadIds` staged under the same `requestId`), ordinary starts pass `localOnly: true` to HRC `POST /v1/runtimes/start`: a fresh typed scope starts locally and the agent reads and describes the picture, while a scope homed on another node returns HTTP 422 `remote_seat_images_unsupported` (`attemptState: "not_claimed"`) with nothing claimed on either node; text-only starts omit `localOnly` and behave as before. Archive the disposable runtimes after capturing evidence.

Health response and route rejection recorded by scratch helper prove HTTP plumbing only. A dev-env drive of `acp mobile auth|devices|pairing-code` against the scratch auth file proves the following on loopback only (T-11920, T-12334):
- empty-roster enable refusal (exit 2);
- single-use pairing: a wrong code and a reused code both get 401;
- device list and revoke, with an unknown device refused;
- enforce on/off persisted to the scratch file.

Ledger-input cancel scratch proof is the 404 `ledger_route_not_found` only. Its live proof is owner-driven: a virtu ❌ stops a long svc turn and a long max3 turn (run `cancelled` in HRC on the owning node, placeholder `🛑 Cancelled`), recorded under var/wrkq-artifacts/T-12177/smoke. Scratch binding and identity CRUD is proven narrowly (set/list/lint/disable with gatewayType kept, identity register). For the T-14650/T-14530 routes, scratch proves only the pre-hop relay refusals, scoped pairing persistence, the delivery-status 404 and the no-HRC-client guard. Relayed Signal Dial calls need the fixture override above. The Foundry scope denials are proven on loopback (T-15954). `scope_denied` for an API-scoped token outside its API (it needs a non-loopback peer), restart outcomes and session paging with data stay undriven. So do Fitkit reads with data, accepted Dispatch or Waive writes, real provider quota, served linked files and tool images, and the file route's off-loopback bearer check. Mobile bearer/history/WS, Discord, live binding routing, inbound attachment fetch and outbound attachments remain manually undriven until their actual path and failure responses are captured.
