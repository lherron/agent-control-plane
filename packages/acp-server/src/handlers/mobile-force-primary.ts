import { writeLogLine } from 'acp-core'
import { parseScopeRef } from 'agent-scope'
import { HrcDomainError, HrcErrorCode } from 'hrc-core'

import { json } from '../http.js'
import type { RouteContext } from '../routing/route-context.js'
import { callSeatRestart, requestSeatRestart } from '../seat-restart-client.js'
import { type MobileProvision, unpreservedProvision } from './mobile-provision.js'
import { restartRefusal } from './mobile-sessions-restart.js'
import type { StartedFirstMessage } from './mobile-start-photos.js'
import { formatSessionIdentityHandle } from './shared.js'

export type MobileForceRequest =
  | { mode: 'new_context' }
  | { mode: 'reconcile' }
  | { mode: 'launch_successor'; expectedHostSessionId: string; expectedGeneration: number }

function malformed(message: string, field: string): never {
  throw new HrcDomainError(HrcErrorCode.MALFORMED_REQUEST, message, { field })
}

export function parseMobileForce(body: Record<string, unknown>): MobileForceRequest | undefined {
  const raw = body['force']
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    malformed('force must be an object', 'force')
  }
  const force = raw as Record<string, unknown>
  const mode = force['mode']
  if (mode !== 'new_context' && mode !== 'reconcile' && mode !== 'launch_successor') {
    malformed('force.mode must be new_context, reconcile or launch_successor', 'force.mode')
  }
  const allowed =
    mode === 'launch_successor' ? ['mode', 'expectedHostSessionId', 'expectedGeneration'] : ['mode']
  for (const key of Object.keys(force)) {
    if (!allowed.includes(key)) malformed(`unexpected field force.${key}`, `force.${key}`)
  }
  if (mode !== 'launch_successor') return { mode }
  const expectedHostSessionId = force['expectedHostSessionId']
  const expectedGeneration = force['expectedGeneration']
  if (typeof expectedHostSessionId !== 'string' || expectedHostSessionId.trim() === '') {
    malformed('force.expectedHostSessionId is required', 'force.expectedHostSessionId')
  }
  if (typeof expectedGeneration !== 'number' || !Number.isInteger(expectedGeneration)) {
    malformed('force.expectedGeneration is required', 'force.expectedGeneration')
  }
  return {
    mode,
    expectedHostSessionId: (expectedHostSessionId as string).trim(),
    expectedGeneration: expectedGeneration as number,
  }
}

/**
 * Legacy model/effort patches keep their explicit clears. A harness pair uses
 * the fresh declaration selection and carries only the supplied fields.
 */
function forceProvision(provision: MobileProvision) {
  if (provision.harness !== undefined) return provision
  return {
    model: provision.model ?? null,
    reasoning_effort: provision.reasoning_effort ?? null,
  }
}

export async function handleForcePrimary(input: {
  deps: RouteContext['deps']
  force: MobileForceRequest
  requestId: string
  sessionRef: string
  initialPrompt: string | undefined
  provision: MobileProvision | undefined
  recordPhotos: (started: StartedFirstMessage) => Promise<void>
}): Promise<Response> {
  const { force, requestId, initialPrompt, provision } = input
  if (
    force.mode === 'launch_successor' &&
    provision?.harness !== undefined &&
    initialPrompt !== undefined
  ) {
    malformed('an explicit successor repair cannot include initialPrompt', 'initialPrompt')
  }
  const target = { seat: input.sessionRef, idempotencyKey: requestId }
  const reconcile = { ...target, mode: 'reconcile' }
  try {
    const result = await requestSeatRestart(
      input.deps.seatRestartCall ?? callSeatRestart,
      'seat-restart.force',
      {
        ...target,
        ...force,
        ...(force.mode !== 'reconcile' && provision !== undefined
          ? { provision: forceProvision(provision) }
          : {}),
        ...(force.mode !== 'reconcile' && initialPrompt !== undefined
          ? { firstTurn: initialPrompt }
          : {}),
      },
      reconcile
    )
    if (
      result.outcome === 'unknown' ||
      result.outcome === 'armed' ||
      result.outcome === 'pending'
    ) {
      return json(
        {
          ok: false,
          requestId,
          code: 'force_outcome_unknown',
          message:
            'HRC did not confirm the force outcome; check the live session before forcing again',
          detail: { active: result.outcome === 'unknown' ? (result.active ?? null) : null },
        },
        502
      )
    }
    const { launch, firstTurn } = result
    if (firstTurn?.delivered === true) {
      const { sessionRef, hostSessionId, generation } = result
      await input.recordPhotos({ sessionRef, hostSessionId, generation, runId: firstTurn.runId })
    }
    // Legacy model preservation is enforced by HRC. Explicit pairs also
    // carry enough owner readback to verify all requested directives here.
    const requested =
      provision?.harness !== undefined
        ? provision
        : provision?.reasoning_effort !== undefined
          ? { reasoning_effort: provision.reasoning_effort }
          : undefined
    const unpreserved =
      force.mode === 'reconcile' || requested === undefined
        ? []
        : unpreservedProvision(requested, result.summonDirectives)
    if (unpreserved.length > 0 && provision?.harness !== undefined && launch.status === 'failed') {
      writeLogLine({
        level: 'warn',
        component: 'mobile',
        event: 'mobile.session.force_directives_not_preserved',
        data: { requestId, hostSessionId: result.hostSessionId, unpreserved },
      })
    } else if (unpreserved.length > 0) {
      return json(
        {
          ok: false,
          requestId,
          code:
            unpreserved.includes('harness') || unpreserved.includes('model')
              ? 'model_not_preserved'
              : 'reasoning_effort_not_preserved',
          message: `HRC did not preserve the requested ${unpreserved.join(' and ')} directive`,
          // The committed-restart shape the phone already parses.
          detail: {
            unpreserved,
            sessionRef: result.sessionRef,
            priorHostSessionId: result.priorHostSessionId,
            hostSessionId: result.hostSessionId,
            generation: result.generation,
            launch,
            ...(result.summonDirectives !== undefined
              ? { summonDirectives: result.summonDirectives }
              : {}),
          },
        },
        502
      )
    }
    return json({
      disposition: result.outcome,
      claimedScope: formatSessionIdentityHandle(result.scopeRef, parseScopeRef(result.scopeRef)),
      sessionRef: result.sessionRef,
      hostSessionId: result.hostSessionId,
      generation: result.generation,
      priorHostSessionId: result.priorHostSessionId,
      launch,
      ...(launch.status === 'started' ? { runtimeId: launch.runtimeId, status: 'started' } : {}),
      replayed: result.replayed ?? false,
      ...(result.summonDirectives !== undefined
        ? { summonDirectives: result.summonDirectives }
        : {}),
      ...(firstTurn?.delivered === true
        ? {
            initialPrompt: {
              delivered: true,
              runId: firstTurn.runId,
              submissionId: firstTurn.submissionId,
            },
          }
        : initialPrompt !== undefined || firstTurn !== undefined
          ? {
              initialPrompt: { delivered: false, reason: firstTurn?.reason ?? 'runtime_not_fresh' },
            }
          : {}),
    })
  } catch (error) {
    const refused = restartRefusal(error)
    return json({ ...refused.body, requestId }, refused.status)
  }
}
