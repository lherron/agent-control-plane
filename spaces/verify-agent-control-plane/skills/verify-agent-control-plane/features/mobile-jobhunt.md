# Mobile Jobhunt forwarding

## Sub-features

ACP forwards eleven fixed phone routes to Jobhunt's HTTP service on the same host and returns Jobhunt's status and JSON body unchanged. ACP owns admission, the route allowlist, the caller header and the answer when the hop itself fails. Jobhunt owns every lead, wording and resume schema, fence, decision and tailoring outcome; ACP reads none of them, except the photo fields of an ask.

- Admission is the mobile gate's `strict` class: a loopback peer or a valid paired-device bearer token, whether or not mobile auth enforcement is on.
- ACP sends `X-Principal: user:lance` itself and copies no header from the phone.
- A decision of `untriaged` with the displayed lead's `seen` returns a decided lead to triage. Jobhunt may refuse it with 409 `lead_changed` or `tailoring_running`, and ACP passes both through.
- Wording and job ids must be hex UUIDs; lead ids keep their own pattern. A bad id is 400 before any hop.
- The resume PDF route alone passes a 200 `application/pdf` body as bytes, copying `Content-Type` and `X-Resume-Source`. Its JSON errors (409 `render_blocked`) pass through. Any upstream body over 10 MiB is 502.
- An ask may carry `imageUploadIds` and the `requestId` its photos were staged under (T-17773). ACP replaces the body with `{question}`, the question followed by one local path per photo. It refuses before the hop, with `submitted: false`, when the question is blank (400), an id is malformed or repeated (400 `invalid_image_upload_ids`), there is no image store (422 `images_unavailable`), a photo is not staged under that request (404 `image_not_found`) or the Jobhunt seat is on another node or cannot be located (422).
- One attempt per request: no retry, no redirect following, no caching.
- Hop failures use Jobhunt's `{error: {code, message, details}}` envelope with `gateway_` codes: `gateway_jobhunt_unavailable` (connection refused; a POST adds `submitted: false`), `gateway_jobhunt_timeout` and `gateway_jobhunt_bad_response` (GET), `gateway_jobhunt_uncertain` (POST, `submitted: "unknown"`).

Source anchors (repo-relative): packages/acp-server/src/handlers/mobile-jobhunt.ts; packages/acp-server/src/mobile-auth/gate.ts; packages/acp-server/test/jobhunt. Exact tracked surface inventory follows; a mapping is not a behavioral assertion.

- Surface: `route:GET /v1/mobile/jobhunt/leads/:id @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/jobhunt/triage @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:POST /v1/mobile/jobhunt/leads/:id/ask @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/jobhunt/leads/:id/decision @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/jobhunt/summary @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/jobhunt/wordings @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/jobhunt/wordings/:id @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:POST /v1/mobile/jobhunt/wordings/:id/decision @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/jobhunt/resumes @ packages/acp-server/src/routing/exact-routes.ts`
- Surface: `route:GET /v1/mobile/jobhunt/resumes/:jobId @ packages/acp-server/src/routing/param-routes.ts`
- Surface: `route:GET /v1/mobile/jobhunt/resumes/:jobId/pdf @ packages/acp-server/src/routing/param-routes.ts`

## How to get to it

Call the routes on ACP's listener. The upstream base is `ACP_JOBHUNT_URL` (default `http://127.0.0.1:18455`); a base that is not a loopback HTTP host disables forwarding and every route answers `gateway_jobhunt_unavailable`. Jobhunt's tracker binds `127.0.0.1` only, IPv4, so the base must say `127.0.0.1` and not `localhost`. The upstream paths are constants: `/api/hunt/leads/:id/ask` and the `/api/hunt/mobile/` path matching each phone route after `/v1/mobile/jobhunt/`.

## Driving it

Source behaviour: `bun test packages/acp-server/test/jobhunt` runs the real ACP router against a fake Jobhunt over HTTP, in both enforcement states.

Installed, the seven wording and resume routes (T-16588): `~/praesidium/var/wrkq-artifacts/T-16588/run-live.sh` writes nothing. Its decision carries a stale `seen` and must come back 409 `wording_changed` twice with the card unchanged. Never send a real approve or reject on a live card; those lines are Lance's resume. The applied and already shapes, and byte-exact PDF bytes, are proven by `run-stub.sh` against a stub. Live PDFs are rendered fresh per call, so their raw bytes differ between fetches; compare page count and `pdftotext` instead.

Installed, read-only: `~/praesidium/var/wrkq-artifacts/T-13506/live-acceptance.sh [lead-id]`. It checks 401 for a tokenless request on ACP's tailnet address, 404 outside the four paths, and that triage and one lead come back byte-identical to Jobhunt's direct answer. It makes no decision and sends no ask. A decision or an ask is a real write as Lance: drive those only on a disposable lead, with Jobhunt's owner. `~/praesidium/var/wrkq-artifacts/T-13506/live-write-acceptance.py <pass-lead> <maybe-lead>` does that for a stale refusal, a Pass, its identical repeat and a spoofed caller header; it needs two undecided disposable leads and never sends pursue or ask.

Scratch, fail-closed only (T-13648): dev-env passes `ACP_JOBHUNT_URL` through, and live Jobhunt listens on 127.0.0.1:18455, so a dev-env server without the override forwards loopback calls to live Jobhunt as `user:lance`. Set `ACP_JOBHUNT_URL=http://127.0.0.1:9` (no listener) and confirm it in the acp exec-time environment before any call. Then triage, lead, decision and ask answer 503 `gateway_jobhunt_unavailable` (POSTs add `submitted: false`), a bad lead id and a non-object POST body answer 400 before any hop, an unknown path under the prefix is the router's 404, and each request logs one `jobhunt.forward` line. The summary, wording and resume routes answer the same 503 (the wording decision adds `submitted: false`), and a wording or resume id that is not a hex UUID is 400 before any hop (T-17093). An ask with photos gives the 400 and 422 `images_unavailable` refusals above. With `ACP_REAL_HRC_LAUNCHER=1` it also gives `image_not_found`, and a staged photo passes on to the refused hop (T-17862). That proves admission, validation and the refused-hop envelope only, not forwarding.

## Gotchas

A non-JSON upstream answer is a gateway error, not a pass-through. Jobhunt's 404 for a path it does not serve is plain text, so until Jobhunt deploys a route the GETs answer 502 `gateway_jobhunt_bad_response` and the decision POST answers 502 `gateway_jobhunt_uncertain`. After any `gateway_jobhunt_uncertain` the write may have been applied; read the lead again before another write. The other `/v1/mobile` routes keep the enforcement switch; only this prefix is strict. A lead id outside `^[A-Za-z0-9_.:-]{1,128}$` is 400 and a POST body must be a JSON object of at most 64 KiB. Each request logs one `jobhunt.forward` line with route, outcome and duration, never a body.

## Proven when

The jobhunt test file passes, and on the installed server the read-only acceptance script exits 0 against Jobhunt's deployed adapter. Before that deployment the script's admission and allowlist checks pass and its pass-through checks fail; that proves the gate, not the forwarding. Claim a working decision only from a run on a disposable lead.
