/**
 * T-16600 — phone text to a seat homed on another node.
 *
 * HRC finds the home and runs the steer there when it carries both fences and
 * an idempotency key, so this sends the same key every time and lets the home
 * decide whether the text was already delivered. That makes an uncertain input
 * retryable here, unlike a local one.
 */
import { HrcDomainError, type HrcSteerRefusalDetail, splitSessionRef } from 'hrc-core'

import type { AcpHrcClient } from '../deps.js'
import type {
  MobileImageInputStore,
  MobileInputFailure,
  StoredMobileInput,
} from '../mobile-image-input-store.js'
import { INPUT_UNCERTAIN } from '../mobile-image-input-store.js'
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
import { sessionRef } from './mobile-session-projection.js'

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
