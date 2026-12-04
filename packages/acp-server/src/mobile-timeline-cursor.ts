import { createHash } from 'node:crypto'
import type { MobileTimelineProjectionRecord } from 'acp-state-store'

import {
  MobileTimelineCursorInvalidError,
  MobileTimelineMalformedCursorError,
} from './mobile-timeline-errors.js'

const CURSOR_VERSION = 2
const CURSOR_TYPE = 'mobile_history'
const MAX_CURSOR_BYTES = 4_096

/** The v2 older-history cursor: an epoch fence plus the exclusive positions to read before. */
export type CursorPayload = {
  v: 2
  type: 'mobile_history'
  sessionRef: string
  hostSessionId: string
  generation: number
  hrcLedgerIncarnationId: string
  wrkqLedgerIncarnationId: string
  projectionEpoch: string
  originTimelineOrdinal: string
  beforeTimelineOrdinal: string
  beforeHrcSeq: number
  beforeMessageSeq: number
}

const CURSOR_KEYS = JSON.stringify(
  [
    'beforeHrcSeq',
    'beforeMessageSeq',
    'beforeTimelineOrdinal',
    'generation',
    'hostSessionId',
    'hrcLedgerIncarnationId',
    'originTimelineOrdinal',
    'projectionEpoch',
    'sessionRef',
    'type',
    'v',
    'wrkqLedgerIncarnationId',
  ].sort()
)

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

/** Mints the older cursor that resumes `projection` before `beforeOrdinal`. */
export function cursorFor(
  projection: MobileTimelineProjectionRecord,
  beforeOrdinal: string
): string {
  return encodeCursor({
    v: CURSOR_VERSION,
    type: CURSOR_TYPE,
    sessionRef: projection.sessionRef,
    hostSessionId: projection.hostSessionId,
    generation: projection.generation,
    hrcLedgerIncarnationId: projection.hrcLedgerIncarnationId,
    wrkqLedgerIncarnationId: projection.wrkqLedgerIncarnationId,
    projectionEpoch: projection.projectionEpoch,
    originTimelineOrdinal: projection.originTimelineOrdinal,
    beforeTimelineOrdinal: beforeOrdinal,
    beforeHrcSeq: projection.hrcBeforeSeq,
    beforeMessageSeq: projection.messageBeforeSeq,
  })
}

/** Page-receipt request identity: the exact cursor bytes the client sent. */
export function cursorDigest(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

/**
 * Decodes a cursor token, accepting only the canonical encoding of a v2
 * payload. Fencing it against the live epoch is the projector's job.
 */
export function parseCursor(token: string): CursorPayload {
  if (
    token.length === 0 ||
    Buffer.byteLength(token, 'utf8') > MAX_CURSOR_BYTES ||
    !/^[A-Za-z0-9_-]+$/.test(token)
  ) {
    throw new MobileTimelineMalformedCursorError('history cursor encoding is malformed')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
  } catch {
    throw new MobileTimelineMalformedCursorError('history cursor payload is malformed')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new MobileTimelineMalformedCursorError('history cursor payload must be an object')
  }
  const value = parsed as Record<string, unknown>
  // Version and type are fenced before shape so a retired v1 cursor is refused
  // as an invalid cursor rather than reported as malformed encoding.
  if (value['v'] !== CURSOR_VERSION || value['type'] !== CURSOR_TYPE) {
    throw new MobileTimelineCursorInvalidError('history cursor type or version is retired')
  }
  if (JSON.stringify(Object.keys(value).sort()) !== CURSOR_KEYS) {
    throw new MobileTimelineMalformedCursorError('history cursor fields are malformed')
  }
  if (
    typeof value['sessionRef'] !== 'string' ||
    typeof value['hostSessionId'] !== 'string' ||
    typeof value['generation'] !== 'number' ||
    typeof value['hrcLedgerIncarnationId'] !== 'string' ||
    typeof value['wrkqLedgerIncarnationId'] !== 'string' ||
    typeof value['projectionEpoch'] !== 'string' ||
    typeof value['originTimelineOrdinal'] !== 'string' ||
    typeof value['beforeTimelineOrdinal'] !== 'string' ||
    typeof value['beforeHrcSeq'] !== 'number' ||
    typeof value['beforeMessageSeq'] !== 'number'
  ) {
    throw new MobileTimelineCursorInvalidError('history cursor type, version, or fence is invalid')
  }
  const payload = value as unknown as CursorPayload
  if (
    !Number.isSafeInteger(payload.generation) ||
    payload.generation < 0 ||
    !Number.isSafeInteger(payload.beforeHrcSeq) ||
    payload.beforeHrcSeq < 0 ||
    !Number.isSafeInteger(payload.beforeMessageSeq) ||
    payload.beforeMessageSeq < 0 ||
    !/^-?(0|[1-9]\d*)$/.test(payload.originTimelineOrdinal) ||
    !/^-?(0|[1-9]\d*)$/.test(payload.beforeTimelineOrdinal) ||
    encodeCursor(payload) !== token
  ) {
    throw new MobileTimelineCursorInvalidError('history cursor is non-canonical or out of range')
  }
  return payload
}
