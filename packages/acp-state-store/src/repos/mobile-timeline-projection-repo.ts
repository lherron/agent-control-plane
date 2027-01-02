import type { RepoContext } from './shared.js'
import { shortId } from './shared.js'

import {
  EMPTIED_TOOL_FRAME,
  MOBILE_TIMELINE_PROJECTION_CONTRACT_VERSION,
  type MobileTimelineAtomInput,
  type MobileTimelineAtomRecord,
  type MobileTimelineOpenableContractVersion,
  type MobileTimelinePageReceipt,
  type MobileTimelinePageReceiptKey,
  MobileTimelineProjectionCorruptError,
  type MobileTimelineProjectionIdentity,
  type MobileTimelineProjectionRecord,
  TOOL_ROWS_SQL,
  checkedAdd,
  emptyToolRow,
  isEmptiedToolRow,
  isOpenableTimeline,
  ordinal,
  toolContentCutoff,
} from './mobile-timeline-contract.js'
import {
  ATOM_COLUMNS,
  type AtomRow,
  PROJECTION_COLUMNS,
  type ProjectionRow,
  type ReceiptRow,
  atomFromRow,
  projectionFromRow,
  receiptFromRow,
} from './mobile-timeline-rows.js'

type Candidate = { rowid: number; bytes: number }

// Always process at least one row, even if it alone exceeds the byte budget.
function boundedBatch(candidates: Candidate[], maxBytes: number) {
  let bytes = 0
  for (const [index, candidate] of candidates.entries()) {
    bytes += candidate.bytes
    if (index > 0 && bytes > maxBytes) return candidates.slice(0, index)
  }
  return candidates
}

export class MobileTimelineProjectionRepo {
  constructor(private readonly context: RepoContext) {}

  getActive(
    identity: MobileTimelineProjectionIdentity
  ): MobileTimelineProjectionRecord | undefined {
    const row = this.context.sqlite
      .prepare(
        `SELECT ${PROJECTION_COLUMNS}
           FROM mobile_timeline_projection_epochs
          WHERE session_ref = ? AND host_session_id = ? AND generation = ? AND active = 1`
      )
      .get(identity.sessionRef, identity.hostSessionId, identity.generation) as
      | ProjectionRow
      | undefined
    return this.checkedProjection(row)
  }

  getEpoch(projectionEpoch: string): MobileTimelineProjectionRecord | undefined {
    const row = this.context.sqlite
      .prepare(
        `SELECT ${PROJECTION_COLUMNS}
           FROM mobile_timeline_projection_epochs WHERE projection_epoch = ?`
      )
      .get(projectionEpoch) as ProjectionRow | undefined
    return this.checkedProjection(row)
  }

