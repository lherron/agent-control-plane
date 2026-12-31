import {
  type MobileWidgetEdit,
  type MobileWidgetStateOp,
  type WidgetFit,
  WidgetValidationError,
  applyWidgetHtmlEdits,
  applyWidgetStateOps,
  encodeWidgetState,
  normalizeWidgetFit,
  validateHtmlBytes,
  validateWidgetId,
} from './mobile-widget-content.js'
import {
  type MobileWidgetSendRecord,
  type ReserveWidgetSendResult,
  type SendRow,
  findSend,
  formatWidgetSendEnvelope,
  hashWidgetSendRequest,
  readSendRecord,
} from './mobile-widget-send.js'
import {
  type MobileWidgetErrorRecord,
  type MobileWidgetSnapshot,
  type MobileWidgetSummary,
  type WidgetDevice,
  type WidgetErrorKind,
  type WidgetRow,
  buildSnapshot,
  countErrors,
  parseState,
  parseTarget,
  storedFit,
  toSummary,
  widgetDevice,
  widgetErrorKind,
} from './mobile-widget-snapshot.js'
import {
  type MobileWidgetTarget,
  explicitScope,
  normalizeSessionRefString,
  normalizeWidgetTarget,
  resolveTargetSessionRef,
  stripLaneFromRef,
  targetScope,
} from './mobile-widget-target.js'
import { type RepoContext, shortId } from './shared.js'

export const WIDGET_MAX_VERSIONS = 20
export const WIDGET_MAX_ERRORS = 20

export type CreateOrUpsertWidgetInput = {
  widgetId?: string | undefined
  title?: string | undefined
  html?: string | undefined
  fit?: WidgetFit | undefined
  state?: Record<string, unknown> | undefined
  target?: MobileWidgetTarget | null | undefined
  seatScopeRef?: string | null | undefined
  threadId?: string | null | undefined
}

export type PutWidgetHtmlInput = {
  html: string
  title?: string | undefined
  fit?: WidgetFit | undefined
  target?: MobileWidgetTarget | null | undefined
}

function pageMetadata(input: CreateOrUpsertWidgetInput, existing?: WidgetRow) {
  const fit = normalizeWidgetFit(input.fit, storedFit(existing?.fit))
  const title = input.title !== undefined ? String(input.title) : (existing?.title ?? '')
  const target =
    input.target !== undefined
      ? normalizeWidgetTarget(input.target)
      : parseTarget(existing?.target_json ?? null)
  return { fit, title, target }
}

export class MobileWidgetRepo {
  constructor(private readonly context: RepoContext) {}

  private get db() {
    return this.context.sqlite
  }

  private requireRow(widgetId: string): WidgetRow {
    const row = this.getRow(widgetId)
    if (!row) {
      throw new WidgetValidationError('widget_not_found', `widget ${widgetId} not found`, 404)
    }
    return row
  }

  private getRow(widgetId: string): WidgetRow | undefined {
    return this.db.prepare('SELECT * FROM mobile_widgets WHERE widget_id = ?').get(widgetId) as
      | WidgetRow
      | undefined
  }

  private insertVersionAndPrune(
    widgetId: string,
    version: number,
    title: string,
    html: string,
    bytes: number,
    now: string
  ): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO mobile_widget_versions (widget_id, version, title, html, bytes, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(widgetId, version, title, html, bytes, now)
    this.db
      .prepare(
        `DELETE FROM mobile_widget_versions
         WHERE widget_id = ?
           AND version NOT IN (
             SELECT version FROM mobile_widget_versions
             WHERE widget_id = ?
             ORDER BY version DESC
             LIMIT ?
           )`
      )
      .run(widgetId, widgetId, WIDGET_MAX_VERSIONS)
    this.db.prepare('DELETE FROM mobile_widget_errors WHERE widget_id = ?').run(widgetId)
  }

