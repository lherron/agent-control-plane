import { createHash } from 'node:crypto'

import type { SqliteDatabase } from '../sqlite.js'
import { WidgetValidationError } from './mobile-widget-content.js'

export const WIDGET_MAX_SEND_BYTES = 64 * 1024

export type WidgetSendState = 'pending' | 'resolved' | 'failed' | 'unknown'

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

export type SendRow = {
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

export function findSend(db: SqliteDatabase, key: string): SendRow | undefined {
  return db.prepare('SELECT * FROM mobile_widget_sends WHERE idempotency_key = ?').get(key) as
    | SendRow
    | undefined
}

export function readSendRecord(row: SendRow): MobileWidgetSendRecord {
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
