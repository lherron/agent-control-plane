/**
 * POST /v1/mobile/seats/:seat/open — open a seat HRC already knows, by its handle.
 *
 * It takes and answers what the thread Open route does, so the chat package can
 * use either. It sends no message and never creates a seat: an unknown one is 404.
 */
import { formatScopeRef, parseScopeHandle } from 'agent-scope'
import { HrcDomainError, HrcErrorCode } from 'hrc-core'

import { type ThreadContext, threadContext } from '../c2/thread-context.js'
import { startResumedThreadSeat } from '../c2/thread-hrc.js'
import type { ThreadSession } from '../c2/thread-projection.js'
import { reason } from '../c2/thread-records.js'
import { liveSession } from '../c2/thread-seat-start.js'
import { sequenceThread } from '../c2/thread-sequence.js'
import { logThreadRequestId, validThreadRequestId } from '../c2/thread-workspace-routes.js'
import { json } from '../http.js'
import { isRecord } from '../parsers/body.js'
import type { RouteHandler } from '../routing/route-context.js'
import { homeNodeId } from '../seat-home.js'
import { sessionRef } from './mobile-session-projection.js'

type Refused = {
  ok: false
  outcome: 'refused' | 'seat_refused' | 'start_failed' | 'unknown_outcome'
  reason: string
  seatScopeRef?: string
}
type Opened = {
  ok: true
  outcome: 'already_running' | 'resumed' | 'started'
  seatScopeRef: string
  session: ThreadSession
}

function parseSeat(raw: string): { scopeRef: string; taskId?: string | undefined } | undefined {
  try {
    const parsed = parseScopeHandle(decodeURIComponent(raw))
    return { scopeRef: formatScopeRef(parsed), taskId: parsed.taskId }
  } catch {
    return undefined
  }
}

/**
 * Start a stopped seat. HRC's ensure picks the session and decides whether its conversation goes
 * on; a dropped or cleared one doesn't. The caller has checked that HRC knows the seat, because
 * ensure would create an unknown one.
 */
async function startStopped(ctx: ThreadContext, scope: string) {
  const host = ctx.host()
  if (!host.ensureTarget) throw new Error('seat_start_unavailable')
  try {
    const { intent } = await host.resolveRuntimeIntent({
      scopeRef: scope,
      runMode: 'task',
      interactive: true,
      preferredMode: 'headless',
    })
    const target = await host.ensureTarget({
      sessionRef: sessionRef(scope, 'main'),
      runtimeIntent: intent,
    })
    if (!target.activeHostSessionId) throw new Error('seat_session_missing')
    await startResumedThreadSeat(host, scope, target.activeHostSessionId)
    return { ok: true, outcome: target.continuation?.key ? 'resumed' : 'started' } as const
  } catch (error) {
    // A code this build doesn't know may have started the seat.
    const nothingStarted =
      error instanceof HrcDomainError && (error.status !== undefined || error.httpStatus === 400)
    return {
      ok: false,
      outcome: nothingStarted ? 'start_failed' : 'unknown_outcome',
      reason: reason(error),
    } as const
  }
}

async function openSeat(
  ctx: ThreadContext,
  scope: string,
  taskId: string | undefined
): Promise<Opened | Refused> {
  const refuse = (why: string, outcome: Refused['outcome'] = 'seat_refused'): Refused => ({
    ok: false,
    outcome,
    reason: why,
    seatScopeRef: scope,
  })
  const host = ctx.host()
  if (!host.getSessionByContinuity) throw new Error('seat_lookup_unavailable')
  const [known, status] = await Promise.all([
    host.getSessionByContinuity({ scopeRef: scope, laneRef: 'main' }),
    host.getStatus({ includeSessions: false }),
  ])
  // A peer answers for its own seats with `home.state: local`, so only the node id tells.
  const home = homeNodeId(known)
  if (home !== undefined && home !== status.node.nodeId) return refuse('seat_on_another_machine')

  const running = await liveSession(ctx, scope)
  if (running)
    return { ok: true, outcome: 'already_running', seatScopeRef: scope, session: running }
  if (taskId !== undefined && /^W-\d+$/.test(taskId)) return refuse('thread_seat')

  const opened = await startStopped(ctx, scope)
  const session = await liveSession(ctx, scope)
  if (session)
    return {
      ok: true,
      // After a refusal, someone else started it meanwhile.
      outcome: opened.ok ? opened.outcome : 'already_running',
      seatScopeRef: scope,
      session,
    }
  return opened.ok
    ? refuse('session_not_ready', 'unknown_outcome')
    : refuse(opened.reason, opened.outcome)
}

function answer(result: Opened | Refused): Response {
  return json(result, result.ok ? 200 : result.outcome === 'unknown_outcome' ? 503 : 400)
}

export const handleMobileSeatOpen: RouteHandler = async (context) => {
  const { deps, params, request, mobileDeviceId, logFields } = context
  logThreadRequestId(context)
  if (mobileDeviceId) logFields?.({ mobileDeviceId })
  const refused = (why: string) => answer({ ok: false, outcome: 'refused', reason: why })

  const seat = parseSeat(params['seat'] ?? '')
  if (!seat) return refused('invalid_seat')
  const body: unknown = await request.json().catch(() => undefined)
  if (!isRecord(body)) return refused('body_must_be_object')
  const requestId = body['requestId']
  if (!validThreadRequestId(requestId)) return refused('requestId_required')

  const ctx = threadContext(deps)
  try {
    return answer(
      await sequenceThread(ctx.host(), seat.scopeRef, () =>
        openSeat(ctx, seat.scopeRef, seat.taskId)
      )
    )
  } catch (error) {
    if (error instanceof HrcDomainError && error.code === HrcErrorCode.UNKNOWN_HOST_SESSION)
      return json({ ok: false, outcome: 'refused', reason: 'unknown_seat' }, 404)
    return answer({
      ok: false,
      outcome: 'unknown_outcome',
      reason: error instanceof HrcDomainError ? error.code : 'seat_service_unavailable',
      seatScopeRef: seat.scopeRef,
    })
  }
}