  list(filter?: {
    seatScopeRef?: string | undefined
    threadId?: string | undefined
    includeArchived?: boolean | undefined
  }): MobileWidgetSummary[] {
    const clauses: string[] = []
    const params: unknown[] = []
    if (!filter?.includeArchived) {
      clauses.push('archived = 0')
    }
    if (filter?.seatScopeRef) {
      const normalized = stripLaneFromRef(filter.seatScopeRef).scopeRef
      clauses.push('(seat_scope_ref = ? OR seat_scope_ref = ?)')
      params.push(normalized, `${normalized}/lane:main`)
    }
    if (filter?.threadId) {
      clauses.push('thread_id = ?')
      params.push(filter.threadId)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(`SELECT * FROM mobile_widgets ${where} ORDER BY updated_at DESC`)
      .all(...params) as WidgetRow[]
    return rows.map((row) => toSummary(row, countErrors(this.db, row.widget_id)))
  }

  get(widgetId: string, version?: number): MobileWidgetSnapshot | undefined {
    const row = this.getRow(widgetId)
    if (!row) return undefined
    return buildSnapshot(this.db, row, version)
  }

  createOrUpsert(input: CreateOrUpsertWidgetInput): MobileWidgetSnapshot {
    const widgetId = input.widgetId !== undefined ? validateWidgetId(input.widgetId) : shortId('w-')
    const now = new Date().toISOString()

    return this.db.transaction(() => {
      const existing = this.getRow(widgetId)
      const { fit, title, target } = pageMetadata(input, existing)
      const seatScopeRef =
        input.seatScopeRef !== undefined
          ? explicitScope(input.seatScopeRef)
          : (existing?.seat_scope_ref ?? targetScope(target))
      const threadId =
        input.threadId !== undefined ? input.threadId || null : (existing?.thread_id ?? null)

      let revision = existing?.revision ?? 0
      let html = existing?.html ?? ''
      let htmlBytes: number | undefined
      if (input.html !== undefined) {
        html = String(input.html)
        htmlBytes = validateHtmlBytes(html)
        revision += 1
      }

      let stateRevision = existing?.state_revision ?? 0
      let stateJson = existing?.state_json ?? '{}'
      if (input.state !== undefined) {
        stateJson = encodeWidgetState(input.state)
        stateRevision += 1
      }

      const fields = [
        title,
        fit,
        revision,
        html,
        stateRevision,
        stateJson,
        target ? JSON.stringify(target) : null,
        seatScopeRef,
        threadId,
      ]

      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO mobile_widgets (
               widget_id, title, fit, revision, html, state_revision, state_json,
               target_json, seat_scope_ref, thread_id, archived, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
          )
          .run(widgetId, ...fields, now, now)
      } else {
        this.db
          .prepare(
            `UPDATE mobile_widgets
             SET title = ?, fit = ?, revision = ?, html = ?, state_revision = ?, state_json = ?,
                 target_json = ?, seat_scope_ref = ?, thread_id = ?, archived = 0, updated_at = ?
             WHERE widget_id = ?`
          )
          .run(...fields, now, widgetId)
      }

      if (htmlBytes !== undefined) {
        this.insertVersionAndPrune(widgetId, revision, title, html, htmlBytes, now)
      }

      return buildSnapshot(this.db, this.requireRow(widgetId))
    })()
  }

  putHtml(widgetId: string, input: PutWidgetHtmlInput): MobileWidgetSnapshot {
    validateWidgetId(widgetId)
    const html = String(input.html)
    const bytes = validateHtmlBytes(html)
    const now = new Date().toISOString()

    return this.db.transaction(() => {
      const existing = this.requireRow(widgetId)
      const { fit, title, target } = pageMetadata(input, existing)
      const seatScopeRef =
        input.target !== undefined
          ? (targetScope(target) ?? existing.seat_scope_ref)
          : existing.seat_scope_ref
      const nextRev = existing.revision + 1

      this.db
        .prepare(
          `UPDATE mobile_widgets
           SET title = ?, fit = ?, revision = ?, html = ?, target_json = ?,
               seat_scope_ref = ?, archived = 0, updated_at = ?
           WHERE widget_id = ?`
        )
        .run(
          title,
          fit,
          nextRev,
          html,
          target ? JSON.stringify(target) : null,
          seatScopeRef,
          now,
          widgetId
        )

      this.insertVersionAndPrune(widgetId, nextRev, title, html, bytes, now)
      return buildSnapshot(this.db, this.requireRow(widgetId))
    })()
  }

  editHtml(
    widgetId: string,
    input: { edits: MobileWidgetEdit[]; title?: string | undefined }
  ): MobileWidgetSnapshot {
    validateWidgetId(widgetId)
    const now = new Date().toISOString()

    return this.db.transaction(() => {
      const existing = this.requireRow(widgetId)
      const nextHtml = applyWidgetHtmlEdits(existing.html, input.edits)
      const bytes = Buffer.byteLength(nextHtml, 'utf8')
      const title = input.title !== undefined ? String(input.title) : existing.title
      const nextRev = existing.revision + 1

      this.db
        .prepare(
          `UPDATE mobile_widgets
           SET title = ?, revision = ?, html = ?, archived = 0, updated_at = ?
           WHERE widget_id = ?`
        )
        .run(title, nextRev, nextHtml, now, widgetId)

      this.insertVersionAndPrune(widgetId, nextRev, title, nextHtml, bytes, now)
      return buildSnapshot(this.db, this.requireRow(widgetId))
    })()
  }

