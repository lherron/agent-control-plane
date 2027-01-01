/**
 * Resume an earlier session of a seat in place of its live one. HRC decides what can be resumed
 * and carries it out; ACP passes its facts and its receipt to the phone.
 */
import { validateLaneRef } from 'agent-scope'
import { splitSessionRef } from 'hrc-core'

import type { AcpHrcClient } from '../deps.js'
import type { SessionGenerationsQuery } from '../hrc-client.js'
import { badRequest, json } from '../http.js'
import { KernelUnreachable } from '../kernel-client.js'
import { isRecord, parseJsonBody, readNonBlankStringField, requireRecord } from '../parsers/body.js'
import type { RouteContext, RouteHandler } from '../routing/route-context.js'
import { SeatRestartRefusal, callSessionResume, effectUnknown } from '../seat-restart-client.js'
import { type ContextFullness, projectContextFullness } from './mobile-session-projection.js'
import {
  generation,
  identifier,
  isGeneration,
  lookupFence,
  sessionIdentity,
} from './mobile-session-revival.js'

type SessionPoint = { hostSessionId: string; generation: number }

function sessionPoint(value: unknown): SessionPoint | undefined {
  if (!isRecord(value)) return undefined
  const hostSessionId = readNonBlankStringField(value, 'hostSessionId')
  const generation = value['generation']
  return hostSessionId && isGeneration(generation) ? { hostSessionId, generation } : undefined
}

function samePoint(a: SessionPoint | undefined, b: SessionPoint): boolean {
  return a?.hostSessionId === b.hostSessionId && a.generation === b.generation
}

type ResumeFacts = {
  resume?: {
    available: boolean
    reason?: string | undefined
    context?: ContextFullness | undefined
  }
  continues?: SessionPoint
  empty?: true
}

function rowFacts(row: Record<string, unknown>): ResumeFacts {
  const canResume = row['canResume']
  const reason = readNonBlankStringField(row, 'reason')
  const continues = sessionPoint(row['continues'])
  return {
    ...(canResume === true
      ? { resume: { available: true, context: projectContextFullness(row['context']) } }
      : {}),
    ...(canResume === false ? { resume: { available: false, reason } } : {}),
    ...(continues ? { continues } : {}),
    ...(reason === 'no_turns' && typeof row['endedAt'] === 'string' ? { empty: true } : {}),
  }
}

const FACTS_MS = 2_000

/** HRC's facts for one page of generations. Without an answer in time there are none. */
export async function readResumeFacts(
  client: AcpHrcClient,
  page: SessionGenerationsQuery,
  logFields: RouteContext['logFields']
): Promise<{
  current?: (SessionPoint & { working?: boolean }) | undefined
  of(row: SessionPoint): ResumeFacts | undefined
}> {
  try {
    const answer = await client.listSessionGenerations?.(page, FACTS_MS)
    if (!isRecord(answer) || !Array.isArray(answer['generations']))
      throw new Error('not a list of generations')
    const rows = answer['generations'].filter(isRecord)
    const current = sessionPoint(answer['current'])
    const working = isRecord(answer['current']) ? answer['current']['working'] : undefined
    return {
      current: current && { ...current, ...(typeof working === 'boolean' ? { working } : {}) },
      of(row) {
        const found = rows.find((candidate) => samePoint(sessionPoint(candidate), row))
        return found && rowFacts(found)
      },
    }
  } catch (error) {
    logFields?.({ resumeFacts: error instanceof Error ? error.message : String(error) })
    return { of: () => undefined }
  }
}

type Seat = { scopeRef: string; laneRef: string; sessionRef: string }

function seat(value: unknown): Seat {
  const { scopeRef, laneRef } = splitSessionRef(identifier(value, 'sessionRef'))
  const lane = validateLaneRef(`lane:${laneRef}`)
  if (!lane.ok) badRequest(lane.error)
  return { scopeRef, laneRef, sessionRef: `${scopeRef}/lane:${laneRef}` }
}

type Attempt = {
  requestId: string
  seat: Seat
  resume: SessionPoint
  /** Given only where the request itself is at hand, not when its receipt is read. */
  stop?: SessionPoint | undefined
}

