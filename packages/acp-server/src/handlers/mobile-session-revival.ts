import { HrcDomainError } from 'hrc-core'
import { badRequest, json } from '../http.js'
import { isRecord, parseJsonBody, readNonBlankStringField, requireRecord } from '../parsers/body.js'
import type { RouteHandler } from '../routing/route-context.js'
import { SeatRestartRefusal, effectUnknown } from '../seat-restart-client.js'
import {
  type RevivalFence,
  type RevivalMode,
  type RevivalRequest,
  sessionRevivalOwner,
} from '../session-revival-owner.js'

export function isGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function generation(value: unknown): number {
  if (!isGeneration(value)) badRequest('generation must be a positive integer')
  return value
}

export function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    badRequest(`${field} must be a nonempty string`, { field })
  }
  return value
}

export function lookupFence({ params, url }: Parameters<RouteHandler>[0]): RevivalFence {
  const values = url.searchParams.getAll('generation')
  const selected =
    values.length === 1 && /^\d+$/.test(values[0] ?? '') ? Number(values[0]) : Number.NaN
  return {
    hostSessionId: identifier(params['hostSessionId'], 'hostSessionId'),
    expectedGeneration: generation(selected),
  }
}

export function sessionIdentity(value: unknown) {
  if (!isRecord(value)) return undefined
  const scopeRef = readNonBlankStringField(value, 'scopeRef')
  const laneRef = readNonBlankStringField(value, 'laneRef')
  const sessionRef = readNonBlankStringField(value, 'sessionRef')
  const hostSessionId = readNonBlankStringField(value, 'hostSessionId')
  const nodeId = readNonBlankStringField(value, 'nodeId')
  const runtimeId = readNonBlankStringField(value, 'runtimeId')
  const generation = value['generation']
  if (
    !scopeRef ||
    !laneRef ||
    !sessionRef ||
    !hostSessionId ||
    !nodeId ||
    !isGeneration(generation)
  ) {
    return undefined
  }
  return { scopeRef, laneRef, sessionRef, hostSessionId, generation, nodeId, runtimeId }
}

function firstTurn(value: unknown) {
  if (!isRecord(value) || typeof value['delivered'] !== 'boolean') return undefined
  return {
    delivered: value['delivered'],
    reason: readNonBlankStringField(value, 'reason'),
    runId: readNonBlankStringField(value, 'runId'),
    submissionId: readNonBlankStringField(value, 'submissionId'),
  }
}

function unavailable(reason = 'owner_unavailable'): Response {
  return json({ ok: true, state: 'unavailable', canContinue: false, canRecap: false, reason })
}

export const handleMobileRevivalEligibility: RouteHandler = async (context) => {
  const fence = lookupFence(context)
  let result: unknown
  try {
    result = await sessionRevivalOwner(context.deps).read(fence)
  } catch (error) {
    const refusal = ownerRefusal(error)
    if (refusal?.code !== 'stale_context') return unavailable(refusal?.code)
    result = {
      state: 'stale',
      canContinue: false,
      canRecap: false,
      currentSession: refusal.currentSession,
      reason: refusal.code,
    }
  }
  if (!isRecord(result)) return unavailable()
  const { state, canContinue, canRecap } = result
  if (state !== 'reaped' && state !== 'stale' && state !== 'unavailable') return unavailable()
  if (typeof canContinue !== 'boolean' || typeof canRecap !== 'boolean') return unavailable()
  const currentSession = sessionIdentity(result['currentSession'])
  if (
    state === 'reaped' &&
    result['currentSession'] !== undefined &&
    (currentSession?.hostSessionId !== fence.hostSessionId ||
      currentSession.generation !== fence.expectedGeneration)
  ) {
    return unavailable()
  }
  return json({
    ok: true,
    state,
    canContinue: state === 'reaped' && canContinue,
    canRecap: state === 'reaped' && canRecap,
    currentSession,
    reason: readNonBlankStringField(result, 'reason'),
  })
}

type Attempt = RevivalFence & { requestId: string; mode?: RevivalMode }

function unknown(requestId: string, mode?: RevivalMode): Response {
  return json({ ok: false, outcome: 'unknown', requestId, mode }, 202)
}

const CONFLICT_CODES = new Set([
  'stale_context',
  'idempotency_key_conflict',
  'revival_successor_changed',
  'runtime_live',
])
const MODULE_REFUSALS = new Map([
  ['not_authorized', 403],
  ['permission_denied', 403],
  ['invalid_input', 400],
  ['never_started', 422],
  ['transcript_unavailable', 422],
  ['recap_unavailable', 422],
  ['unknown_host_session', 422],
  ['unknown_session', 422],
  ['unsupported_launch_target', 422],
  ['remote_scope_unsupported', 422],
])

