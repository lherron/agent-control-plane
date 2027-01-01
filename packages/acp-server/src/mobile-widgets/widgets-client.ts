import type { MobileWidgetSnapshot, MobileWidgetSummary } from 'acp-state-store'

import { SeatRestartRefusal, SeatRestartUnanswered, kernelCall } from '../kernel-client.js'

export type WidgetChange = {
  seq: number
  type: string
  widgetId: string
  revision?: number
  stateRevision?: number
  errorId?: number
  idempotencyKey?: string
  state?: string
  ok?: boolean
  requestId?: string
}

export type WidgetsListAnswer = {
  ok: true
  epoch: string
  seq: number
  widgets: MobileWidgetSummary[]
}
export type WidgetsGetAnswer = {
  ok: true
  epoch: string
  seq: number
  widget: MobileWidgetSnapshot
}
export type WidgetsChangesAnswer = {
  ok: true
  epoch: string
  seq: number
  reset: boolean
  changes: WidgetChange[]
}
export type WidgetsWriteAnswer = {
  ok: true
  epoch: string
  seq: number
  widget: MobileWidgetSnapshot
}
export type WidgetsStateAnswer =
  | {
      ok: true
      epoch: string
      seq: number
      widgetId: string
      revision: number
      value: Record<string, unknown>
      requestId?: string
    }
  | {
      ok: false
      epoch: string
      seq: number
      code: string
      error: string
      widgetId: string
      revision: number
      value: Record<string, unknown>
      requestId?: string
    }
export type WidgetsErrorAnswer = {
  ok: true
  epoch: string
  seq: number
  ignored: boolean
  error?: MobileWidgetSnapshot['errors'][number]
  count?: number
}
export type WidgetsArchiveAnswer = {
  ok: true
  epoch: string
  seq: number
  widgetId: string
  archived: true
}
export type WidgetsSendAnswer = {
  ok: boolean
  epoch: string
  seq: number
  state: string
  idempotencyKey?: string
  replayed?: boolean
  receipt?: Record<string, unknown> | null
  error?: string | null
  code?: string
  currentRevision?: number
  currentTarget?: string | null
  requestId?: string
}
export type WidgetsSendResultAnswer = {
  ok: boolean
  epoch: string
  seq: number
  state: string
  idempotencyKey: string
  widgetId: string
  receipt: Record<string, unknown> | null
  error: string | null
}

/** The kernel or its widgets module cannot answer right now. */
export class WidgetsUnavailableError extends Error {
  constructor(message = 'widgets module unavailable') {
    super(message)
    this.name = 'WidgetsUnavailableError'
  }
}

/** True when the kernel could not be reached at all, so nothing was written. */
export function isKernelConnectFailure(error: unknown): boolean {
  return (
    error instanceof Error &&
    !(error instanceof SeatRestartRefusal) &&
    !(error instanceof SeatRestartUnanswered)
  )
}

export function widgetsUnavailable(error: unknown): WidgetsUnavailableError {
  if (error instanceof WidgetsUnavailableError) return error
  const message = error instanceof Error ? error.message : String(error)
  return new WidgetsUnavailableError(
    message ? `widgets module unavailable: ${message}` : 'widgets module unavailable'
  )
}

/**
 * Map a failed module call to the phone-visible refusal: the module carries
 * ACP's HTTP status in `details.status`; anything without one (kernel down,
 * module down, unanswered) is a readable 503.
 */
export function refusalStatus(error: unknown): { status: number; code: string; error: string } {
  if (error instanceof SeatRestartRefusal) {
    const status = error.detail['status']
    if (typeof status === 'number' && status >= 400 && status < 600) {
      return { status, code: error.code, error: error.message }
    }
    return {
      status: 503,
      code: 'unavailable',
      error: `widgets module unavailable: ${error.message}`,
    }
  }
  const unavailable = widgetsUnavailable(error)
  return { status: 503, code: 'unavailable', error: unavailable.message }
}