  patchState(
    widgetId: string,
    input: {
      ops: MobileWidgetStateOp[]
      expectedRevision?: number | undefined
    }
  ):
    | { ok: true; widgetId: string; revision: number; value: Record<string, unknown> }
    | {
        ok: false
        code: 'revision_mismatch'
        error: string
        revision: number
        value: Record<string, unknown>
      } {
    validateWidgetId(widgetId)
    const now = new Date().toISOString()

    return this.db.transaction(() => {
      const existing = this.requireRow(widgetId)
      const currentValue = parseState(existing.state_json)
      if (
        input.expectedRevision !== undefined &&
        Number(input.expectedRevision) !== existing.state_revision
      ) {
        return {
          ok: false as const,
          code: 'revision_mismatch' as const,
          error: `state revision mismatch: expected ${input.expectedRevision}, actual ${existing.state_revision}`,
          revision: existing.state_revision,
          value: currentValue,
        }
      }
      const applied = applyWidgetStateOps(currentValue, input.ops)
      const nextRev = existing.state_revision + 1
      this.db
        .prepare(
          `UPDATE mobile_widgets
           SET state_revision = ?, state_json = ?, updated_at = ?
           WHERE widget_id = ?`
        )
        .run(nextRev, applied.encoded, now, widgetId)
      return {
        ok: true as const,
        widgetId,
        revision: nextRev,
        value: applied.value,
      }
    })()
  }

  setTarget(
    widgetId: string,
    input: { target: MobileWidgetTarget | null; seatScopeRef?: string | null | undefined }
  ): MobileWidgetSnapshot {
    validateWidgetId(widgetId)
    const target = normalizeWidgetTarget(input.target)
    const now = new Date().toISOString()

    return this.db.transaction(() => {
      const existing = this.requireRow(widgetId)
      const seatScopeRef =
        input.seatScopeRef !== undefined
          ? explicitScope(input.seatScopeRef)
          : target === null
            ? null
            : (targetScope(target) ?? existing.seat_scope_ref)
      this.db
        .prepare(
          `UPDATE mobile_widgets
           SET target_json = ?, seat_scope_ref = ?, updated_at = ?
           WHERE widget_id = ?`
        )
        .run(target ? JSON.stringify(target) : null, seatScopeRef, now, widgetId)
      return buildSnapshot(this.db, this.requireRow(widgetId))
    })()
  }