function ownerRefusal(error: unknown, attempt?: Attempt) {
  if (effectUnknown(error)) return undefined
  if (!(error instanceof HrcDomainError || error instanceof SeatRestartRefusal)) return undefined
  const { code, message, detail } = error
  if (typeof code !== 'string' || !code || typeof message !== 'string' || !message) return undefined
  const status = error instanceof HrcDomainError ? error.httpStatus : MODULE_REFUSALS.get(code)
  if (error instanceof HrcDomainError && (status === undefined || status < 400 || status >= 500)) {
    return undefined
  }
  if (code === 'request_not_found') {
    if (attempt === undefined) return undefined
    const { requestId, expectedHostSessionId, expectedGeneration } = detail ?? {}
    if (
      (requestId !== undefined && requestId !== attempt.requestId) ||
      (expectedHostSessionId !== undefined && expectedHostSessionId !== attempt.hostSessionId) ||
      (expectedGeneration !== undefined && expectedGeneration !== attempt.expectedGeneration)
    ) {
      return undefined
    }
    if (attempt.mode === undefined) return status === 404 ? { code, message, status } : undefined
    return { code, message, status: 422 }
  }
  const currentSession = sessionIdentity(detail?.['currentSession'])
  if (CONFLICT_CODES.has(code)) return { code, message, status: 409, currentSession }
  if (
    (code === 'unknown_host_session' || code === 'unknown_session') &&
    status === 404 &&
    attempt?.mode !== undefined
  ) {
    return { code, message, status: 422 }
  }
  if (status === undefined || status < 400 || status >= 500 || status === 404) return undefined
  return { code, message, status, currentSession }
}

function receipt(result: unknown, attempt: Attempt): Response {
  const { requestId } = attempt
  if (!isRecord(result) || result['requestId'] !== requestId)
    return unknown(requestId, attempt.mode)
  const mode = result['mode']
  if ((mode !== 'recap' && mode !== 'continue') || (attempt.mode && mode !== attempt.mode)) {
    return unknown(requestId, attempt.mode)
  }
  const outcome = result['outcome']
  const currentSession = sessionIdentity(result['currentSession'])
  const code = readNonBlankStringField(result, 'code')
  const message = readNonBlankStringField(result, 'message')
  if (outcome === 'refused' && code && message && code !== 'request_not_found') {
    return json(
      { ok: false, outcome, requestId, mode, code, message, currentSession },
      CONFLICT_CODES.has(code) ? 409 : 422
    )
  }

  // HRC owns the attempt's current-head and live hrcpty checks. Validate the
  // receipt's binding and framing before giving mobile a navigable identity.
  const session = sessionIdentity(result['session'])
  if (
    session?.generation !== attempt.expectedGeneration + 1 ||
    session.hostSessionId === attempt.hostSessionId
  ) {
    return unknown(requestId, mode)
  }
  if (outcome === 'started' && session.runtimeId !== undefined) {
    return json({
      ok: true,
      outcome,
      requestId,
      mode,
      session,
      firstTurn: mode === 'recap' ? firstTurn(result['firstTurn']) : undefined,
    })
  }
  if (outcome === 'start_retry' && code && message) {
    return json({ ok: false, outcome, requestId, mode, session, code, message }, 503)
  }
  return unknown(requestId, mode)
}

async function attemptResponse(attempt: Attempt, call: () => Promise<unknown>): Promise<Response> {
  try {
    return receipt(await call(), attempt)
  } catch (error) {
    const { requestId, mode } = attempt
    const refusal = ownerRefusal(error, attempt)
    if (refusal === undefined) return unknown(requestId, mode)
    const { status, ...body } = refusal
    return json({ ok: false, outcome: 'refused', requestId, mode, ...body }, status)
  }
}

export const handleMobileRevivalStatus: RouteHandler = async (context) => {
  const attempt = {
    ...lookupFence(context),
    requestId: identifier(context.params['requestId'], 'requestId'),
  }
  return attemptResponse(attempt, () => sessionRevivalOwner(context.deps).read(attempt))
}

export const handleMobileRevival: RouteHandler = async ({ deps, request, params }) => {
  const hostSessionId = identifier(params['hostSessionId'], 'hostSessionId')
  const body = requireRecord(await parseJsonBody(request))
  const requestId = identifier(body['requestId'], 'requestId')
  const mode = body['mode']
  if (mode !== 'continue' && mode !== 'recap') badRequest('mode must be continue or recap')
  const fences = requireRecord(body['fences'], 'fences')
  if (
    fences['expectedHostSessionId'] !== undefined &&
    fences['expectedHostSessionId'] !== hostSessionId
  ) {
    badRequest('fences.expectedHostSessionId does not match the path')
  }
  const expectedGeneration = generation(fences['expectedGeneration'])
  const retryStart = body['retryStart']
  if (retryStart !== undefined && retryStart !== true)
    badRequest('retryStart must be true when given')
  const attempt: RevivalRequest = { hostSessionId, expectedGeneration, requestId, mode }
  return attemptResponse(attempt, () =>
    sessionRevivalOwner(deps).act({ ...attempt, ...(retryStart === true ? { retryStart } : {}) })
  )
}
