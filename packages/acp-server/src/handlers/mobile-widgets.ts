import { writeLogLine } from 'acp-core'
import {
  WidgetValidationError,
  formatWidgetSendEnvelope,
  resolveTargetSessionRef,
} from 'acp-state-store'

import { SeatRestartRefusal, SeatRestartUnanswered, effectUnknown } from '../kernel-client.js'
import {
  WidgetsUnavailableError,
  isKernelConnectFailure,
  refusalStatus,
} from '../mobile-widgets/widgets-client.js'
import type { RouteContext, RouteHandler } from '../routing/route-context.js'
import { resolveHrcSeatTarget } from './mobile-seat-delivery.js'

const NO_STORE = { 'cache-control': 'no-store' }
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024
const SEND_POLL_BUDGET_MS = 18_000

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE })
}

function widgetErrorResponse(error: unknown): Response {
  if (error instanceof WidgetValidationError) {
    return json(
      {
        ok: false,
        code: error.code,
        error: error.message,
        ...(error.details ? error.details : {}),
      },
      error.status
    )
  }
  if (error instanceof WidgetsUnavailableError) {
    return json({ ok: false, code: 'unavailable', error: error.message }, 503)
  }
  if (
    error instanceof SeatRestartRefusal ||
    error instanceof SeatRestartUnanswered ||
    isKernelConnectFailure(error)
  ) {
    const refusal = refusalStatus(error)
    return json({ ok: false, code: refusal.code, error: refusal.error }, refusal.status)
  }
  const message = error instanceof Error ? error.message : String(error)
  return json({ ok: false, code: 'internal_error', error: message }, 500)
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text()
  if (Buffer.byteLength(text, 'utf8') > MAX_JSON_BODY_BYTES) {
    throw new WidgetValidationError('body_too_large', 'request body exceeds 2 MiB limit', 413)
  }
  if (!text.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new WidgetValidationError('invalid_json', 'request body must be valid JSON', 400)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new WidgetValidationError('invalid_request', 'request body must be a JSON object', 400)
  }
  return parsed as Record<string, unknown>
}

function unavailable(error: unknown): Response {
  const refusal = refusalStatus(error)
  return json({ ok: false, code: refusal.code, error: refusal.error }, refusal.status)
}

export const handleListMobileWidgets: RouteHandler = async (context) => {
  try {
    const seatScopeRef = context.url.searchParams.get('seatScopeRef')?.trim() || undefined
    const threadId = context.url.searchParams.get('threadId')?.trim() || undefined
    const includeArchived = context.url.searchParams.get('includeArchived') === '1'
    const answer = await context.deps.widgetsClient.list({
      ...(seatScopeRef ? { seatScopeRef } : {}),
      ...(threadId ? { threadId } : {}),
      includeArchived,
    })
    return json({ ok: true, epoch: answer.epoch, seq: answer.seq, widgets: answer.widgets })
  } catch (error) {
    return unavailable(error)
  }
}

export const handleCreateMobileWidget: RouteHandler = async (context) => {
  try {
    const body = await readJsonObject(context.request)
    const answer = await context.deps.widgetsClient.put({ body })
    context.deps.widgetHub.noteWrite()
    return json({ ok: true, widget: answer.widget })
  } catch (error) {
    return widgetErrorResponse(error)
  }
}

export const handleGetMobileWidget: RouteHandler = async (context) => {
  try {
    const widgetId = context.params['id'] ?? ''
    const versionParam = context.url.searchParams.get('version')
    const version =
      versionParam !== null && versionParam.trim() !== ''
        ? Number.parseInt(versionParam, 10)
        : undefined
    if (version !== undefined && !Number.isFinite(version)) {
      throw new WidgetValidationError('invalid_version', 'version must be an integer', 400)
    }
    const answer = await context.deps.widgetsClient.get(widgetId, version)
    return json({ ok: true, epoch: answer.epoch, seq: answer.seq, widget: answer.widget })
  } catch (error) {
    return unavailable(error)
  }
}

