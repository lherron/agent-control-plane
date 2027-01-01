import {
  EMPTIED_TOOL_FRAME,
  type MobileTimelineAtomRecord,
  type MobileTimelinePageReceipt,
  type MobileTimelinePrefixState,
  MobileTimelineProjectionCorruptError,
  type MobileTimelineProjectionRecord,
} from './mobile-timeline-contract.js'

export type ProjectionRow = {
  projection_epoch: string
  session_ref: string
  host_session_id: string
  generation: number
  contract_version: number
  hrc_ledger_incarnation_id: string
  wrkq_ledger_incarnation_id: string
  hrc_before_seq: number
  hrc_newest_seq: number
  message_before_seq: number
  message_newest_seq: number
  hrc_exhausted_before: number
  wrkq_exhausted_before: number
  origin_timeline_ordinal: string
  min_timeline_ordinal: string | null
  max_timeline_ordinal: string | null
  active: number
  reset_reason: string | null
  created_at: string
  updated_at: string
}

export type AtomRow = {
  projection_epoch: string
  atom_id: string
  timeline_ordinal: string
  logical_frame_id: string
  operation: 'append' | 'replace'
  source_kind: 'hrc' | 'wrkq'
  source_seq: number
  source_ts: string
  payload_json: string
  prefix_state: MobileTimelinePrefixState
}

export type ReceiptRow = {
  projection_epoch: string
  request_digest: string
  requested_limit: number
  response_contract_version: number
  boundary_timeline_ordinal: string
  atom_ids_json: string
  timeline_ordinals_json: string
  older_cursor: string | null
  has_more_before: number
  high_water_hrc_seq: number
  high_water_message_seq: number
  reset_reason: string | null
  created_at: string
}

export const PROJECTION_COLUMNS = `*, CAST(origin_timeline_ordinal AS TEXT) AS origin_timeline_ordinal,
                              CAST(min_timeline_ordinal AS TEXT) AS min_timeline_ordinal,
                              CAST(max_timeline_ordinal AS TEXT) AS max_timeline_ordinal`

/**
 * The phone joins neighbouring replies of one run and drops repeated text. A reply
 * that followed a tool row therefore gets its own frame id once that row is emptied.
 */
const SERVED_FRAME_ID = `CASE WHEN logical_frame_id GLOB 'assistant:*' AND EXISTS (
    SELECT 1 FROM mobile_timeline_atoms AS previous
     WHERE previous.projection_epoch = mobile_timeline_atoms.projection_epoch
       AND previous.timeline_ordinal = mobile_timeline_atoms.timeline_ordinal - 1
       AND previous.logical_frame_id = '${EMPTIED_TOOL_FRAME}'
  ) THEN logical_frame_id || ':' || timeline_ordinal ELSE logical_frame_id END`

export const ATOM_COLUMNS = `projection_epoch, atom_id, CAST(timeline_ordinal AS TEXT) AS timeline_ordinal,
                      ${SERVED_FRAME_ID} AS logical_frame_id, operation, source_kind, source_seq, source_ts,
                      payload_json, prefix_state`

export function projectionFromRow(row: ProjectionRow): MobileTimelineProjectionRecord {
  return {
    projectionEpoch: row.projection_epoch,
    sessionRef: row.session_ref,
    hostSessionId: row.host_session_id,
    generation: row.generation,
    contractVersion: row.contract_version,
    hrcLedgerIncarnationId: row.hrc_ledger_incarnation_id,
    wrkqLedgerIncarnationId: row.wrkq_ledger_incarnation_id,
    hrcBeforeSeq: row.hrc_before_seq,
    hrcNewestSeq: row.hrc_newest_seq,
    messageBeforeSeq: row.message_before_seq,
    messageNewestSeq: row.message_newest_seq,
    hrcExhaustedBefore: row.hrc_exhausted_before === 1,
    wrkqExhaustedBefore: row.wrkq_exhausted_before === 1,
    originTimelineOrdinal: row.origin_timeline_ordinal,
    minTimelineOrdinal: row.min_timeline_ordinal,
    maxTimelineOrdinal: row.max_timeline_ordinal,
    active: row.active === 1,
    ...(row.reset_reason !== null ? { resetReason: row.reset_reason } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function atomFromRow(row: AtomRow): MobileTimelineAtomRecord {
  const payload = JSON.parse(row.payload_json) as unknown
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new MobileTimelineProjectionCorruptError(`atom ${row.atom_id} payload is not an object`)
  }
  return {
    projectionEpoch: row.projection_epoch,
    atomId: row.atom_id,
    timelineOrdinal: row.timeline_ordinal,
    logicalFrameId: row.logical_frame_id,
    operation: row.operation,
    sourceKind: row.source_kind,
    sourceSeq: row.source_seq,
    sourceTs: row.source_ts,
    payload: payload as Readonly<Record<string, unknown>>,
    prefixState: row.prefix_state,
  }
}

function stringList(value: string, label: string): string[] {
  const parsed = JSON.parse(value) as unknown
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new MobileTimelineProjectionCorruptError(`page receipt ${label} is not a string list`)
  }
  return parsed as string[]
}

export function receiptFromRow(row: ReceiptRow): MobileTimelinePageReceipt {
  return {
    projectionEpoch: row.projection_epoch,
    requestDigest: row.request_digest,
    requestedLimit: row.requested_limit,
    responseContractVersion: row.response_contract_version,
    boundaryTimelineOrdinal: row.boundary_timeline_ordinal,
    atomIds: stringList(row.atom_ids_json, 'atom ids'),
    timelineOrdinals: stringList(row.timeline_ordinals_json, 'timeline ordinals'),
    olderCursor: row.older_cursor,
    hasMoreBefore: row.has_more_before === 1,
    highWaterHrcSeq: row.high_water_hrc_seq,
    highWaterMessageSeq: row.high_water_message_seq,
    resetReason: row.reset_reason,
    createdAt: row.created_at,
  }
}
