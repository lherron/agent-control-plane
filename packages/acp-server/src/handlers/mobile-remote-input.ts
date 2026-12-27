/**
 * T-16600, T-17581 — phone text and Stop for a seat homed on another node.
 *
 * HRC finds the home and runs the steer there when it carries both fences and
 * an idempotency key, so this sends the same key every time and lets the home
 * decide whether the text was already delivered. That makes an uncertain input
 * retryable here, unlike a local one.
 */
import { HrcDomainError, type HrcSteerRefusalDetail, splitSessionRef } from 'hrc-core'

import type { AcpHrcClient } from '../deps.js'
import { json } from '../http.js'
import type {
  MobileImageInputStore,
  MobileInputFailure,
  StoredMobileInput,
} from '../mobile-image-input-store.js'
import { INPUT_UNCERTAIN } from '../mobile-image-input-store.js'
import { homeNodeId } from '../seat-home.js'
import {
  INPUT_CONFLICT,
  INVALID_IMAGE_FENCE,
  INVALID_INPUT,
  STALE_CONTEXT,
  canonicalRequest,
  exactInputFence,
  inputError,
  malformedMobileText,
  mobileInputKey,
  remoteRetryExpired,
  savedInputResponse,
  steerReceipt,
} from './mobile-input-outcomes.js'
import { latestRuntimeForSession, sessionRef } from './mobile-session-projection.js'

// HRC waits up to 30 s for the home, which may have to start a process.
const REMOTE_STEER_TIMEOUT_MS = 40_000

type Settled = { runId?: string } | (MobileInputFailure & { final?: boolean })

function canonicalTarget(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const { scopeRef, laneRef } = splitSessionRef(value)
    return sessionRef(scopeRef, laneRef)
  } catch {
    return undefined
  }
}

function notAdmitted(reason: string): MobileInputFailure {
  return {
    status: 503,
    code: 'input_not_admitted',
    message: "The seat's node did not take this input. Nothing was sent.",
    reason,
  }
}

/** `unsettled`: an earlier attempt with this key may already have reached the seat. */
function settleRefusal(error: unknown, unsettled: boolean): Settled {
  if (!(error instanceof HrcDomainError)) return INPUT_UNCERTAIN
  const detail = error.detail as HrcSteerRefusalDetail & { reason?: unknown }
  if (detail.deliveryEvidence !== 'not_written') {
    // The home restarted mid-delivery: it gives this answer every time and never sends again.
    const final = detail.reason === 'steer_delivery_indeterminate'
    return { ...INPUT_UNCERTAIN, reason: error.code, ...(final ? { final } : {}) }
  }
  // `not_written` covers this attempt only. A key miss covers the earlier ones too.
  if (unsettled && detail.keyLookup !== 'miss') return { ...INPUT_UNCERTAIN, reason: error.code }
  return error.code === 'stale_context' ? STALE_CONTEXT : notAdmitted(error.code)
}

function storeSettled(
  store: MobileImageInputStore,
  record: StoredMobileInput,
  settled: Settled
): StoredMobileInput {
  if (!('code' in settled)) {
    return store.storeRemoteOutcome(
      record,
      { ...record.outcome, state: 'accepted', acceptedAt: new Date().toISOString() },
      200,
      settled.runId
    )
  }
  const { status, ...failure } = settled
  const state =
    failure.code === INPUT_UNCERTAIN.code
      ? 'uncertain'
      : failure.code === 'input_not_admitted'
        ? 'not_admitted'
        : 'refused'
  return store.storeRemoteOutcome(record, { ...record.outcome, ...failure, state }, status)
}

