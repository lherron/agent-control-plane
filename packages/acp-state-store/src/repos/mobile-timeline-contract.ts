const MIN_SIGNED_64 = -(1n << 63n)
const MAX_SIGNED_64 = (1n << 63n) - 1n

/**
 * T-07728 source-frontier contract. v1 rows carried admitted-atom positions in
 * place of reverse frontiers and are retired by migration rather than read.
 * v4 bounds standalone collaboration atoms to the exact generation lifetime.
 * v7–v9 retire tool results that predate image references.
 */
export const MOBILE_TIMELINE_PROJECTION_CONTRACT_VERSION = 7
/** The same epoch coordinates, with HRC's input-presentation view bound to the epoch. */
export const MOBILE_TIMELINE_INPUT_PRESENTATION_CONTRACT_VERSION = 8
/** Classic HRC rows after input presentation reported a coverage gap. */
export const MOBILE_TIMELINE_FALLBACK_CONTRACT_VERSION = 9

/**
 * Every row format a timeline can still be opened in. The cleanup deletes the
 * rows of every other format, so taking a version out of this list loses history
 * that HRC has already pruned, and reverting the change does not bring it back.
 */
const OPENABLE_CONTRACT_VERSIONS = [
  MOBILE_TIMELINE_PROJECTION_CONTRACT_VERSION,
  MOBILE_TIMELINE_INPUT_PRESENTATION_CONTRACT_VERSION,
  MOBILE_TIMELINE_FALLBACK_CONTRACT_VERSION,
] as const

export type MobileTimelineOpenableContractVersion = (typeof OPENABLE_CONTRACT_VERSIONS)[number]

export type MobileTimelineProjectionIdentity = {
  sessionRef: string
  hostSessionId: string
  generation: number
}

export type MobileTimelinePrefixState = 'unknown' | 'complete'

export type MobileTimelineAtomInput = {
  atomId: string
  logicalFrameId: string
  operation: 'append' | 'replace'
  sourceKind: 'hrc' | 'wrkq'
  sourceSeq: number
  sourceTs: string
  payload: Readonly<Record<string, unknown>>
  prefixState: MobileTimelinePrefixState
}

export type MobileTimelineAtomRecord = MobileTimelineAtomInput & {
  projectionEpoch: string
  timelineOrdinal: string
}

export type MobileTimelineProjectionRecord = MobileTimelineProjectionIdentity & {
  projectionEpoch: string
  contractVersion: number
  hrcLedgerIncarnationId: string
  wrkqLedgerIncarnationId: string
  /** Exclusive reverse scan frontier: the next older read is `< hrcBeforeSeq`. */
  hrcBeforeSeq: number
  hrcNewestSeq: number
  /** Exclusive reverse scan frontier: the next older read is `< messageBeforeSeq`. */
  messageBeforeSeq: number
  messageNewestSeq: number
  hrcExhaustedBefore: boolean
  wrkqExhaustedBefore: boolean
  /** Immutable epoch coordinate origin; exists whether or not any atom does. */
  originTimelineOrdinal: string
  minTimelineOrdinal: string | null
  maxTimelineOrdinal: string | null
  active: boolean
  resetReason?: string | undefined
  createdAt: string
  updatedAt: string
}

/**
 * Whether a route can serve this epoch's rows. The projector and the cleanup both
 * ask this, so a row is deleted only when no open, page or live read can return it.
 */
export function isOpenableTimeline<
  T extends Pick<MobileTimelineProjectionRecord, 'active' | 'contractVersion'>,
>(projection: T): projection is T & { contractVersion: MobileTimelineOpenableContractVersion } {
  return (
    projection.active &&
    (OPENABLE_CONTRACT_VERSIONS as readonly number[]).includes(projection.contractVersion)
  )
}

/** Lance, 2026-12-31: delete tool calls and their output after 30 days, keep prompts and replies. */
const TOOL_CONTENT_MS = 30 * 24 * 60 * 60 * 1000
export const EMPTIED_TOOL_FRAME = 'emptied-tool'
/** The rows the 30-day rule covers. The index on `source_ts` has the same condition. */
export const TOOL_ROWS_SQL = `source_kind = 'hrc' AND logical_frame_id GLOB 'tool:*'`

export function toolContentCutoff(now: number): string {
  return new Date(now - TOOL_CONTENT_MS).toISOString()
}

/** Whether only the place of a tool row is left. Such a row is never served. */
export function isEmptiedToolRow(atom: Pick<MobileTimelineAtomInput, 'logicalFrameId'>): boolean {
  return atom.logicalFrameId === EMPTIED_TOOL_FRAME
}

/**
 * The same row with no trace of the call or its output. It keeps the row's place,
 * so ordinals stay contiguous and cursors stay valid. `input_ack` is a frame kind
 * every phone build reads and draws nothing for, so an ACP without this rule can
 * still serve the row.
 */
export function emptyToolRow(atom: MobileTimelineAtomInput): MobileTimelineAtomInput {
  const frame = (atom.payload['frame'] ?? {}) as Record<string, unknown>
  return {
    ...atom,
    logicalFrameId: EMPTIED_TOOL_FRAME,
    prefixState: 'unknown',
    payload: {
      frame: {
        frameId: frame['frameId'],
        frameSeq: 0,
        lastHrcSeq: atom.sourceSeq,
        sessionRef: frame['sessionRef'],
        mode: frame['mode'],
        frameKind: 'input_ack',
        sourceEvents: [],
        blocks: [],
        actions: [],
        ts: atom.sourceTs,
      },
    },
  }
}

/** Applies the 30-day rule to a row on its way into the cache, so HRC cannot refill it. */
export function withoutExpiredToolContent(
  atom: MobileTimelineAtomInput,
  now = Date.now()
): MobileTimelineAtomInput {
  return atom.sourceKind === 'hrc' &&
    atom.logicalFrameId.startsWith('tool:') &&
    atom.sourceTs < toolContentCutoff(now)
    ? emptyToolRow(atom)
    : atom
}

export type MobileTimelinePageReceiptKey = {
  projectionEpoch: string
  requestDigest: string
  requestedLimit: number
  responseContractVersion: number
}

export type MobileTimelinePageReceipt = MobileTimelinePageReceiptKey & {
  boundaryTimelineOrdinal: string
  atomIds: string[]
  timelineOrdinals: string[]
  olderCursor: string | null
  hasMoreBefore: boolean
  highWaterHrcSeq: number
  highWaterMessageSeq: number
  resetReason: string | null
  createdAt: string
}

export class MobileTimelineOrdinalExhaustedError extends Error {
  readonly code = 'projection_reset'

  constructor() {
    super('mobile timeline ordinal exhausted the signed 64-bit range')
    this.name = 'MobileTimelineOrdinalExhaustedError'
  }
}

export class MobileTimelineProjectionCorruptError extends Error {
  readonly code = 'projection_reset'

  constructor(message: string) {
    super(message)
    this.name = 'MobileTimelineProjectionCorruptError'
  }
}

export function ordinal(value: string): bigint {
  if (!/^-?(0|[1-9]\d*)$/.test(value)) {
    throw new MobileTimelineProjectionCorruptError(`invalid timeline ordinal: ${value}`)
  }
  return checkedOrdinal(BigInt(value))
}

export function checkedAdd(value: bigint, delta: bigint): bigint {
  return checkedOrdinal(value + delta)
}

function checkedOrdinal(next: bigint): bigint {
  if (next < MIN_SIGNED_64 || next > MAX_SIGNED_64) {
    throw new MobileTimelineOrdinalExhaustedError()
  }
  return next
}
