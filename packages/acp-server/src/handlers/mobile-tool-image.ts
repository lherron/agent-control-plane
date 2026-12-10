import { HrcDomainError, HrcErrorCode, splitSessionRef } from 'hrc-core'
import { AcpHttpError, json, notFound } from '../http.js'
import { readMobileToolImage } from '../mobile-tool-images.js'
import type { RouteHandler } from '../routing/route-context.js'
import { requireHrcClient } from './mobile-hrc.js'
import {
  federatedSessionReadDeclared,
  isRemoteProjectionSource,
  remoteControlUnavailable,
  sessionHomeRefusal,
} from './mobile-session-access.js'
import { readHistoryLifetime } from './mobile-session-generations.js'
import { sessionRef } from './mobile-session-projection.js'

export const handleMobileToolImage: RouteHandler = async ({ deps, params, url }) => {
  const hostSessionId = params['hostSessionId'] ?? ''
  const sequence = params['hrcSeq'] ?? ''
  const hrcSeq = Number(sequence)
  const incarnation = url.searchParams.get('ledgerIncarnationId')
  const selectedSession = url.searchParams.get('sessionRef')
  const selectedGeneration = url.searchParams.get('generation')
  const remote = isRemoteProjectionSource(url.searchParams.get('sourceKind'))
  const generation = selectedGeneration === null ? undefined : Number(selectedGeneration)
  if (
    !/^[1-9]\d*$/.test(sequence) ||
    !Number.isSafeInteger(hrcSeq + 1) ||
    !incarnation ||
    incarnation.trim() !== incarnation ||
    (selectedGeneration !== null &&
      (!/^\d+$/.test(selectedGeneration) || !Number.isSafeInteger(generation)))
  ) {
    notFound('Tool result image not found.')
  }
  const hrc = requireHrcClient(deps)
  try {
    let exact: { scopeRef: string; laneRef: string; hostSessionId: string; generation: number }
    if (remote) {
      if (selectedSession === null || generation === undefined) {
        notFound('Tool result image not found.')
      }
      if (!(await federatedSessionReadDeclared(hrc))) return remoteControlUnavailable()
      const lifetime = await readHistoryLifetime(
        hrc,
        { sessionRef: selectedSession, hostSessionId, generation },
        true
      )
      if (lifetime === null) notFound('Tool result image not found.')
      exact = { ...splitSessionRef(selectedSession), hostSessionId, generation }
    } else {
      const record = await hrc.getSession(hostSessionId)
      if (
        record.hostSessionId !== hostSessionId ||
        (selectedSession !== null &&
          selectedSession !== sessionRef(record.scopeRef, record.laneRef)) ||
        (generation !== undefined && generation !== record.generation)
      ) {
        notFound('Tool result image not found.')
      }
      exact = {
        scopeRef: record.scopeRef,
        laneRef: record.laneRef.replace(/^lane:/, ''),
        hostSessionId,
        generation: record.generation,
      }
    }

    const tail = await hrc.tailEvents({
      ...exact,
      ledgerIncarnationId: incarnation,
      eventKind: 'turn.tool_result',
      beforeHrcSeq: hrcSeq + 1,
      limit: 1,
    })
    const event = tail.events[0]
    if (
      tail.ledgerIncarnationId !== incarnation ||
      event === undefined ||
      event.eventKind !== 'turn.tool_result' ||
      event.hrcSeq !== hrcSeq ||
      event.hostSessionId !== hostSessionId ||
      event.scopeRef !== exact.scopeRef ||
      event.laneRef.replace(/^lane:/, '') !== exact.laneRef ||
      event.generation !== exact.generation
    ) {
      notFound('Tool result image not found.')
    }
    const { image } = readMobileToolImage(event, incarnation)
    if (image === undefined) notFound('Tool result image not found.')
    return new Response(image.data, {
      headers: {
        'Cache-Control': 'private, max-age=31536000, immutable',
        'Content-Length': String(image.reference.bytes),
        'Content-Type': image.reference.mime,
        'X-Content-Type-Options': 'nosniff',
      },
    })
  } catch (error) {
    const refusal = sessionHomeRefusal(error)
    if (refusal !== undefined) return json({ ok: false, retryable: true, ...refusal }, 503)
    if (
      (error instanceof AcpHttpError && error.code === 'malformed_request') ||
      (error instanceof HrcDomainError &&
        (error.code === HrcErrorCode.CURSOR_INVALID ||
          error.code === HrcErrorCode.UNKNOWN_HOST_SESSION ||
          error.code === HrcErrorCode.INVALID_SELECTOR))
    ) {
      notFound('Tool result image not found.')
    }
    throw error
  }
}