/** Every refusal not named here is 422. */
const REFUSAL_STATUS = new Map([
  ['stale_context', 409],
  ['continued_later', 409],
  ['idempotency_key_conflict', 409],
  ['not_authorized', 403],
  ['invalid_input', 400],
  ['seat_home_unreachable', 503],
])
/** What the module refuses outside a receipt. Any other failure may hide an effect. */
const CALLER_MISTAKES = new Set([
  'not_authorized',
  'invalid_input',
  'malformed_request',
  'idempotency_key_conflict',
])

/** True when this request surely never reached the module. */
function neverTaken(error: unknown): boolean {
  return (
    error instanceof KernelUnreachable ||
    (error instanceof SeatRestartRefusal &&
      !effectUnknown(error) &&
      (error.code === 'unknown_operation' || error.code === 'program_unavailable'))
  )
}

/** HRC's receipt as the phone's answer. One that doesn't fit the request settles nothing. */
function receipt(result: unknown, { requestId, seat, resume, stop }: Attempt): Response {
  const unknown = (known = {}) => json({ ok: false, outcome: 'unknown', requestId, ...known }, 202)
  if (!isRecord(result) || result['requestId'] !== requestId) return unknown()
  const { outcome } = result
  const code = readNonBlankStringField(result, 'code')
  const message = readNonBlankStringField(result, 'message')
  if (outcome === 'unknown') return unknown({ code, message })

  const resumed = sessionPoint(result['resumed'])
  if (result['resumed'] !== undefined && !samePoint(resumed, resume)) return unknown()
  if (outcome === 'refused' && code && message) {
    const currentSession = sessionIdentity(result['currentSession'])
    return json(
      { ok: false, outcome, requestId, code, message, currentSession },
      REFUSAL_STATUS.get(code) ?? 422
    )
  }

  const stopped = sessionPoint(result['stopped'])
  if (stop && stopped && !samePoint(stopped, stop)) return unknown()
  if (outcome === 'start_failed' && code && message)
    return json({ ok: false, outcome, requestId, code, message, stopped }, 503)

  const session = sessionIdentity(result['session'])
  if (
    outcome === 'started' &&
    resumed &&
    session?.runtimeId &&
    session.scopeRef === seat.scopeRef &&
    session.laneRef === seat.laneRef &&
    session.sessionRef === seat.sessionRef &&
    session.hostSessionId !== resume.hostSessionId &&
    session.generation > resume.generation
  )
    return json({ ok: true, outcome, requestId, session, resumed, stopped })
  return unknown()
}

async function answer(
  attempt: Attempt,
  args: Record<string, unknown>,
  reading: boolean
): Promise<Response> {
  const { requestId, seat } = attempt
  try {
    const result = await callSessionResume({ seat: seat.sessionRef, requestId, ...args })
    return receipt(result, attempt)
  } catch (error) {
    if (!reading && neverTaken(error)) {
      const code = 'resume_unavailable'
      const message = "Sessions can't be resumed right now. Nothing was changed."
      return json({ ok: false, outcome: 'refused', requestId, code, message }, 503)
    }
    if (error instanceof SeatRestartRefusal) {
      const { code, message } = error
      if (reading && code === 'request_not_found')
        return json({ ok: false, outcome: 'refused', code, requestId }, 404)
      if (CALLER_MISTAKES.has(code))
        return receipt({ requestId, outcome: 'refused', code, message }, attempt)
    }
    return json({ ok: false, outcome: 'unknown', requestId }, 202)
  }
}

export const handleMobileResume: RouteHandler = async ({ request, params }) => {
  const hostSessionId = identifier(params['hostSessionId'], 'hostSessionId')
  const body = requireRecord(await parseJsonBody(request))
  const requestId = identifier(body['requestId'], 'requestId')
  const resume = { hostSessionId, generation: generation(body['generation']) }
  const stop = sessionPoint(body['replaces'])
  if (body['replaces'] !== undefined && stop === undefined)
    badRequest('replaces must be {hostSessionId, generation} when given', { field: 'replaces' })
  return answer(
    { requestId, seat: seat(body['sessionRef']), resume, stop },
    { resume, ...(stop ? { stop } : {}) },
    false
  )
}

export const handleMobileResumeReceipt: RouteHandler = async (context) => {
  const { hostSessionId, expectedGeneration } = lookupFence(context)
  const attempt = {
    requestId: identifier(context.params['requestId'], 'requestId'),
    seat: seat(context.url.searchParams.get('sessionRef')),
    resume: { hostSessionId, generation: expectedGeneration },
  }
  return answer(attempt, { reconcile: true }, true)
}