  recordError(
    widgetId: string,
    input: {
      revision?: number | undefined
      device?: WidgetDevice | undefined
      kind?: WidgetErrorKind | undefined
      message: string
      line?: number | null | undefined
      column?: number | null | undefined
      stack?: string | null | undefined
    }
  ): { ignored: true } | { ignored: false; error: MobileWidgetErrorRecord; count: number } {
    validateWidgetId(widgetId)
    const now = new Date().toISOString()

    return this.db.transaction(() => {
      const existing = this.requireRow(widgetId)
      if (input.revision !== undefined && Number(input.revision) !== existing.revision) {
        return { ignored: true as const }
      }
      const device = widgetDevice(input.device)
      const kind = widgetErrorKind(input.kind)
      const message = String(input.message || 'Unknown error').slice(0, 512)
      const line = typeof input.line === 'number' && Number.isFinite(input.line) ? input.line : null
      const column =
        typeof input.column === 'number' && Number.isFinite(input.column) ? input.column : null
      const stack = input.stack ? String(input.stack).slice(0, 1024) : null

      const info = this.db
        .prepare(
          `INSERT INTO mobile_widget_errors (
             widget_id, page_revision, device, kind, message, line, column_num, stack, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(widgetId, existing.revision, device, kind, message, line, column, stack, now)

      this.db
        .prepare(
          `DELETE FROM mobile_widget_errors
           WHERE widget_id = ?
             AND id NOT IN (
               SELECT id FROM mobile_widget_errors
               WHERE widget_id = ?
               ORDER BY id DESC
               LIMIT ?
             )`
        )
        .run(widgetId, widgetId, WIDGET_MAX_ERRORS)

      const count = countErrors(this.db, widgetId)
      return {
        ignored: false as const,
        count,
        error: {
          id: Number(info.lastInsertRowid),
          revision: existing.revision,
          device,
          kind,
          message,
          line,
          column,
          stack,
          at: now,
        },
      }
    })()
  }

  /**
   * Step A (idempotency lookup FIRST on request-scoped hash) + Step B (stale revision & retarget fence
   * for NEW sends only) executed atomically in a single SQLite transaction.
   */
  reserveSend(input: {
    widgetId: string
    idempotencyKey: string
    value: unknown
    expectedRevision?: number | undefined
    expectedTarget?: string | null | undefined
  }): ReserveWidgetSendResult {
    validateWidgetId(input.widgetId)
    const payloadHash = hashWidgetSendRequest(input)
    const now = new Date().toISOString()

    return this.db.transaction(() => {
      // Step A: Idempotency lookup FIRST — completely independent of subsequent widget edits.
      const existingSend = findSend(this.db, input.idempotencyKey)

      if (existingSend !== undefined) {
        if (
          existingSend.widget_id !== input.widgetId ||
          existingSend.payload_hash !== payloadHash
        ) {
          return {
            kind: 'conflict' as const,
            code: 'idempotency_conflict' as const,
            error: 'idempotencyKey already used with a different payload or widget',
          }
        }
        return {
          kind: 'replay' as const,
          record: readSendRecord(existingSend),
        }
      }

      const widget = this.getRow(input.widgetId)
      if (!widget) {
        return {
          kind: 'error' as const,
          code: 'widget_not_found',
          error: `widget ${input.widgetId} not found`,
          status: 404,
        }
      }

      const target = parseTarget(widget.target_json)
      const resolvedSessionRef = resolveTargetSessionRef(target, widget.seat_scope_ref)

      // Step B: Stale-page & retarget fence (NEW sends only).
      if (
        input.expectedRevision !== undefined &&
        Number(input.expectedRevision) !== widget.revision
      ) {
        return {
          kind: 'conflict' as const,
          code: 'stale_widget_revision' as const,
          currentRevision: widget.revision,
          currentTarget: resolvedSessionRef,
          error: `widget updated to revision ${widget.revision}; review the updated widget before sending`,
        }
      }
      if (input.expectedTarget !== undefined) {
        const normalizedExpected = normalizeSessionRefString(input.expectedTarget)
        if (normalizedExpected !== resolvedSessionRef) {
          return {
            kind: 'conflict' as const,
            code: 'target_changed' as const,
            currentRevision: widget.revision,
            currentTarget: resolvedSessionRef,
            error: 'widget target changed; review before sending',
          }
        }
      }

      if (!resolvedSessionRef) {
        return {
          kind: 'error' as const,
          code: 'no_target',
          error: 'no delivery target configured for this widget',
          status: 400,
        }
      }

      const formatted = formatWidgetSendEnvelope({
        widgetId: widget.widget_id,
        title: widget.title,
        revision: widget.revision,
        value: input.value,
      })

      this.db
        .prepare(
          `INSERT INTO mobile_widget_sends (
             idempotency_key, widget_id, page_revision, payload_hash, payload_json,
             envelope_text, target_session_ref, state, receipt_json, error, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?)`
        )
        .run(
          input.idempotencyKey,
          widget.widget_id,
          widget.revision,
          payloadHash,
          formatted.payloadJson,
          formatted.text,
          resolvedSessionRef,
          now,
          now
        )

      const inserted = findSend(this.db, input.idempotencyKey) as SendRow

      return {
        kind: 'reserved' as const,
        record: readSendRecord(inserted),
        widgetRevision: widget.revision,
        widgetTitle: widget.title,
        resolvedSessionRef,
      }
    })()
  }

  settleSend(input: {
    idempotencyKey: string
    state: 'resolved' | 'failed' | 'unknown'
    receipt?: Record<string, unknown> | null | undefined
    error?: string | null | undefined
  }): MobileWidgetSendRecord {
    const now = new Date().toISOString()
    this.db
      .prepare(
        `UPDATE mobile_widget_sends
         SET state = ?, receipt_json = ?, error = ?, updated_at = ?
         WHERE idempotency_key = ?`
      )
      .run(
        input.state,
        input.receipt ? JSON.stringify(input.receipt) : null,
        input.error ?? null,
        now,
        input.idempotencyKey
      )
    const row = findSend(this.db, input.idempotencyKey) as SendRow
    return readSendRecord(row)
  }

  archive(widgetId: string): boolean {
    validateWidgetId(widgetId)
    const now = new Date().toISOString()
    const info = this.db
      .prepare('UPDATE mobile_widgets SET archived = 1, updated_at = ? WHERE widget_id = ?')
      .run(now, widgetId)
    return info.changes > 0
  }
}
