import { createHash } from 'node:crypto'

import { type RepoContext, shortId } from './shared.js'

export const WIDGET_MAX_HTML_BYTES = 1024 * 1024
export const WIDGET_MAX_STATE_BYTES = 1024 * 1024
export const WIDGET_MAX_SEND_BYTES = 64 * 1024
export const WIDGET_MAX_VERSIONS = 20
export const WIDGET_MAX_ERRORS = 20
export const WIDGET_MAX_EDITS = 50
export const WIDGET_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export type WidgetFit = 'auto' | 'scroll' | 'scale'
export type WidgetDevice = 'ios' | 'mac' | 'unknown'
export type WidgetErrorKind = 'error' | 'rejection' | 'console'
export type WidgetSendState = 'pending' | 'resolved' | 'failed' | 'unknown'

export type MobileWidgetTarget = {
  scopeRef?: string | undefined
  sessionRef?: string | undefined
  command?: string | undefined
  params?: Record<string, unknown> | undefined
}

export type MobileWidgetStateOp = {
  op: 'set' | 'delete'
  path: string[]
  value?: unknown
}

export type MobileWidgetEdit = {
  old: string
  new: string
}

export type MobileWidgetVersionMeta = {
  version: number
  title: string
  at: string
  bytes: number
}

export type MobileWidgetErrorRecord = {
  id: number
  revision: number
  device: WidgetDevice
  kind: WidgetErrorKind
  message: string
  line: number | null
  column: number | null
  stack: string | null
  at: string
}

export type MobileWidgetSendRecord = {
  idempotencyKey: string
  widgetId: string
  pageRevision: number
  payloadHash: string
  payload: unknown
  envelopeText: string
  targetSessionRef: string
  state: WidgetSendState
  receipt: Record<string, unknown> | null
  error: string | null
  createdAt: string
  updatedAt: string
}

export type MobileWidgetSummary = {
  widgetId: string
  title: string
  fit: WidgetFit
  revision: number
  stateRevision: number
  bytes: number
  target: MobileWidgetTarget | null
  targetSessionRef: string | null
  seatScopeRef: string | null
  threadId: string | null
  errorCount: number
  archived: boolean
  createdAt: string
  updatedAt: string
}

export type MobileWidgetSnapshot = MobileWidgetSummary & {
  html: string
  versionCount: number
  versions: MobileWidgetVersionMeta[]
  state: {
    revision: number
    value: Record<string, unknown>
  }
  errors: MobileWidgetErrorRecord[]
  lastSend: {
    idempotencyKey: string
    pageRevision: number
    payload: unknown
    targetSessionRef: string
    state: WidgetSendState
    receipt: Record<string, unknown> | null
    error: string | null
    at: string
  } | null
}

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

export type ReserveWidgetSendResult =
  | {
      kind: 'reserved'
      record: MobileWidgetSendRecord
      widgetRevision: number
      widgetTitle: string
      resolvedSessionRef: string
    }
  | {
      kind: 'replay'
      record: MobileWidgetSendRecord
    }
  | {
      kind: 'conflict'
      code: 'idempotency_conflict' | 'stale_widget_revision' | 'target_changed'
      error: string
      currentRevision?: number | undefined
      currentTarget?: string | null | undefined
    }
  | {
      kind: 'error'
      code: string
      error: string
      status: number
    }

type WidgetRow = {
  widget_id: string
  title: string
  fit: string
  revision: number
  html: string
  state_revision: number
  state_json: string
  target_json: string | null
  seat_scope_ref: string | null
  thread_id: string | null
  archived: number
  created_at: string
  updated_at: string
}

type VersionRow = {
  version: number
  title: string
  html: string
  bytes: number
  created_at: string
}

type ErrorRow = {
  id: number
  page_revision: number
  device: string
  kind: string
  message: string
  line: number | null
  column_num: number | null
  stack: string | null
  created_at: string
}

type SendRow = {
  idempotency_key: string
  widget_id: string
  page_revision: number
  payload_hash: string
  payload_json: string
  envelope_text: string
  target_session_ref: string
  state: string
  receipt_json: string | null
  error: string | null
  created_at: string
  updated_at: string
}

export class WidgetValidationError extends Error {
  readonly code: string
  readonly status: number
  readonly details?: Record<string, unknown> | undefined