export const handlePutMobileWidgetHtml: RouteHandler = async (context) => {
  try {
    const widgetId = context.params['id'] ?? ''
    const body = await readJsonObject(context.request)
    if (typeof body['html'] !== 'string') {
      throw new WidgetValidationError('invalid_html', 'html string is required', 400)
    }
    const answer = await context.deps.widgetsClient.put({ body, widgetId, replaceHtml: true })
    context.deps.widgetHub.noteWrite()
    return json({ ok: true, widget: answer.widget })
  } catch (error) {
    return widgetErrorResponse(error)
  }
}

export const handleEditMobileWidget: RouteHandler = async (context) => {
  try {
    const widgetId = context.params['id'] ?? ''
    const body = await readJsonObject(context.request)
    const answer = await context.deps.widgetsClient.edit(widgetId, body)
    context.deps.widgetHub.noteWrite()
    return json({ ok: true, widget: answer.widget })
  } catch (error) {
    return widgetErrorResponse(error)
  }
}

export const handlePatchMobileWidgetState: RouteHandler = async (context) => {
  try {
    const widgetId = context.params['id'] ?? ''
    const body = await readJsonObject(context.request)
    const requestId = typeof body['requestId'] === 'string' ? body['requestId'] : undefined
    const answer = await context.deps.widgetsClient.state(widgetId, body)
    if (!answer.ok) {
      return json(
        {
          ok: false,
          code: answer.code,
          error: answer.error,
          widgetId,
          revision: answer.revision,
          value: answer.value,
          ...(requestId ? { requestId } : {}),
        },
        409
      )
    }
    context.deps.widgetHub.noteWrite()
    return json({
      ok: true,
      widgetId: answer.widgetId,
      revision: answer.revision,
      value: answer.value,
      ...(requestId ? { requestId } : {}),
    })
  } catch (error) {
    return widgetErrorResponse(error)
  }
}

export const handlePutMobileWidgetTarget: RouteHandler = async (context) => {
  try {
    const widgetId = context.params['id'] ?? ''
    const body = await readJsonObject(context.request)
    if (!('target' in body)) {
      throw new WidgetValidationError('invalid_target', 'target field is required', 400)
    }
    const answer = await context.deps.widgetsClient.target(widgetId, body)
    context.deps.widgetHub.noteWrite()
    return json({ ok: true, widget: answer.widget })
  } catch (error) {
    return widgetErrorResponse(error)
  }
}

