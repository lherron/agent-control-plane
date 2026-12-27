/**
 * `/v1/mobile/c2/v2/*` (card contract rev 4.1 §12 "Mobile wire"), behind the existing
 * mobile gate. No client `scope`, home URL or Vesta identity is accepted.
 */
import { isLoopbackPeer } from '../routing/peer.js'
import type { RequestLogFields, RouteHandler } from '../routing/route-context.js'
import { existingC2Service } from './cards.js'
import { messageWithImages } from './message-images.js'
import { isTraceUuid } from './refresh-trace.js'
import { LONG_POLL_MAX_MS } from './snapshot-cache.js'
import { ThreadRequestError } from './thread-records.js'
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
  const service = existingC2Service(deps)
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
      homeState: source.view.home.state,
      memberOwnersComplete: source.view.complete,
      ...snapshotFenceCounts(feed, source.body.entries),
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

function cardsAction(scoped: boolean): RouteHandler {
  return async ({ request, deps, params }) => {
    const threadId = scoped ? params['id'] : undefined
    if (scoped && (!threadId || !/^W-\d{5,}$/.test(threadId)))
      return badRequest('canonical thread id required')
    let raw: unknown
    try {
      raw = await request.json()
    } catch {
      return badRequest('body must be JSON')
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      return badRequest('request must be an object')
    const body = raw as Record<string, unknown>
    if (scoped) {
      if (body['kind'] !== 'answer' || body['actionId'] !== 'answers')
        return badRequest('thread actions require answers')
      if ('threadId' in body && body['threadId'] !== threadId)
        return badRequest('threadId must match the path')
    } else if ('threadId' in body) {
      return badRequest('threadId requires the scoped route')
    }
    const service = existingC2Service(deps)
    if (!service) return unavailable()
    if ('imageUploadIds' in body) {
      const { kind, key, text = '' } = body
      if (kind !== 'answer' && kind !== 'compose')
        return badRequest('photos require answer or compose')
      if (typeof text !== 'string' || (kind === 'answer' && !text.trim()))
        return badRequest('invalid_text')
      if (
        !key ||
        typeof key !== 'object' ||
        !('sessionRef' in key) ||
        typeof key.sessionRef !== 'string'
      )
        return badRequest('sessionRef required')
      try {
        body['text'] = await messageWithImages(deps, body, key.sessionRef, text)
        body['imageUploadIds'] = undefined
      } catch (error) {
        if (!(error instanceof ThreadRequestError)) throw error
        return Response.json(
          {
            ok: false,
            requestId: body['requestId'],
            outcome: 'not_submitted',
            replayed: false,
            reason: error.message,
            code: error.message,
          },
          { status: error.status }
        )
      }
    }
    const result = await service.act(scoped ? { ...body, threadId } : body)
    return Response.json(result.body, { status: result.status })
  }
}

export const handleC2Action = cardsAction(false)
export const handleScopedC2Action = cardsAction(true)

export const handleMemberCards: RouteHandler = async ({ deps, url, peer }) => {
  if (!isLoopbackPeer(peer))
    return Response.json({ ok: false, code: 'loopback_required' }, { status: 403 })
  if (url.searchParams.get('v') !== '2') return badRequest('v=2 required')
  const service = existingC2Service(deps)
  if (!service)
    return Response.json({
      wire: 2,
      status: 'unavailable',
      revision: 'unavailable',
      entries: [],
      feed: [],
      nextCursor: null,
    })
  const result = await service.memberCards(url.searchParams.get('cursor'))
  return Response.json(result.body, { status: result.status })
}

export const handleC2Reconcile: RouteHandler = async ({ url, params, deps }) => {
  const service = existingC2Service(deps)
  if (service === undefined) return unavailable()
  const requestId = params['requestId']
  const sessionRef = url.searchParams.get('sessionRef')
  if (requestId === undefined || requestId === '') return badRequest('requestId is required')
  if (sessionRef === null || sessionRef === '') return badRequest('sessionRef is required')
  const result = await service.reconcile(requestId, sessionRef)
  return Response.json(result.body, { status: result.status })
}

export const handleC2Artifact: RouteHandler = async ({ params, deps }) => {
  const service = existingC2Service(deps)
  if (service === undefined) return unavailable()
  return service.artifact(params['id'] ?? '')
}
