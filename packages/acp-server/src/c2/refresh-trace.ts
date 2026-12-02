import { writeLogLine } from 'acp-core'

import { isRecord } from '../parsers/body.js'
import type { RouteHandler } from '../routing/route-context.js'

const MAX_BYTES = 2 * 1024
const MAX_INTEGER = 2_147_483_647
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isTraceUuid(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && UUID.test(value)
}

const integer = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_INTEGER
const oneOf =
  (...values: string[]) =>
  (value: unknown) =>
    typeof value === 'string' && values.includes(value)
const reason = oneOf(
  'noSnapshot',
  'readError',
  'viewChanged',
  'unreachable',
  'ownerStale',
  'expired',
  'fresh'
)
const requiredFields = {
  activationId: isTraceUuid,
  stage: oneOf('paint'),
  elapsedMs: integer,
  freshness: oneOf('fresh', 'refreshing', 'stale', 'unavailable'),
  view: oneOf('waiting', 'all'),
  answers: integer,
  enabled: integer,
  staleBanner: (value: unknown) => typeof value === 'boolean',
}
const optionalFields = {
  requestId: isTraceUuid,
  requestStartMs: integer,
  appliedMs: integer,
  reason,
  foregroundReason: reason,
  visibleMs: integer,
}

function isPaintTrace(value: unknown): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    Object.keys(value).every(
      (key) => Object.hasOwn(requiredFields, key) || Object.hasOwn(optionalFields, key)
    ) &&
    Object.entries(requiredFields).every(
      ([key, valid]) => Object.hasOwn(value, key) && valid(value[key])
    ) &&
    Object.entries(optionalFields).every(
      ([key, valid]) => !Object.hasOwn(value, key) || valid(value[key])
    )
  )
}

function invalid(status: 400 | 413): Response {
  return Response.json({ ok: false, code: 'invalid_request' }, { status })
}

export const handleC2RefreshTrace: RouteHandler = async ({ request }) => {
  const reader = request.body?.getReader()
  if (reader === undefined) return invalid(400)
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_BYTES) {
        void reader.cancel().catch(() => undefined)
        return invalid(413)
      }
      chunks.push(value)
    }
  } catch {
    return invalid(400)
  } finally {
    reader.releaseLock()
  }

  let trace: unknown
  try {
    trace = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch {
    return invalid(400)
  }
  if (!isPaintTrace(trace)) return invalid(400)
  writeLogLine({ level: 'info', component: 'acp-c2', event: 'c2.refresh_trace', data: trace })
  return Response.json({ ok: true })
}
