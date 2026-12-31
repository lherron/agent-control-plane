export const WIDGET_MAX_HTML_BYTES = 1024 * 1024
export const WIDGET_MAX_STATE_BYTES = 1024 * 1024

export const WIDGET_MAX_EDITS = 50
export const WIDGET_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export type WidgetFit = 'auto' | 'scroll' | 'scale'

export type MobileWidgetStateOp = {
  op: 'set' | 'delete'
  path: string[]
  value?: unknown
}

export type MobileWidgetEdit = {
  old: string
  new: string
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
  validateHtmlBytes(next)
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
  validateStateBytes(encoded)
  return { value: next, encoded }
}

export function validateHtmlBytes(html: string): number {
  const bytes = Buffer.byteLength(html, 'utf8')
  if (bytes > WIDGET_MAX_HTML_BYTES) {
    throw new WidgetValidationError('html_too_large', 'html exceeds the 1 MiB limit', 413)
  }
  return bytes
}

export function encodeWidgetState(state: unknown): string {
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
  validateStateBytes(encoded)
  return encoded
}

export function validateWidgetId(widgetId: string): string {
  if (!WIDGET_ID_PATTERN.test(widgetId)) {
    throw new WidgetValidationError(
      'invalid_widget_id',
      'widgetId must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$'
    )
  }
  return widgetId
}

function validateStateBytes(encoded: string): void {
  if (Buffer.byteLength(encoded, 'utf8') > WIDGET_MAX_STATE_BYTES) {
    throw new WidgetValidationError('state_too_large', 'state exceeds the 1 MiB limit', 413)
  }
}