export const handlePostMobileWidgetError: RouteHandler = async (context) => {
  try {
    const widgetId = context.params['id'] ?? ''
    const body = await readJsonObject(context.request)
    if (typeof body['message'] !== 'string' || !body['message'].trim()) {
      throw new WidgetValidationError('invalid_error', 'message string is required', 400)
    }
    const answer = await context.deps.widgetsClient.error(widgetId, body)
    if (!answer.ignored) context.deps.widgetHub.noteWrite()
    return json({
      ok: true,
      ignored: answer.ignored,
      ...(answer.error ? { error: answer.error } : {}),
      ...(answer.count !== undefined ? { count: answer.count } : {}),
    })
  } catch (error) {
    return widgetErrorResponse(error)
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** The idempotency key the module derives from this request body, if any. */
function sendKeyFromBody(widgetId: string, body: Record<string, unknown>): string | undefined {
  if (typeof body['idempotencyKey'] === 'string' && body['idempotencyKey'].trim()) {
    return body['idempotencyKey'].trim()
  }
  if (typeof body['requestId'] === 'string' && body['requestId']) {
    return `widget:${widgetId}:${body['requestId']}`
  }
  return undefined
}

export const handleSendMobileWidget: RouteHandler = async (context) => {
  try {
    const widgetId = context.params['id'] ?? ''
    const body = await readJsonObject(context.request)
    const requestId = typeof body['requestId'] === 'string' ? body['requestId'] : undefined
    const withRequest = requestId ? { requestId } : {}

    if (body['dryRun'] === true) {
      let widget: Awaited<ReturnType<typeof context.deps.widgetsClient.get>>['widget']
      try {
        widget = (await context.deps.widgetsClient.get(widgetId)).widget
      } catch (error) {
        const refusal = refusalStatus(error)
        if (refusal.status === 404) {
          return json(
            {
              ok: false,
              dryRun: true,
              code: 'widget_not_found',
              error: `widget ${widgetId} not found`,
            },
            404
          )
        }
        return json(
          { ok: false, dryRun: true, code: refusal.code, error: refusal.error },
          refusal.status
        )
      }
      formatWidgetSendEnvelope({
        widgetId: widget.widgetId,
        title: widget.title,
        revision: widget.revision,
        value: 'value' in body ? body['value'] : { dryRun: true },
      })
      const targetSessionRef = resolveTargetSessionRef(widget.target, widget.seatScopeRef)
      if (!targetSessionRef) {
        return json({
          ok: false,
          dryRun: true,
          code: 'no_target',
          error: 'no delivery target configured for this widget',
        })
      }
      if (!context.deps.hrcClient) {
        return json({
          ok: false,
          dryRun: true,
          code: 'hrc_unconfigured',
          error: 'HRC client not configured',
        })
      }
      const resolved = await resolveHrcSeatTarget(context.deps.hrcClient, targetSessionRef)
      if (!resolved.ok) {
        return json({ ok: false, dryRun: true, error: resolved.error })
      }
      return json({
        ok: true,
        dryRun: true,
        widgetId: widget.widgetId,
        revision: widget.revision,
        resolved: {
          scopeRef: resolved.scopeRef,
          laneRef: resolved.laneRef,
          sessionRef: resolved.sessionRef,
          hostSessionId: resolved.hostSessionId,
          generation: resolved.generation,
        },
      })
    }

    let started: Awaited<ReturnType<typeof context.deps.widgetsClient.send>>
    try {
      started = await context.deps.widgetsClient.send(widgetId, body)
    } catch (error) {
      if (isKernelConnectFailure(error)) {
        // ACP could not reach the kernel to start the send: nothing was sent.
        return json({
          ok: false,
          state: 'failed',
          error: 'kernel unreachable; send was not started',
          ...withRequest,
        })
      }
      if (effectUnknown(error)) {
        // The kernel may already have accepted the send and steered the
        // seat: never answer failed. A settled read for the request's key
        // answers instead; anything else is uncertain, as below.
        const key = sendKeyFromBody(widgetId, body)
        if (key) {
          try {
            const result = await context.deps.widgetsClient.sendResult(key)
            if (result.state !== 'pending') {
              return json({
                ok: result.state === 'resolved',
                state: result.state,
                idempotencyKey: result.idempotencyKey,
                receipt: result.receipt,
                error: result.error,
                ...withRequest,
              })
            }
          } catch {
            // The outcome stays unread: uncertain.
          }
        }
        return json({
          ok: false,
          state: 'unknown',
          ...(key ? { idempotencyKey: key } : {}),
          receipt: null,
          error: 'send outcome is uncertain',
          ...withRequest,
        })
      }
      const refusal = refusalStatus(error)
      if (refusal.status === 503) {
        return json({
          ok: false,
          state: 'failed',
          error: refusal.error,
          ...withRequest,
        })
      }
      return json(
        { ok: false, state: 'failed', code: refusal.code, error: refusal.error, ...withRequest },
        refusal.status
      )
    }

    const idempotencyKey = started.idempotencyKey ?? ''

    if (started.state === 'pending') {
      const settled = await pollSendResult(context, idempotencyKey)
      context.deps.widgetHub.noteWrite()
      if (settled.kind === 'settled') {
        const result = settled.answer
        writeLogLine({
          level: result.state === 'resolved' ? 'info' : 'warn',
          component: 'mobile-widgets',
          event: 'widget.send',
          data: {
            widgetId,
            idempotencyKey,
            state: result.state,
            ...(result.error ? { error: result.error } : {}),
          },
        })
        return json({
          ok: result.state === 'resolved',
          state: result.state,
          idempotencyKey: result.idempotencyKey,
          receipt: result.receipt,
          error: result.error,
          ...withRequest,
        })
      }
      // The outcome was lost or the budget ran out: today's uncertain answer.
      return json({
        ok: false,
        state: 'unknown',
        idempotencyKey,
        receipt: null,
        error: 'send outcome is uncertain',
        ...withRequest,
      })
    }

    // The module answered at once: a replay or a send conflict.
    context.deps.widgetHub.noteWrite()
    if (started.replayed) {
      if (started.state === 'resolved') {
        return json({
          ok: true,
          state: 'resolved',
          replayed: true,
          idempotencyKey,
          receipt: started.receipt ?? null,
          ...withRequest,
        })
      }
      if (started.state === 'failed') {
        return json({
          ok: false,
          state: 'failed',
          replayed: true,
          idempotencyKey,
          error: started.error ?? 'delivery failed',
          ...withRequest,
        })
      }
      return json({
        ok: false,
        state: started.state,
        replayed: true,
        idempotencyKey,
        error: started.error ?? 'prior delivery outcome is pending or uncertain',
        ...withRequest,
      })
    }

    if (started.code) {
      const isConflict =
        started.code === 'idempotency_conflict' ||
        started.code === 'stale_widget_revision' ||
        started.code === 'target_changed'
      const status = isConflict
        ? 409
        : started.code === 'widget_not_found'
          ? 404
          : started.code === 'no_target'
            ? 400
            : 400
      return json(
        {
          ok: false,
          state: 'failed',
          code: started.code,
          error: started.error ?? 'send failed',
          ...(started.currentRevision !== undefined
            ? { currentRevision: started.currentRevision }
            : {}),
          ...(started.currentTarget !== undefined ? { currentTarget: started.currentTarget } : {}),
          ...withRequest,
        },
        status
      )
    }

    return json({
      ok: false,
      state: started.state,
      idempotencyKey,
      error: started.error ?? 'send failed',
      ...withRequest,
    })
  } catch (error) {
    return widgetErrorResponse(error)
  }
}

async function pollSendResult(
  context: RouteContext,
  idempotencyKey: string
): Promise<
  | { kind: 'settled'; answer: Awaited<ReturnType<typeof context.deps.widgetsClient.sendResult>> }
  | { kind: 'uncertain' }
> {
  const deadline = Date.now() + SEND_POLL_BUDGET_MS
  let elapsed = 0
  for (;;) {
    try {
      const answer = await context.deps.widgetsClient.sendResult(idempotencyKey)
      if (answer.state !== 'pending') return { kind: 'settled', answer }
    } catch {
      // A connection lost while asking for the outcome is uncertain.
      return { kind: 'uncertain' }
    }
    if (Date.now() >= deadline) return { kind: 'uncertain' }
    const wait = elapsed < 1_000 ? 100 : 500
    elapsed += wait
    await sleep(wait)
  }
}

export const handleArchiveMobileWidget: RouteHandler = async (context) => {
  try {
    const widgetId = context.params['id'] ?? ''
    const answer = await context.deps.widgetsClient.archive(widgetId)
    context.deps.widgetHub.noteWrite()
    return json({ ok: true, widgetId: answer.widgetId, archived: true })
  } catch (error) {
    return widgetErrorResponse(error)
  }
}

export const handleMobileWidgetEvents: RouteHandler = async (context) => {
  try {
    const sinceParam = context.url.searchParams.get('since')
    const waitParam = context.url.searchParams.get('waitMs')
    const epochParam = context.url.searchParams.get('epoch')?.trim() || undefined
    const since =
      sinceParam !== null && sinceParam.trim() !== '' ? Number.parseInt(sinceParam, 10) : 0
    const waitMs =
      waitParam !== null && waitParam.trim() !== '' ? Number.parseInt(waitParam, 10) : 20_000
    const result = await context.deps.widgetHub.waitForEvents(
      Number.isFinite(since) ? since : 0,
      Number.isFinite(waitMs) ? waitMs : 20_000,
      context.request.signal,
      epochParam
    )
    return json({ ok: true, ...result })
  } catch (error) {
    return widgetErrorResponse(error)
  }
}

export const handleMobileWidgetStreamUpgradeRequired: RouteHandler = async () =>
  json(
    {
      ok: false,
      code: 'upgrade_required',
      error: 'Use a WebSocket upgrade for /v1/mobile/widgets/stream.',
    },
    426
  )