  constructor(
    code: string,
    message: string,
    status = 400,
    details?: Record<string, unknown> | undefined
  ) {
    super(message)
    this.name = 'WidgetValidationError'
    this.code = code
    this.status = status
    this.details = details
  }
}

export function normalizeWidgetFit(value: unknown, fallback: WidgetFit = 'auto'): WidgetFit {
  if (value === undefined || value === null) return fallback
  if (value === 'auto' || value === 'scroll' || value === 'scale') return value
  throw new WidgetValidationError('invalid_fit', 'fit must be "auto", "scroll", or "scale"')
}

export function normalizeSessionRefString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  return trimmed.includes('/lane:') ? trimmed : `${trimmed}/lane:main`
}

export function stripLaneFromRef(raw: string): { scopeRef: string; laneRef: string } {
  const trimmed = raw.trim()
  const idx = trimmed.indexOf('/lane:')
  if (idx === -1) return { scopeRef: trimmed, laneRef: 'main' }
  const scopeRef = trimmed.slice(0, idx)
  const laneRef = trimmed.slice(idx + '/lane:'.length).trim() || 'main'
  return { scopeRef, laneRef }
}

export function resolveTargetSessionRef(
  target: MobileWidgetTarget | null,
  seatScopeRef: string | null
): string | null {
  if (target !== null) {
    const direct =
      normalizeSessionRefString(target.sessionRef) ??
      normalizeSessionRefString(target.scopeRef) ??
      (target.params !== undefined
        ? (normalizeSessionRefString(target.params['sessionRef']) ??
          normalizeSessionRefString(target.params['scopeRef']))
        : null)
    if (direct !== null) return direct
  }
  return seatScopeRef !== null ? normalizeSessionRefString(seatScopeRef) : null
}

export function normalizeWidgetTarget(value: unknown): MobileWidgetTarget | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new WidgetValidationError(
      'invalid_target',
      'target must be null or {scopeRef?, sessionRef?, command?, params?}'
    )
  }
  const obj = value as Record<string, unknown>
  const out: MobileWidgetTarget = {}
  if (typeof obj['scopeRef'] === 'string' && obj['scopeRef'].trim()) {
    out.scopeRef = obj['scopeRef'].trim()
  }
  if (typeof obj['sessionRef'] === 'string' && obj['sessionRef'].trim()) {
    out.sessionRef = obj['sessionRef'].trim()
  }
  if (typeof obj['command'] === 'string' && obj['command'].trim()) {
    out.command = obj['command'].trim()
  }
  if (obj['params'] !== undefined) {
    if (
      obj['params'] === null ||
      typeof obj['params'] !== 'object' ||
      Array.isArray(obj['params'])
    ) {
      throw new WidgetValidationError('invalid_target', 'target.params must be an object')
    }
    out.params = obj['params'] as Record<string, unknown>
  }
  if (out.scopeRef === undefined && out.sessionRef === undefined && out.command === undefined) {
    throw new WidgetValidationError(
      'invalid_target',
      'target must include scopeRef, sessionRef, or command'
    )
  }
  return out
}

export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
}

export function hashWidgetSendRequest(input: {
  value: unknown
  expectedRevision?: number | null | undefined
  expectedTarget?: string | null | undefined
}): string {
  const canonical = canonicalJson({
    value: input.value === undefined ? null : input.value,
    expectedRevision: input.expectedRevision ?? null,
    expectedTarget: input.expectedTarget ?? null,
  })
  return createHash('sha256').update(canonical).digest('hex')
}

export function formatWidgetSendEnvelope(input: {
  widgetId: string
  title: string
  revision: number
  value: unknown
}): { text: string; payloadJson: string; bytes: number } {
  let payloadJson: string
  try {
    payloadJson = JSON.stringify(input.value === undefined ? null : input.value)
  } catch (error) {
    throw new WidgetValidationError(
      'invalid_payload',
      `value is not JSON-serializable: ${String(error)}`
    )
  }
  const bytes = Buffer.byteLength(payloadJson, 'utf8')
  if (bytes > WIDGET_MAX_SEND_BYTES) {
    throw new WidgetValidationError(
      'payload_too_large',
      'widget send payload exceeds the 64 KiB limit',
      413
    )
  }
  const escAttr = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const text =
    `<widget-send instance="${escAttr(input.widgetId)}" title="${escAttr(input.title || 'Canvas')}" revision="${String(input.revision)}">\n` +
    `${payloadJson}\n</widget-send>`
  return { text, payloadJson, bytes }
}

