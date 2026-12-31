import type { SqliteDatabase } from '../sqlite.js'
import { type WidgetFit, WidgetValidationError } from './mobile-widget-content.js'
import { type SendRow, type WidgetSendState, readSendRecord } from './mobile-widget-send.js'
import { type MobileWidgetTarget, resolveTargetSessionRef } from './mobile-widget-target.js'
import { parseJsonRecord } from './shared.js'

export type WidgetDevice = 'ios' | 'mac' | 'unknown'
export type WidgetErrorKind = 'error' | 'rejection' | 'console'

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

export type WidgetRow = {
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

export function storedFit(fit: string | undefined): WidgetFit {
  return fit === 'scroll' || fit === 'scale' ? fit : 'auto'
}

export function widgetDevice(device: string | undefined): WidgetDevice {
  return device === 'ios' || device === 'mac' ? device : 'unknown'
}

export function widgetErrorKind(kind: string | undefined): WidgetErrorKind {
  return kind === 'rejection' || kind === 'console' ? kind : 'error'
}

export function parseTarget(json: string | null): MobileWidgetTarget | null {
  if (!json) return null
  try {
    return JSON.parse(json) as MobileWidgetTarget
  } catch {
    return null
  }
}

export function parseState(json: string): Record<string, unknown> {
  try {
    return parseJsonRecord(json) ?? {}
  } catch {
    return {}
  }
}

export function countErrors(db: SqliteDatabase, widgetId: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS count FROM mobile_widget_errors WHERE widget_id = ?')
    .get(widgetId) as { count: number } | undefined
  return row?.count ?? 0
}

export function toSummary(row: WidgetRow, errorCount: number): MobileWidgetSummary {
  const target = parseTarget(row.target_json)
  return {
    widgetId: row.widget_id,
    title: row.title,
    fit: storedFit(row.fit),
    revision: row.revision,
    stateRevision: row.state_revision,
    bytes: Buffer.byteLength(row.html, 'utf8'),
    target,
    targetSessionRef: resolveTargetSessionRef(target, row.seat_scope_ref),
    seatScopeRef: row.seat_scope_ref,
    threadId: row.thread_id,
    errorCount,
    archived: row.archived === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function buildSnapshot(
  db: SqliteDatabase,
  row: WidgetRow,
  versionOverride?: number
): MobileWidgetSnapshot {
  const versionRows = db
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

  const errorRows = db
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
    device: widgetDevice(e.device),
    kind: widgetErrorKind(e.kind),
    message: e.message,
    line: e.line,
    column: e.column_num,
    stack: e.stack,
    at: e.created_at,
  }))

  const lastSendRow = db
    .prepare(
      `SELECT * FROM mobile_widget_sends
       WHERE widget_id = ?
       ORDER BY updated_at DESC, rowid DESC
       LIMIT 1`
    )
    .get(row.widget_id) as SendRow | undefined

  const lastSend = lastSendRow ? readSendRecord(lastSendRow) : null

  const summary = toSummary(row, errors.length)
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
      value: parseState(row.state_json),
    },
    errors,
    lastSend: lastSend && {
      idempotencyKey: lastSend.idempotencyKey,
      pageRevision: lastSend.pageRevision,
      payload: lastSend.payload,
      targetSessionRef: lastSend.targetSessionRef,
      state: lastSend.state,
      receipt: lastSend.receipt,
      error: lastSend.error,
      at: lastSend.updatedAt,
    },
  }
}