  replaceEpoch(input: {
    identity: MobileTimelineProjectionIdentity
    contractVersion?: MobileTimelineOpenableContractVersion | undefined
    hrcLedgerIncarnationId: string
    wrkqLedgerIncarnationId: string
    hrcBeforeSeq: number
    hrcNewestSeq: number
    messageBeforeSeq: number
    messageNewestSeq: number
    hrcExhaustedBefore: boolean
    wrkqExhaustedBefore: boolean
    resetReason?: string | undefined
    originTimelineOrdinal?: string | undefined
    atoms: MobileTimelineAtomInput[]
  }): { projection: MobileTimelineProjectionRecord; atoms: MobileTimelineAtomRecord[] } {
    return this.context.sqlite.transaction(() => {
      const origin = ordinal(input.originTimelineOrdinal ?? '0')
      const end =
        input.atoms.length === 0 ? undefined : checkedAdd(origin, BigInt(input.atoms.length - 1))
      const now = new Date().toISOString()
      const epoch = shortId('tlp_')
      this.context.sqlite
        .prepare(
          `UPDATE mobile_timeline_projection_epochs SET active = 0, updated_at = ?
            WHERE session_ref = ? AND host_session_id = ? AND generation = ? AND active = 1`
        )
        .run(
          now,
          input.identity.sessionRef,
          input.identity.hostSessionId,
          input.identity.generation
        )
      // Page receipts retire with their epoch: a retired epoch can never be the
      // active epoch a cursor fences against, so its receipts are unreachable.
      this.context.sqlite
        .prepare(
          `DELETE FROM mobile_timeline_page_receipts
            WHERE projection_epoch IN (
              SELECT projection_epoch FROM mobile_timeline_projection_epochs
               WHERE session_ref = ? AND host_session_id = ? AND generation = ? AND active = 0
            )`
        )
        .run(input.identity.sessionRef, input.identity.hostSessionId, input.identity.generation)
      this.context.sqlite
        .prepare(
          `INSERT INTO mobile_timeline_projection_epochs (
             projection_epoch, session_ref, host_session_id, generation, contract_version,
             hrc_ledger_incarnation_id, wrkq_ledger_incarnation_id,
             hrc_before_seq, hrc_newest_seq, message_before_seq, message_newest_seq,
             hrc_exhausted_before, wrkq_exhausted_before,
             origin_timeline_ordinal, min_timeline_ordinal, max_timeline_ordinal,
             active, reset_reason, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
        )
        .run(
          epoch,
          input.identity.sessionRef,
          input.identity.hostSessionId,
          input.identity.generation,
          input.contractVersion ?? MOBILE_TIMELINE_PROJECTION_CONTRACT_VERSION,
          input.hrcLedgerIncarnationId,
          input.wrkqLedgerIncarnationId,
          input.hrcBeforeSeq,
          input.hrcNewestSeq,
          input.messageBeforeSeq,
          input.messageNewestSeq,
          input.hrcExhaustedBefore ? 1 : 0,
          input.wrkqExhaustedBefore ? 1 : 0,
          origin,
          end === undefined ? null : origin,
          end ?? null,
          input.resetReason ?? null,
          now,
          now
        )
      input.atoms.forEach((item, index) =>
        this.insertAtom(epoch, checkedAdd(origin, BigInt(index)), item)
      )
      return {
        projection: this.requireEpoch(epoch),
        atoms: this.listNewest(epoch, input.atoms.length),
      }
    })()
  }

  appendAtoms(input: {
    projectionEpoch: string
    atoms: MobileTimelineAtomInput[]
    hrcNewestSeq: number
    messageNewestSeq: number
  }): { projection: MobileTimelineProjectionRecord; inserted: MobileTimelineAtomRecord[] } {
    return this.context.sqlite.transaction(() => {
      const projection = this.requireActiveEpoch(input.projectionEpoch)
      const fresh = this.freshAtoms(input.projectionEpoch, input.atoms)
      const start =
        projection.maxTimelineOrdinal === null
          ? ordinal(projection.originTimelineOrdinal)
          : checkedAdd(ordinal(projection.maxTimelineOrdinal), 1n)
      fresh.forEach((item, index) =>
        this.insertAtom(input.projectionEpoch, checkedAdd(start, BigInt(index)), item)
      )
      const max =
        fresh.length === 0
          ? projection.maxTimelineOrdinal
          : checkedAdd(start, BigInt(fresh.length - 1)).toString()
      const min = projection.minTimelineOrdinal ?? (fresh.length === 0 ? null : start.toString())
      this.context.sqlite
        .prepare(
          `UPDATE mobile_timeline_projection_epochs
            SET hrc_newest_seq = ?, message_newest_seq = ?,
                min_timeline_ordinal = ?, max_timeline_ordinal = ?, updated_at = ?
          WHERE projection_epoch = ? AND active = 1`
        )
        .run(
          input.hrcNewestSeq,
          input.messageNewestSeq,
          min === null ? null : BigInt(min),
          max === null ? null : BigInt(max),
          new Date().toISOString(),
          input.projectionEpoch
        )
      return this.readInsertion(input.projectionEpoch, fresh)
    })()
  }

  /**
   * Commits one bounded older scan. Frontiers advance even when the scan
   * projected no atom, so a batch of non-projecting raw rows still makes
   * durable reverse progress.
   */
  prependAtoms(input: {
    projectionEpoch: string
    atoms: MobileTimelineAtomInput[]
    hrcBeforeSeq: number
    messageBeforeSeq: number
    hrcExhaustedBefore: boolean
    wrkqExhaustedBefore: boolean
  }): { projection: MobileTimelineProjectionRecord; inserted: MobileTimelineAtomRecord[] } {
    return this.context.sqlite.transaction(() => {
      const projection = this.requireActiveEpoch(input.projectionEpoch)
      const fresh = this.freshAtoms(input.projectionEpoch, input.atoms)
      const end = checkedAdd(
        ordinal(projection.minTimelineOrdinal ?? projection.originTimelineOrdinal),
        -1n
      )
      const start = fresh.length === 0 ? end : checkedAdd(end, -BigInt(fresh.length - 1))
      fresh.forEach((item, index) =>
        this.insertAtom(input.projectionEpoch, checkedAdd(start, BigInt(index)), item)
      )
      const min = fresh.length === 0 ? projection.minTimelineOrdinal : start.toString()
      const max = projection.maxTimelineOrdinal ?? (fresh.length === 0 ? null : end.toString())
      this.context.sqlite
        .prepare(
          `UPDATE mobile_timeline_projection_epochs
              SET hrc_before_seq = ?, message_before_seq = ?,
                  hrc_exhausted_before = ?, wrkq_exhausted_before = ?,
                  min_timeline_ordinal = ?, max_timeline_ordinal = ?, updated_at = ?
            WHERE projection_epoch = ? AND active = 1`
        )
        .run(
          input.hrcBeforeSeq,
          input.messageBeforeSeq,
          input.hrcExhaustedBefore ? 1 : 0,
          input.wrkqExhaustedBefore ? 1 : 0,
          min === null ? null : BigInt(min),
          max === null ? null : BigInt(max),
          new Date().toISOString(),
          input.projectionEpoch
        )
      return this.readInsertion(input.projectionEpoch, fresh)
    })()
  }

  hasCollaborationAtomAtOrAfter(projectionEpoch: string, timestamp: string): boolean {
    const second = new Date(Math.floor(Date.parse(timestamp) / 1_000) * 1_000).toISOString()
    return (
      this.context.sqlite
        .prepare(
          `SELECT 1 FROM mobile_timeline_atoms
          WHERE projection_epoch = ? AND source_kind = 'wrkq'
            AND julianday(source_ts) >=
              julianday(CASE WHEN source_ts GLOB '*:[0-9][0-9]Z' THEN ? ELSE ? END)
          LIMIT 1`
        )
        .get(projectionEpoch, second, timestamp) != null
    )
  }

  /** The newest rows that still have content. */
  listNewest(projectionEpoch: string, limit: number): MobileTimelineAtomRecord[] {
    if (limit <= 0) return []
    return this.visiblePage(projectionEpoch, limit)
  }

  /** The nearest rows before an ordinal that still have content. */
  listBefore(
    projectionEpoch: string,
    beforeOrdinal: string,
    limit: number
  ): MobileTimelineAtomRecord[] {
    if (limit <= 0) return []
    return this.visiblePage(projectionEpoch, limit, [ordinal(beforeOrdinal)])
  }

  private visiblePage(
    projectionEpoch: string,
    limit: number,
    bound: [] | [bigint] = []
  ): MobileTimelineAtomRecord[] {
    const rows = this.context.sqlite
      .prepare(
        `SELECT * FROM (
           SELECT ${ATOM_COLUMNS}
             FROM mobile_timeline_atoms
            WHERE projection_epoch = ? ${bound.length ? 'AND timeline_ordinal < ?' : ''}
              AND mobile_timeline_atoms.logical_frame_id <> '${EMPTIED_TOOL_FRAME}'
            ORDER BY mobile_timeline_atoms.timeline_ordinal DESC LIMIT ?
         ) ORDER BY CAST(timeline_ordinal AS INTEGER) ASC`
      )
      .all(projectionEpoch, ...bound, limit) as AtomRow[]
    return rows.map(atomFromRow)
  }

  /** One session's row by its HRC number. */
  findHrcAtom(
    identity: MobileTimelineProjectionIdentity,
    hrcSeq: number
  ): MobileTimelineAtomRecord | undefined {
    const active = this.getActive(identity)
    if (active === undefined) return undefined
    const atomId = `hrc:${active.hrcLedgerIncarnationId}:${hrcSeq}`
    return this.atomsByIds(active.projectionEpoch, [atomId])[0]
  }

  /** The nearest rows before an ordinal that are not tool rows, oldest first. */
  listBeforeWithoutTools(
    projectionEpoch: string,
    beforeOrdinal: string,
    limit: number
  ): MobileTimelineAtomRecord[] {
    const rows = this.context.sqlite
      .prepare(
        `SELECT ${ATOM_COLUMNS} FROM mobile_timeline_atoms
          WHERE projection_epoch = ? AND timeline_ordinal < ? AND NOT (${TOOL_ROWS_SQL})
            AND mobile_timeline_atoms.logical_frame_id <> '${EMPTIED_TOOL_FRAME}'
          ORDER BY mobile_timeline_atoms.timeline_ordinal DESC LIMIT ?`
      )
      .all(projectionEpoch, ordinal(beforeOrdinal), limit) as AtomRow[]
    return rows.map(atomFromRow).reverse()
  }

  /** Reads one forward batch under the active epoch without scanning its historical prefix. */
  readForwardAtoms(
    projectionEpoch: string,
    afterOrdinal: string | null,
    throughOrdinal: string | undefined,
    limit: number
  ): { atoms: MobileTimelineAtomRecord[]; throughOrdinal: string | null } | undefined {
    return this.context.sqlite.transaction(() => {
      const bounds = this.context.sqlite
        .prepare(
          `SELECT CAST(origin_timeline_ordinal AS TEXT) AS origin,
                  CAST(max_timeline_ordinal AS TEXT) AS latest
             FROM mobile_timeline_projection_epochs WHERE projection_epoch = ? AND active = 1`
        )
        .get(projectionEpoch) as { origin: string; latest: string | null } | undefined
      if (bounds === undefined) return undefined
      const through = throughOrdinal ?? bounds.latest
      if (through === null) return { atoms: [], throughOrdinal: null }
      const origin = ordinal(bounds.origin)
      const after = afterOrdinal === null ? origin : ordinal(afterOrdinal) + 1n
      const start = after < origin ? origin : after
      const upper = ordinal(through)
      if (start > upper) return { atoms: [], throughOrdinal: through }
      const rows = this.context.sqlite
        .prepare(
          `SELECT ${ATOM_COLUMNS} FROM mobile_timeline_atoms
            WHERE projection_epoch = ? AND timeline_ordinal BETWEEN ? AND ?
            ORDER BY mobile_timeline_atoms.timeline_ordinal ASC LIMIT ?`
        )
        .all(projectionEpoch, start, upper, limit) as AtomRow[]
      const count = upper - start + 1n
      if (
        rows.length !== Number(count < BigInt(limit) ? count : BigInt(limit)) ||
        rows.some((row, index) => ordinal(row.timeline_ordinal) !== start + BigInt(index))
      ) {
        throw new MobileTimelineProjectionCorruptError(
          `projection ${projectionEpoch} has a non-contiguous forward atom range`
        )
      }
      return { atoms: rows.map(atomFromRow), throughOrdinal: through }
    })()
  }

  /** Replays a committed atom list in the exact order a page receipt recorded. */
  listByAtomIds(projectionEpoch: string, atomIds: string[]): MobileTimelineAtomRecord[] {
    if (atomIds.length === 0) return []
    const byId = new Map(
      this.atomsByIds(projectionEpoch, atomIds).map((item) => [item.atomId, item])
    )
    return atomIds.map((atomId) => {
      const record = byId.get(atomId)
      if (record === undefined) {
        throw new MobileTimelineProjectionCorruptError(
          `page receipt references missing atom ${atomId} in epoch ${projectionEpoch}`
        )
      }
      return record
    })
  }

  hasOrdinal(projectionEpoch: string, timelineOrdinal: string): boolean {
    const value = ordinal(timelineOrdinal)
    const row = this.context.sqlite
      .prepare(
        `SELECT 1 AS present FROM mobile_timeline_atoms
          WHERE projection_epoch = ? AND timeline_ordinal = ? LIMIT 1`
      )
      .get(projectionEpoch, value) as { present: number } | undefined
    return row?.present === 1
  }

  getPageReceipt(key: MobileTimelinePageReceiptKey): MobileTimelinePageReceipt | undefined {
    const row = this.context.sqlite
      .prepare(
        `SELECT *, CAST(boundary_timeline_ordinal AS TEXT) AS boundary_timeline_ordinal
           FROM mobile_timeline_page_receipts
          WHERE projection_epoch = ? AND request_digest = ?
            AND requested_limit = ? AND response_contract_version = ?`
      )
      .get(
        key.projectionEpoch,
        key.requestDigest,
        key.requestedLimit,
        key.responseContractVersion
      ) as ReceiptRow | undefined
    return row === undefined ? undefined : receiptFromRow(row)
  }

  /**
   * Persists a page receipt before the response is returned. The first writer
   * for a request identity wins; a concurrent duplicate reads back the stored
   * receipt instead of overwriting it.
   */
  putPageReceipt(input: Omit<MobileTimelinePageReceipt, 'createdAt'>): MobileTimelinePageReceipt {
    return this.context.sqlite.transaction(() => {
      this.requireActiveEpoch(input.projectionEpoch)
      if (input.atomIds.length > input.requestedLimit) {
        throw new MobileTimelineProjectionCorruptError(
          `page receipt records ${input.atomIds.length} atoms above its ${input.requestedLimit} limit`
        )
      }
      if (input.atomIds.length !== input.timelineOrdinals.length) {
        throw new MobileTimelineProjectionCorruptError(
          'page receipt atom ids and timeline ordinals disagree in length'
        )
      }
      this.context.sqlite
        .prepare(
          `INSERT INTO mobile_timeline_page_receipts (
             projection_epoch, request_digest, requested_limit, response_contract_version,
             boundary_timeline_ordinal, atom_ids_json, timeline_ordinals_json,
             older_cursor, has_more_before, high_water_hrc_seq, high_water_message_seq,
             reset_reason, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (projection_epoch, request_digest, requested_limit, response_contract_version)
           DO NOTHING`
        )
        .run(
          input.projectionEpoch,
          input.requestDigest,
          input.requestedLimit,
          input.responseContractVersion,
          ordinal(input.boundaryTimelineOrdinal),
          JSON.stringify(input.atomIds),
          JSON.stringify(input.timelineOrdinals),
          input.olderCursor,
          input.hasMoreBefore ? 1 : 0,
          input.highWaterHrcSeq,
          input.highWaterMessageSeq,
          input.resetReason,
          new Date().toISOString()
        )
      const stored = this.getPageReceipt(input)
      if (stored === undefined) {
        throw new MobileTimelineProjectionCorruptError('page receipt did not persist')
      }
      return stored
    })()
  }

  /** Epochs whose rows no route can serve, oldest first. */
  listUnopenableEpochs(): string[] {
    const rows = this.context.sqlite
      .prepare(
        `SELECT projection_epoch, contract_version, active
           FROM mobile_timeline_projection_epochs ORDER BY rowid`
      )
      .all() as Array<Pick<ProjectionRow, 'projection_epoch' | 'contract_version' | 'active'>>
    return rows
      .filter(
        (row) =>
          !isOpenableTimeline({ active: row.active === 1, contractVersion: row.contract_version })
      )
      .map((row) => row.projection_epoch)
  }

  /**
   * Deletes one batch of rows of an epoch no route can serve, and the epoch itself
   * once it is empty. An openable epoch is left alone. A batch takes at least one
   * row, whatever its size.
   */
  deleteUnopenable(
    projectionEpoch: string,
    limit: { maxRows: number; maxBytes: number }
  ): { rows: number; finished: boolean } {
    return this.context.sqlite.transaction(() => {
      const epoch = this.context.sqlite
        .prepare(
          `SELECT contract_version, active
             FROM mobile_timeline_projection_epochs WHERE projection_epoch = ?`
        )
        .get(projectionEpoch) as Pick<ProjectionRow, 'contract_version' | 'active'> | undefined
      if (
        epoch == null ||
        isOpenableTimeline({ active: epoch.active === 1, contractVersion: epoch.contract_version })
      ) {
        return { rows: 0, finished: true }
      }
      // Retire it before its rows go, so an open never finds a half-deleted active epoch.
      if (epoch.active === 1) {
        this.context.sqlite
          .prepare(
            `UPDATE mobile_timeline_projection_epochs SET active = 0, updated_at = ?
              WHERE projection_epoch = ?`
          )
          .run(new Date().toISOString(), projectionEpoch)
      }
      const candidates = this.context.sqlite
        .prepare(
          `SELECT rowid, octet_length(payload_json) AS bytes
             FROM mobile_timeline_atoms WHERE projection_epoch = ? LIMIT ?`
        )
        .all(projectionEpoch, limit.maxRows) as Candidate[]
      const remove = this.context.sqlite.prepare(
        'DELETE FROM mobile_timeline_atoms WHERE rowid = ?'
      )
      const batch = boundedBatch(candidates, limit.maxBytes)
      const rows = batch.length
      for (const candidate of batch) {
        remove.run(candidate.rowid)
      }
      if (rows < candidates.length || rows === limit.maxRows) return { rows, finished: false }
      for (const table of ['mobile_timeline_page_receipts', 'mobile_timeline_projection_epochs']) {
        this.context.sqlite
          .prepare(`DELETE FROM ${table} WHERE projection_epoch = ?`)
          .run(projectionEpoch)
      }
      return { rows, finished: true }
    })()
  }

  /**
   * Empties one batch of tool rows that passed 30 days, oldest first. Page receipts
   * of those timelines go too, so an older page is read again without the rows.
   */
  emptyExpiredToolRows(
    limit: { maxRows: number; maxBytes: number },
    now = Date.now()
  ): { rows: number; finished: boolean } {
    return this.context.sqlite.transaction(() => {
      const candidates = this.context.sqlite
        .prepare(
          `SELECT rowid, octet_length(payload_json) AS bytes
             FROM mobile_timeline_atoms
            WHERE ${TOOL_ROWS_SQL} AND source_ts < ? ORDER BY source_ts LIMIT ?`
        )
        .all(toolContentCutoff(now), limit.maxRows) as Candidate[]
      const read = this.context.sqlite.prepare(
        `SELECT ${ATOM_COLUMNS} FROM mobile_timeline_atoms WHERE rowid = ?`
      )
      const remove = this.context.sqlite.prepare(
        'DELETE FROM mobile_timeline_atoms WHERE rowid = ?'
      )
      const epochs = new Set<string>()
      const batch = boundedBatch(candidates, limit.maxBytes)
      const rows = batch.length
      for (const candidate of batch) {
        const atom = atomFromRow(read.get(candidate.rowid) as AtomRow)
        // Written again at the end of the table: shrunk in place, it would leave its
        // page mostly empty, and SQLite fills no such page with new rows.
        remove.run(candidate.rowid)
        this.insertAtom(atom.projectionEpoch, ordinal(atom.timelineOrdinal), emptyToolRow(atom))
        epochs.add(atom.projectionEpoch)
      }
      for (const epoch of epochs) {
        this.context.sqlite
          .prepare('DELETE FROM mobile_timeline_page_receipts WHERE projection_epoch = ?')
          .run(epoch)
      }
      return { rows, finished: rows === candidates.length && rows < limit.maxRows }
    })()
  }

  private checkedProjection(
    row: ProjectionRow | undefined
  ): MobileTimelineProjectionRecord | undefined {
    if (row === undefined) return undefined
    const projection = projectionFromRow(row)
    this.assertContiguousOrdinals(projection)
    return projection
  }

  private assertContiguousOrdinals(projection: MobileTimelineProjectionRecord): void {
    const row = this.context.sqlite
      .prepare(
        `SELECT COUNT(*) AS atom_count,
                CAST(MIN(timeline_ordinal) AS TEXT) AS min_ordinal,
                CAST(MAX(timeline_ordinal) AS TEXT) AS max_ordinal
           FROM mobile_timeline_atoms WHERE projection_epoch = ?`
      )
      .get(projection.projectionEpoch) as {
      atom_count: number
      min_ordinal: string | null
      max_ordinal: string | null
    }
    if (row.atom_count === 0) {
      if (projection.minTimelineOrdinal === null && projection.maxTimelineOrdinal === null) return
      throw new MobileTimelineProjectionCorruptError(
        `projection ${projection.projectionEpoch} has bounds without atoms`
      )
    }
    if (
      row.min_ordinal === null ||
      row.max_ordinal === null ||
      row.min_ordinal !== projection.minTimelineOrdinal ||
      row.max_ordinal !== projection.maxTimelineOrdinal ||
      BigInt(row.atom_count) !== ordinal(row.max_ordinal) - ordinal(row.min_ordinal) + 1n
    ) {
      throw new MobileTimelineProjectionCorruptError(
        `projection ${projection.projectionEpoch} has a non-contiguous atom ordinal range`
      )
    }
  }

  private requireEpoch(epoch: string): MobileTimelineProjectionRecord {
    const projection = this.getEpoch(epoch)
    if (projection === undefined) {
      throw new MobileTimelineProjectionCorruptError(`unknown projection epoch: ${epoch}`)
    }
    return projection
  }

  private requireActiveEpoch(epoch: string): MobileTimelineProjectionRecord {
    const projection = this.requireEpoch(epoch)
    if (!projection.active) {
      throw new MobileTimelineProjectionCorruptError(`retired projection epoch: ${epoch}`)
    }
    return projection
  }

  private readInsertion(epoch: string, fresh: MobileTimelineAtomInput[]) {
    return {
      projection: this.requireEpoch(epoch),
      inserted: this.atomsByIds(
        epoch,
        fresh.map((item) => item.atomId)
      ),
    }
  }

  private freshAtoms(epoch: string, atoms: MobileTimelineAtomInput[]): MobileTimelineAtomInput[] {
    const seen = new Set<string>()
    return atoms.filter((item) => {
      if (seen.has(item.atomId)) return false
      seen.add(item.atomId)
      const row = this.context.sqlite
        .prepare(
          `SELECT logical_frame_id, operation, source_kind, source_seq, source_ts,
                  payload_json, prefix_state
             FROM mobile_timeline_atoms WHERE projection_epoch = ? AND atom_id = ?`
        )
        .get(epoch, item.atomId) as
        | Omit<AtomRow, 'projection_epoch' | 'atom_id' | 'timeline_ordinal'>
        | undefined
      if (row === undefined) return true
      // Its tool content may have expired on either side since the row was stored.
      const emptied = isEmptiedToolRow({ logicalFrameId: row.logical_frame_id })
      if (emptied || isEmptiedToolRow(item)) return false
      const same =
        row.logical_frame_id === item.logicalFrameId &&
        row.operation === item.operation &&
        row.source_kind === item.sourceKind &&
        row.source_seq === item.sourceSeq &&
        row.source_ts === item.sourceTs &&
        row.payload_json === JSON.stringify(item.payload) &&
        row.prefix_state === item.prefixState
      if (!same) {
        throw new MobileTimelineProjectionCorruptError(
          `source identity ${item.atomId} changed immutable projected content`
        )
      }
      return false
    })
  }

  private insertAtom(epoch: string, value: bigint, atom: MobileTimelineAtomInput): void {
    this.context.sqlite
      .prepare(
        `INSERT INTO mobile_timeline_atoms (
           projection_epoch, atom_id, timeline_ordinal, logical_frame_id, operation,
           source_kind, source_seq, source_ts, payload_json, prefix_state
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        epoch,
        atom.atomId,
        value,
        atom.logicalFrameId,
        atom.operation,
        atom.sourceKind,
        atom.sourceSeq,
        atom.sourceTs,
        JSON.stringify(atom.payload),
        atom.prefixState
      )
  }

  private atomsByIds(epoch: string, ids: string[]): MobileTimelineAtomRecord[] {
    if (ids.length === 0) return []
    const wanted = new Set(ids)
    return this.context.sqlite
      .prepare(
        `SELECT ${ATOM_COLUMNS}
           FROM mobile_timeline_atoms
          WHERE projection_epoch = ?
          ORDER BY mobile_timeline_atoms.timeline_ordinal ASC`
      )
      .all(epoch)
      .map((row) => atomFromRow(row as AtomRow))
      .filter((item) => wanted.has(item.atomId))
  }
}
