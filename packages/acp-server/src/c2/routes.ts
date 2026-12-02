/**
 * `/v1/mobile/c2/v2/*` (card contract rev 4.1 §12 "Mobile wire"), behind the existing
 * mobile gate. No client `scope`, home URL or Vesta identity is accepted.
 */
import type { RequestLogFields, RouteHandler } from '../routing/route-context.js'
import { LONG_POLL_MAX_MS, ensureC2Service } from './controller-host.js'
import { isTraceUuid } from './refresh-trace.js'
import { snapshotFenceCounts, waitingFeed } from './waiting-snapshot.js'

/** §12.1: every v1 card route answers 410 and executes nothing, so an old phone fails closed. */
export const handleC2V1Gone: RouteHandler = async () =>
  Response.json({ ok: false, code: 'wire_version_unsupported', wire: 2 }, { status: 410 })

function unavailable(): Response {
  return Response.json({ ok: false, code: 'home_unavailable' }, { status: 503 })
}

function badRequest(reason: string): Response {
  return Response.json({ ok: false, code: 'invalid_request', reason }, { status: 400 })
}

function parseInteger(raw: string | null): number | undefined {
  if (raw === null || !/^\d+$/.test(raw.trim())) return undefined
  return Number.parseInt(raw, 10)
}

export const handleC2Snapshot: RouteHandler = async ({ request, url, deps, logFields }) => {
  const service = ensureC2Service(deps)
  if (service === undefined) {
    logFields?.({ outcome: 'unavailable' })
    return unavailable()
  }
  const after = url.searchParams.get('after') ?? undefined
  const rawWait = url.searchParams.get('waitMs')
  let waitMs: number | undefined
  if (rawWait !== null) {
    waitMs = parseInteger(rawWait)
    if (waitMs === undefined || waitMs > LONG_POLL_MAX_MS) {
      return badRequest(`waitMs must be an integer 0..${LONG_POLL_MAX_MS}`)
    }
  }
  const result = await service.snapshot({ after, waitMs })
  const requestedView = url.searchParams.get('view') === 'waiting' ? 'waiting' : 'full'
  const retained = new Set(requestedView === 'waiting' ? url.searchParams.getAll('retain') : [])
  const overflow = retained.size > 32
  const effectiveView = overflow ? 'full' : requestedView
  let body = result.body
  let snapshotLog: RequestLogFields = {}
  if (result.status === 200) {
    const source = result.source
    const feed = effectiveView === 'waiting' ? waitingFeed(source.body, retained) : source.body.feed
    const unchanged = 'unchanged' in result.body
    if (!unchanged && effectiveView === 'waiting') body = { ...result.body, feed }
    snapshotLog = {
      revision: result.body.revision,
      homeReachable: result.reachable,
      itemCount: unchanged ? 0 : feed.length,
      entryCount: unchanged ? 0 : source.body.entries.length,
      ...snapshotFenceCounts(feed, source.body.entries, source.asksReadTimes, Date.now()),
    }
  }
  const text = JSON.stringify(body)
  const traceId = url.searchParams.get('traceId')
  const headerId = request.headers.get('X-Request-Id')
  const requestId = isTraceUuid(traceId) ? traceId : isTraceUuid(headerId) ? headerId : undefined
  // Timing fields for Foundry's request-timing check (R-00916), on the http.request line.
  logFields?.({
    ...result.timing,
    responseBytes: Buffer.byteLength(text),
    requestedView,
    effectiveView,
    selection: overflow ? 'overflow' : retained.size > 0 ? 'retained' : requestedView,
    ...(requestId === undefined ? {} : { requestId }),
    ...snapshotLog,
  })
  return new Response(text, {
    status: result.status,
    headers: { 'content-type': 'application/json;charset=utf-8' },
  })
}

export const handleC2Action: RouteHandler = async ({ request, deps }) => {
  const service = ensureC2Service(deps)
  if (service === undefined) return unavailable()
  let raw: unknown
  try {
    raw = await request.json()
  } catch {
    return badRequest('body must be JSON')
  }
  const result = await service.act(raw)
  return Response.json(result.body, { status: result.status })
}

export const handleC2Reconcile: RouteHandler = async ({ url, params, deps }) => {
  const service = ensureC2Service(deps)
  if (service === undefined) return unavailable()
  const requestId = params['requestId']
  const sessionRef = url.searchParams.get('sessionRef')
  if (requestId === undefined || requestId === '') return badRequest('requestId is required')
  if (sessionRef === null || sessionRef === '') return badRequest('sessionRef is required')
  const result = await service.reconcile(requestId, sessionRef)
  return Response.json(result.body, { status: result.status })
}

export const handleC2Artifact: RouteHandler = async ({ params, deps }) => {
  const service = ensureC2Service(deps)
  if (service === undefined) return unavailable()
  return service.artifact(params['id'] ?? '')
}