export interface WidgetsClient {
  list(args: {
    seatScopeRef?: string
    threadId?: string
    includeArchived?: boolean
  }): Promise<WidgetsListAnswer>
  get(widgetId: string, version?: number): Promise<WidgetsGetAnswer>
  changes(epoch?: string, since?: number): Promise<WidgetsChangesAnswer>
  put(args: {
    body: Record<string, unknown>
    widgetId?: string
    replaceHtml?: boolean
  }): Promise<WidgetsWriteAnswer>
  edit(widgetId: string, body: Record<string, unknown>): Promise<WidgetsWriteAnswer>
  state(widgetId: string, body: Record<string, unknown>): Promise<WidgetsStateAnswer>
  target(widgetId: string, body: Record<string, unknown>): Promise<WidgetsWriteAnswer>
  error(widgetId: string, body: Record<string, unknown>): Promise<WidgetsErrorAnswer>
  archive(widgetId: string): Promise<WidgetsArchiveAnswer>
  send(widgetId: string, body: Record<string, unknown>): Promise<WidgetsSendAnswer>
  sendResult(idempotencyKey: string): Promise<WidgetsSendResultAnswer>
  /** The loggia project's `widgets/changes/current` record, or null when unread. */
  readChangesRecord(): Promise<{ epoch: string; seq: number } | null>
}

const READ_MS = 10_000
const CHANGES_MS = 5_000

async function call<T>(op: string, args: Record<string, unknown>, timeoutMs = READ_MS): Promise<T> {
  return (await kernelCall(op, args, timeoutMs)) as T
}

let loggiaProjectId: string | null = null

async function resolveLoggiaProjectId(): Promise<string | null> {
  if (loggiaProjectId) return loggiaProjectId
  const result = (await kernelCall(
    'graph.query',
    { graph: 'praesidium', type: 'project' },
    CHANGES_MS
  )) as { rows?: Array<{ payload?: Record<string, unknown> }> } | null
  for (const row of result?.rows ?? []) {
    const payload = row.payload ?? {}
    if (payload['slug'] === 'loggia' && typeof payload['id'] === 'string') {
      loggiaProjectId = payload['id']
      return loggiaProjectId
    }
  }
  return null
}

export const kernelWidgetsClient: WidgetsClient = {
  list: (args) =>
    call('widgets.list', {
      ...(args.seatScopeRef ? { seatScopeRef: args.seatScopeRef } : {}),
      ...(args.threadId ? { threadId: args.threadId } : {}),
      includeArchived: args.includeArchived ?? false,
    }),
  get: (widgetId, version) =>
    call('widgets.get', { widgetId, ...(version !== undefined ? { version } : {}) }),
  changes: (epoch, since) =>
    call('widgets.changes', { ...(epoch ? { epoch } : {}), since: since ?? 0 }, CHANGES_MS),
  put: (args) =>
    call('widgets.put', {
      body: args.body,
      ...(args.widgetId !== undefined ? { widgetId: args.widgetId } : {}),
      ...(args.replaceHtml ? { replaceHtml: true } : {}),
    }),
  edit: (widgetId, body) => call('widgets.edit', { widgetId, body }),
  state: (widgetId, body) => call('widgets.state', { widgetId, body }),
  target: (widgetId, body) => call('widgets.target', { widgetId, body }),
  error: (widgetId, body) => call('widgets.error', { widgetId, body }),
  archive: (widgetId) => call('widgets.archive', { widgetId }),
  send: (widgetId, body) => call('widgets.send', { widgetId, body }),
  sendResult: (idempotencyKey) => call('widgets.sendResult', { idempotencyKey }, CHANGES_MS),
  async readChangesRecord() {
    try {
      const subject = await resolveLoggiaProjectId()
      if (!subject) return null
      const result = (await kernelCall(
        'ext.get',
        { subject, ns: 'widgets', kind: 'changes', id: 'current' },
        CHANGES_MS
      )) as { result?: { ext?: { body?: unknown } }; ext?: { body?: unknown } } | null
      const body = result?.result?.ext?.body ?? result?.ext?.body
      const parsed =
        typeof body === 'string'
          ? (JSON.parse(body) as Record<string, unknown>)
          : (body as Record<string, unknown> | undefined)
      if (parsed && typeof parsed['epoch'] === 'string' && typeof parsed['seq'] === 'number') {
        return { epoch: parsed['epoch'], seq: parsed['seq'] }
      }
      return null
    } catch {
      return null
    }
  },
}