export function applyWidgetHtmlEdits(html: string, edits: MobileWidgetEdit[]): string {
  if (!Array.isArray(edits) || edits.length === 0 || edits.length > WIDGET_MAX_EDITS) {
    throw new WidgetValidationError(
      'invalid_edits',
      `edits must be an array of 1 to ${WIDGET_MAX_EDITS} replacements`
    )
  }
  let next = html
  for (let i = 0; i < edits.length; i++) {
    const step = edits[i]
    if (
      !step ||
      typeof step.old !== 'string' ||
      typeof step.new !== 'string' ||
      step.old.length === 0
    ) {
      throw new WidgetValidationError(
        'invalid_edits',
        `edit[${i}] requires non-empty string "old" and string "new"`
      )
    }
    const first = next.indexOf(step.old)
    if (first === -1) {
      throw new WidgetValidationError('edit_not_found', `edit[${i}] target text not found`)
    }
    if (next.indexOf(step.old, first + 1) !== -1) {
      throw new WidgetValidationError(
        'edit_ambiguous',
        `edit[${i}] target text matched more than once`
      )
    }
    next = next.slice(0, first) + step.new + next.slice(first + step.old.length)
  }
  if (Buffer.byteLength(next, 'utf8') > WIDGET_MAX_HTML_BYTES) {
    throw new WidgetValidationError('html_too_large', 'html exceeds the 1 MiB limit', 413)
  }
  return next
}

export function applyWidgetStateOps(
  current: Record<string, unknown>,
  ops: MobileWidgetStateOp[]
): { value: Record<string, unknown>; encoded: string } {
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new WidgetValidationError('invalid_ops', 'ops must be a non-empty array')
  }
  const next = JSON.parse(JSON.stringify(current ?? {})) as Record<string, unknown>
  for (let i = 0; i < ops.length; i++) {
    const step = ops[i]
    if (!step || (step.op !== 'set' && step.op !== 'delete')) {
      throw new WidgetValidationError('invalid_ops', `ops[${i}].op must be "set" or "delete"`)
    }
    if (!Array.isArray(step.path) || step.path.length === 0) {
      throw new WidgetValidationError(
        'invalid_ops',
        `ops[${i}].path must be a non-empty array of string keys`
      )
    }
    let cursor: Record<string, unknown> = next
    for (let j = 0; j < step.path.length; j++) {
      const seg = step.path[j]
      if (typeof seg !== 'string' || seg.length === 0 || FORBIDDEN_KEYS.has(seg)) {
        throw new WidgetValidationError('invalid_ops', `ops[${i}].path[${j}] is invalid`)
      }
      const isLast = j === step.path.length - 1
      if (isLast) {
        if (step.op === 'delete' || step.value === undefined) {
          delete cursor[seg]
        } else {
          cursor[seg] = JSON.parse(JSON.stringify(step.value))
        }
      } else {
        const existing = cursor[seg]
        if (existing === null || typeof existing !== 'object' || Array.isArray(existing)) {
          if (step.op === 'delete') break
          cursor[seg] = {}
        }
        cursor = cursor[seg] as Record<string, unknown>
      }
    }
  }
  const encoded = JSON.stringify(next)
  if (Buffer.byteLength(encoded, 'utf8') > WIDGET_MAX_STATE_BYTES) {
    throw new WidgetValidationError('state_too_large', 'state exceeds the 1 MiB limit', 413)
  }
  return { value: next, encoded }
}

function validateHtmlBytes(html: string): number {
  const bytes = Buffer.byteLength(html, 'utf8')
  if (bytes > WIDGET_MAX_HTML_BYTES) {
    throw new WidgetValidationError('html_too_large', 'html exceeds the 1 MiB limit', 413)
  }
  return bytes
}

function validateStateObject(state: unknown): { value: Record<string, unknown>; encoded: string } {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    throw new WidgetValidationError('invalid_state', 'state must be a JSON object')
  }
  let encoded: string
  try {
    encoded = JSON.stringify(state)
  } catch (error) {
    throw new WidgetValidationError(
      'invalid_state',
      `state is not JSON-serializable: ${String(error)}`
    )
  }
  if (Buffer.byteLength(encoded, 'utf8') > WIDGET_MAX_STATE_BYTES) {
    throw new WidgetValidationError('state_too_large', 'state exceeds the 1 MiB limit', 413)
  }
  return { value: JSON.parse(encoded) as Record<string, unknown>, encoded }
}