export async function deliverRemoteMobileInput(
  hrc: AcpHrcClient,
  store: MobileImageInputStore,
  host: string,
  body: Record<string, unknown>,
  clientInputId: string
): Promise<Response> {
  const target = canonicalTarget(body['sessionRef'])
  if (target === undefined) {
    return inputError(
      { ...INVALID_INPUT, message: 'Input to a remote seat requires its sessionRef.' },
      clientInputId
    )
  }
  if (body['enter'] !== undefined && body['enter'] !== true) {
    return inputError(INVALID_INPUT, clientInputId)
  }
  const rawText = body['text']
  const text = typeof rawText === 'string' ? rawText.trim() : ''
  if (text.length === 0) return malformedMobileText()
  const fences = exactInputFence(body['fences'])
  const { expectedHostSessionId, expectedGeneration } = fences ?? {}
  if (expectedHostSessionId !== host || expectedGeneration === undefined) {
    return inputError(
      { ...INVALID_IMAGE_FENCE, message: 'Input to a remote seat requires both fences.' },
      clientInputId
    )
  }

  const reservation = store.reserve(host, clientInputId, canonicalRequest(body), text, false)
  if (reservation.kind === 'conflict') return inputError(INPUT_CONFLICT, clientInputId)
  const { record } = reservation
  const { state, final } = record.outcome
  const retryable =
    state === 'not_admitted' ||
    (state === 'uncertain' && final !== true && !remoteRetryExpired(record))
  if (reservation.kind === 'replay' && !retryable) return savedInputResponse(record)

  const attempt = store.claimRemoteAttempt(record, expectedGeneration)
  if (attempt === undefined) {
    return savedInputResponse(store.lookup(host, clientInputId) ?? record)
  }
  let settled: Settled
  try {
    const reply = await hrc.steer(
      {
        target,
        body: text,
        origin: { principalRef: 'agent:lance' },
        idempotencyKey: mobileInputKey(host, clientInputId),
        fences: { expectedHostSessionId, expectedGeneration },
      },
      { signal: AbortSignal.timeout(REMOTE_STEER_TIMEOUT_MS) }
    )
    settled = steerReceipt(reply, host, expectedGeneration)
  } catch (error) {
    settled = settleRefusal(error, attempt.remote?.unsettled === true)
  }
  return savedInputResponse(storeSettled(store, attempt, settled))
}

/** The home did not act, so nothing was stopped. The phone shows only the message. */
function interruptRefusal(error: unknown): MobileInputFailure {
  if (error instanceof HrcDomainError) {
    const { code } = error
    if (code.startsWith('session_home_')) {
      const message = "The seat's machine could not be reached. Nothing was stopped."
      return { status: 503, code, message }
    }
    if (code === 'peer_upgrade_required') {
      const message = "The seat's machine needs an HRC update. Nothing was stopped."
      return { status: 409, code, message }
    }
  }
  const reason = error instanceof Error ? error.message : String(error)
  return {
    status: 422,
    code: 'interrupt_failed',
    message: `The seat could not be stopped: ${reason}`,
  }
}

/** HRC names `targetNode` when it could not get the home's answer; the home may have acted. */
function interruptUnanswered(error: unknown): boolean {
  if (!(error instanceof HrcDomainError)) return true
  return error.code === 'runtime_unavailable' && error.detail['targetNode'] !== undefined
}

export async function interruptRemoteMobileSeat(
  hrc: AcpHrcClient,
  host: string,
  body: Record<string, unknown>,
  clientInputId: string
): Promise<Response> {
  const refuse = (failure: MobileInputFailure) => inputError(failure, clientInputId)
  const target = canonicalTarget(body['sessionRef'])
  if (target === undefined) {
    return refuse({ ...INVALID_INPUT, message: 'Stopping a remote seat requires its sessionRef.' })
  }
  const fences = exactInputFence(body['fences'])
  if (fences?.expectedHostSessionId !== host) {
    return refuse({
      ...INVALID_IMAGE_FENCE,
      message: 'Stopping a remote seat requires both fences.',
    })
  }

  const { scopeRef, laneRef } = splitSessionRef(target)
  let runtimeId: string
  let node: string | undefined
  try {
    const current = await hrc.getSessionByContinuity?.({ scopeRef, laneRef })
    node = current === undefined ? undefined : homeNodeId(current)
    if (current === undefined || node === undefined) {
      return refuse({
        status: 422,
        code: 'interrupt_failed',
        message: "The seat's machine is not known. Nothing was stopped.",
      })
    }
    const { hostSessionId, generation } = current.generation
    if (hostSessionId !== host || generation !== fences.expectedGeneration) {
      return refuse({
        ...STALE_CONTEXT,
        message: 'This seat has moved on to a newer conversation. Nothing was stopped.',
      })
    }
    const runtime = latestRuntimeForSession(
      { hostSessionId, generation },
      await hrc.listRuntimes({ scopeRef, hostSessionId })
    )
    if (runtime === undefined) {
      return refuse({
        status: 422,
        code: 'not_interruptible',
        message: 'This seat is not running.',
      })
    }
    runtimeId = runtime.runtimeId
  } catch (error) {
    return refuse(interruptRefusal(error))
  }

  try {
    await hrc.interrupt(runtimeId, { node })
    return json({ ok: true, clientInputId })
  } catch (error) {
    return refuse(
      interruptUnanswered(error)
        ? {
            status: 503,
            code: 'interrupt_uncertain',
            message: 'The stop could not be confirmed. If the seat is still working, try again.',
          }
        : interruptRefusal(error)
    )
  }
}
