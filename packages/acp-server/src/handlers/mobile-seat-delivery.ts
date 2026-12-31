import { normalizeSessionRefString, stripLaneFromRef } from 'acp-state-store'

import { boundedHrcCall, inputRefusal } from '../c2/hrc-call.js'
import type { AcpHrcClient } from '../deps.js'

const STEER_TIMEOUT_MS = 15_000

export type ResolvedHrcSeatTarget =
  | {
      ok: true
      scopeRef: string
      laneRef: string
      sessionRef: string
      hostSessionId: string
      generation: number
    }
  | { ok: false; error: string }

export type MobileSeatDeliveryOutcome = {
  state: 'resolved' | 'failed' | 'unknown'
  receipt: Record<string, unknown> | null
  error: string | null
}

/**
 * Normalizes a seat handle (`neon@loggia:primary`) or canonical ref
 * (`agent:neon:project:loggia:task:primary[/lane:main]`) and resolves its
 * latest live generation in HRC.
 */
export async function resolveHrcSeatTarget(
  hrcClient: AcpHrcClient,
  rawSessionRef: string
): Promise<ResolvedHrcSeatTarget> {
  const normalized = normalizeSessionRefString(rawSessionRef)
  if (!normalized) {
    return { ok: false, error: `invalid seat reference: ${rawSessionRef}` }
  }
  const { scopeRef, laneRef } = stripLaneFromRef(normalized)
  try {
    const sessions = await boundedHrcCall(
      hrcClient.listSessions({ scopeRef, laneRef, latestGeneration: true }),
      'HRC listSessions',
      5_000
    )
    const match = sessions[0]
    if (!match) {
      return { ok: false, error: `no session found for ${scopeRef} (lane ${laneRef})` }
    }
    return {
      ok: true,
      scopeRef: match.scopeRef,
      laneRef: match.laneRef,
      sessionRef: `${match.scopeRef}/lane:${match.laneRef}`,
      hostSessionId: match.hostSessionId,
      generation: match.generation,
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Seat-scoped, idempotency-keyed steer delivery into HRC's active generation.
 * Shared by mobile widgets and mobile plugin adapters (e.g. Arris critique pins).
 */
export async function steerMobileSeatEnvelope(
  hrcClient: AcpHrcClient,
  sessionRef: string,
  envelopeText: string,
  idempotencyKey: string,
  label = 'HRC mobile steer'
): Promise<MobileSeatDeliveryOutcome> {
  let reply: Awaited<ReturnType<AcpHrcClient['steer']>>
  try {
    reply = await boundedHrcCall(
      hrcClient.steer({
        target: sessionRef,
        body: envelopeText,
        origin: { principalRef: 'user:lance' },
        idempotencyKey,
      }),
      label,
      STEER_TIMEOUT_MS
    )
  } catch (error) {
    try {
      const refusal = inputRefusal(error)
      const detail =
        refusal.detail !== null && typeof refusal.detail === 'object'
          ? (refusal.detail as Record<string, unknown>)
          : undefined
      const reason = typeof detail?.['reason'] === 'string' ? detail['reason'] : undefined
      if (refusal.code === 'not_submitted') {
        return {
          state: 'failed',
          receipt: null,
          error: reason ?? refusal.code,
        }
      }
      return {
        state: 'failed',
        receipt: null,
        error: `${refusal.code}${reason ? `: ${reason}` : ''}`,
      }
    } catch (unknownErr) {
      return {
        state: 'unknown',
        receipt: null,
        error: unknownErr instanceof Error ? unknownErr.message : String(unknownErr),
      }
    }
  }

  const r = reply as Record<string, unknown> & {
    disposition?: { type?: string; reason?: string }
  }
  const runId =
    typeof r['runId'] === 'string' && r['runId'] !== '' ? (r['runId'] as string) : undefined
  if (runId !== undefined) {
    const receipt: Record<string, unknown> = {
      sessionRef,
      runId,
      ...(typeof r['hostSessionId'] === 'string' ? { hostSessionId: r['hostSessionId'] } : {}),
      ...(typeof r['generation'] === 'number' ? { generation: r['generation'] } : {}),
      ...(typeof r['runtimeId'] === 'string' ? { runtimeId: r['runtimeId'] } : {}),
      ...(typeof r['status'] === 'string' ? { status: r['status'] } : {}),
      ...(typeof r['effectiveDoor'] === 'string' ? { effectiveDoor: r['effectiveDoor'] } : {}),
    }
    return { state: 'resolved', receipt, error: null }
  }
  const dispositionType = r.disposition?.type
  const reason = typeof r['reason'] === 'string' ? (r['reason'] as string) : r.disposition?.reason
  if (r['admission'] === 'rejected' || dispositionType === 'rejected') {
    return { state: 'failed', receipt: null, error: reason ?? 'rejected' }
  }
  return {
    state: 'unknown',
    receipt: null,
    error: reason ?? 'steer returned without runId or explicit rejection',
  }
}