function validateWidgetId(widgetId: string): string {
  if (!WIDGET_ID_PATTERN.test(widgetId)) {
    throw new WidgetValidationError(
      'invalid_widget_id',
      'widgetId must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$'
    )
  }
  return widgetId
}

export class MobileWidgetRepo {
  private readonly context: RepoContext

  constructor(context: RepoContext) {
    this.context = context
  }

  private get db() {
    return this.context.sqlite
  }

  private parseTarget(json: string | null): MobileWidgetTarget | null {
    if (!json) return null
    try {
      return JSON.parse(json) as MobileWidgetTarget
    } catch {
      return null
    }
  }

  private parseState(json: string): Record<string, unknown> {
    try {
      const parsed = JSON.parse(json) as unknown
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    } catch {
      return {}
    }
  }

  private countErrors(widgetId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM mobile_widget_errors WHERE widget_id = ?')
      .get(widgetId) as { count: number } | undefined
    return row?.count ?? 0
  }

  private toSummary(row: WidgetRow, errorCount?: number): MobileWidgetSummary {
    const target = this.parseTarget(row.target_json)
    return {
      widgetId: row.widget_id,
      title: row.title,
      fit: (row.fit === 'scroll' || row.fit === 'scale' ? row.fit : 'auto') as WidgetFit,
      revision: row.revision,
      stateRevision: row.state_revision,
      bytes: Buffer.byteLength(row.html, 'utf8'),
      target,
      targetSessionRef: resolveTargetSessionRef(target, row.seat_scope_ref),
      seatScopeRef: row.seat_scope_ref,
      threadId: row.thread_id,
      errorCount: errorCount ?? this.countErrors(row.widget_id),
      archived: row.archived === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  private readSendRecord(row: SendRow): MobileWidgetSendRecord {
    return {
      idempotencyKey: row.idempotency_key,
      widgetId: row.widget_id,
      pageRevision: row.page_revision,
      payloadHash: row.payload_hash,
      payload: JSON.parse(row.payload_json),
      envelopeText: row.envelope_text,
      targetSessionRef: row.target_session_ref,
      state: row.state as WidgetSendState,
      receipt: row.receipt_json ? (JSON.parse(row.receipt_json) as Record<string, unknown>) : null,
      error: row.error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  private buildSnapshot(row: WidgetRow, versionOverride?: number): MobileWidgetSnapshot {
    const versionRows = this.db
      .prepare(
        `SELECT version, title, html, bytes, created_at
         FROM mobile_widget_versions
         WHERE widget_id = ?
         ORDER BY version ASC`
      )
      .all(row.widget_id) as VersionRow[]

    let html = row.html
    let title = row.title
    let revision = row.revision
    if (versionOverride !== undefined) {
      const match = versionRows.find((v) => v.version === versionOverride)
      if (!match) {
        throw new WidgetValidationError(
          'version_not_found',
          `version ${versionOverride} not found for widget ${row.widget_id}`,
          404
        )
      }
      html = match.html
      title = match.title
      revision = match.version
    }

    const errorRows = this.db
      .prepare(
        `SELECT id, page_revision, device, kind, message, line, column_num, stack, created_at
         FROM mobile_widget_errors
         WHERE widget_id = ?
         ORDER BY id ASC`
      )
      .all(row.widget_id) as ErrorRow[]

    const errors: MobileWidgetErrorRecord[] = errorRows.map((e) => ({
      id: e.id,
      revision: e.page_revision,
      device: (e.device === 'ios' || e.device === 'mac' ? e.device : 'unknown') as WidgetDevice,
      kind: (e.kind === 'rejection' || e.kind === 'console' ? e.kind : 'error') as WidgetErrorKind,
      message: e.message,
      line: e.line,
      column: e.column_num,
      stack: e.stack,
      at: e.created_at,
    }))

    const lastSendRow = this.db
      .prepare(
        `SELECT * FROM mobile_widget_sends
         WHERE widget_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(row.widget_id) as SendRow | undefined

    const lastSend = lastSendRow
      ? (() => {
          const parsed = this.readSendRecord(lastSendRow)
          return {
            idempotencyKey: parsed.idempotencyKey,
            pageRevision: parsed.pageRevision,
            payload: parsed.payload,
            targetSessionRef: parsed.targetSessionRef,
            state: parsed.state,
            receipt: parsed.receipt,
            error: parsed.error,
            at: parsed.updatedAt,
          }
        })()
      : null

    const summary = this.toSummary(row, errors.length)
    return {
      ...summary,
      title,
      revision,
      bytes: Buffer.byteLength(html, 'utf8'),
      html,
      versionCount: versionRows.length,
      versions: versionRows.map((v) => ({
        version: v.version,
        title: v.title,
        at: v.created_at,
        bytes: v.bytes,
      })),
      state: {
        revision: row.state_revision,
        value: this.parseState(row.state_json),
      },
      errors,
      lastSend,
    }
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
    return rows.map((row) => this.toSummary(row))
  }

  get(widgetId: string, version?: number): MobileWidgetSnapshot | undefined {
    const row = this.getRow(widgetId)
    if (!row) return undefined
    return this.buildSnapshot(row, version)
  }

  createOrUpsert(input: CreateOrUpsertWidgetInput): MobileWidgetSnapshot {
    const widgetId = input.widgetId !== undefined ? validateWidgetId(input.widgetId) : shortId('w-')
    const now = new Date().toISOString()

    return this.db.transaction(() => {
      const existing = this.getRow(widgetId)
      const prevFit =
        existing && (existing.fit === 'scroll' || existing.fit === 'scale')
          ? (existing.fit as WidgetFit)
          : 'auto'
      const fit = normalizeWidgetFit(input.fit, prevFit)
      const title = input.title !== undefined ? String(input.title) : (existing?.title ?? '')
      const target =
        input.target !== undefined
          ? normalizeWidgetTarget(input.target)
          : existing
            ? this.parseTarget(existing.target_json)
            : null
      const seatScopeRef =
        input.seatScopeRef !== undefined
          ? input.seatScopeRef
            ? stripLaneFromRef(input.seatScopeRef).scopeRef
            : null
          : (existing?.seat_scope_ref ??
            (target
              ? (() => {
                  const ref = resolveTargetSessionRef(target, null)
                  return ref ? stripLaneFromRef(ref).scopeRef : null
                })()
              : null))
      const threadId =
        input.threadId !== undefined ? input.threadId || null : (existing?.thread_id ?? null)

      let revision = existing?.revision ?? 0
      let html = existing?.html ?? ''
      let wroteHtml = false
      if (input.html !== undefined) {
        html = String(input.html)
        validateHtmlBytes(html)
        revision += 1
        wroteHtml = true
      }

      let stateRevision = existing?.state_revision ?? 0
      let stateJson = existing?.state_json ?? '{}'
      if (input.state !== undefined) {
        const checked = validateStateObject(input.state)
        stateRevision += 1
        stateJson = checked.encoded
      }

      const targetJson = target ? JSON.stringify(target) : null

      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO mobile_widgets (
               widget_id, title, fit, revision, html, state_revision, state_json,
               target_json, seat_scope_ref, thread_id, archived, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
          )
          .run(
            widgetId,
            title,
            fit,
            revision,
            html,
            stateRevision,
            stateJson,
            targetJson,
            seatScopeRef,
            threadId,
            now,
            now
          )
      } else {
        this.db
          .prepare(
            `UPDATE mobile_widgets
             SET title = ?, fit = ?, revision = ?, html = ?, state_revision = ?, state_json = ?,
                 target_json = ?, seat_scope_ref = ?, thread_id = ?, archived = 0, updated_at = ?
             WHERE widget_id = ?`
          )
          .run(
            title,
            fit,
            revision,
            html,
            stateRevision,
            stateJson,
            targetJson,
            seatScopeRef,
            threadId,
            now,
            widgetId
          )
      }

      if (wroteHtml) {
        this.insertVersionAndPrune(
          widgetId,
          revision,
          title,
          html,
          Buffer.byteLength(html, 'utf8'),
          now
        )
      }

      const updated = this.requireRow(widgetId)
      return this.buildSnapshot(updated)
    })()
  }

  putHtml(widgetId: string, input: PutWidgetHtmlInput): MobileWidgetSnapshot {
    validateWidgetId(widgetId)
    const html = String(input.html)
    const bytes = validateHtmlBytes(html)
    const now = new Date().toISOString()

    return this.db.transaction(() => {
      const existing = this.getRow(widgetId)
      if (!existing) {
        throw new WidgetValidationError('widget_not_found', `widget ${widgetId} not found`, 404)
      }
      const prevFit =
        existing.fit === 'scroll' || existing.fit === 'scale' ? (existing.fit as WidgetFit) : 'auto'
      const fit = normalizeWidgetFit(input.fit, prevFit)
      const title = input.title !== undefined ? String(input.title) : existing.title
      const target =
        input.target !== undefined
          ? normalizeWidgetTarget(input.target)
          : this.parseTarget(existing.target_json)
      const seatScopeRef =
        input.target !== undefined
          ? (() => {
              const ref = resolveTargetSessionRef(target, null)
              return ref ? stripLaneFromRef(ref).scopeRef : existing.seat_scope_ref
            })()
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
      return this.buildSnapshot(this.requireRow(widgetId))
    })()
  }

  editHtml(
    widgetId: string,
    input: { edits: MobileWidgetEdit[]; title?: string | undefined }
  ): MobileWidgetSnapshot {
    validateWidgetId(widgetId)
    const now = new Date().toISOString()

    return this.db.transaction(() => {
      const existing = this.getRow(widgetId)
      if (!existing) {
        throw new WidgetValidationError('widget_not_found', `widget ${widgetId} not found`, 404)
      }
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
      return this.buildSnapshot(this.requireRow(widgetId))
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
      const existing = this.getRow(widgetId)
      if (!existing) {
        throw new WidgetValidationError('widget_not_found', `widget ${widgetId} not found`, 404)
      }
      const currentValue = this.parseState(existing.state_json)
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
      const existing = this.getRow(widgetId)
      if (!existing) {
        throw new WidgetValidationError('widget_not_found', `widget ${widgetId} not found`, 404)
      }
      const seatScopeRef =
        input.seatScopeRef !== undefined
          ? input.seatScopeRef
            ? stripLaneFromRef(input.seatScopeRef).scopeRef
            : null
          : target === null
            ? null
            : (() => {
                const ref = resolveTargetSessionRef(target, null)
                return ref ? stripLaneFromRef(ref).scopeRef : existing.seat_scope_ref
              })()
      this.db
        .prepare(
          `UPDATE mobile_widgets
           SET target_json = ?, seat_scope_ref = ?, updated_at = ?
           WHERE widget_id = ?`
        )
        .run(target ? JSON.stringify(target) : null, seatScopeRef, now, widgetId)
      return this.buildSnapshot(this.requireRow(widgetId))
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
      const existing = this.getRow(widgetId)
      if (!existing) {
        throw new WidgetValidationError('widget_not_found', `widget ${widgetId} not found`, 404)
      }
      if (input.revision !== undefined && Number(input.revision) !== existing.revision) {
        return { ignored: true as const }
      }
      const device: WidgetDevice =
        input.device === 'ios' || input.device === 'mac' ? input.device : 'unknown'
      const kind: WidgetErrorKind =
        input.kind === 'rejection' || input.kind === 'console' ? input.kind : 'error'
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

      const count = this.countErrors(widgetId)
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
    const payloadHash = hashWidgetSendRequest({
      value: input.value,
      expectedRevision: input.expectedRevision,
      expectedTarget: input.expectedTarget,
    })
    const now = new Date().toISOString()

    return this.db.transaction(() => {
      // Step A: Idempotency lookup FIRST — completely independent of subsequent widget edits.
      const existingSend = this.db
        .prepare('SELECT * FROM mobile_widget_sends WHERE idempotency_key = ?')
        .get(input.idempotencyKey) as SendRow | undefined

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
          record: this.readSendRecord(existingSend),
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

      const target = this.parseTarget(widget.target_json)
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
        const normalizedExpected =
          input.expectedTarget === null ? null : normalizeSessionRefString(input.expectedTarget)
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

      const inserted = this.db
        .prepare('SELECT * FROM mobile_widget_sends WHERE idempotency_key = ?')
        .get(input.idempotencyKey) as SendRow

      return {
        kind: 'reserved' as const,
        record: this.readSendRecord(inserted),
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
    const row = this.db
      .prepare('SELECT * FROM mobile_widget_sends WHERE idempotency_key = ?')
      .get(input.idempotencyKey) as SendRow
    return this.readSendRecord(row)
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
