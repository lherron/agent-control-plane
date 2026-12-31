import { randomUUID } from 'node:crypto'

import { writeLogLine } from 'acp-core'
import {
  type MobileWidgetEdit,
  type MobileWidgetSnapshot,
  type MobileWidgetStateOp,
  type WidgetDevice,
  type WidgetErrorKind,
  WidgetValidationError,
  formatWidgetSendEnvelope,
  normalizeSessionRefString,
  resolveTargetSessionRef,
  stripLaneFromRef,
} from 'acp-state-store'

import { boundedHrcCall, inputRefusal } from '../c2/hrc-call.js'
import type { AcpHrcClient } from '../deps.js'
import type { RouteContext, RouteHandler } from '../routing/route-context.js'

const NO_STORE = { 'cache-control': 'no-store' }
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024
const STEER_TIMEOUT_MS = 15_000

function widgetErrorResponse(error: unknown): Response {
  if (error instanceof WidgetValidationError) {
    return Response.json(
      {
        ok: false,
        code: error.code,
        error: error.message,
        ...(error.details ? error.details : {}),
      },
      { status: error.status, headers: NO_STORE }
    )
  }
  const message = error instanceof Error ? error.message : String(error)
  return Response.json(
    { ok: false, code: 'internal_error', error: message },
    { status: 500, headers: NO_STORE }
  )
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

function emitWidgetUpdated(context: RouteContext, snapshot: MobileWidgetSnapshot): void {
  const hub = context.deps.widgetHub
  const repo = hub.repo(context.deps)
  hub.publish(
    {
      type: 'widget.updated',
      widgetId: snapshot.widgetId,
      revision: snapshot.revision,
      title: snapshot.title,
      fit: snapshot.fit,
      html: snapshot.html,
      bytes: snapshot.bytes,
      updatedAt: snapshot.updatedAt,
      target: snapshot.target,
      targetSessionRef: snapshot.targetSessionRef,
      seatScopeRef: snapshot.seatScopeRef,
      threadId: snapshot.threadId,
    },
    repo.list()
  )
}

export const handleListMobileWidgets: RouteHandler = async (context) => {
  try {
    const repo = context.deps.widgetHub.repo(context.deps)
    const seatScopeRef = context.url.searchParams.get('seatScopeRef')?.trim() || undefined
    const threadId = context.url.searchParams.get('threadId')?.trim() || undefined
    const includeArchived = context.url.searchParams.get('includeArchived') === '1'
    const widgets = repo.list({ seatScopeRef, threadId, includeArchived })
    return Response.json(
      {
        ok: true,
        epoch: context.deps.widgetHub.epoch,
        seq: context.deps.widgetHub.currentSeq(),
        widgets,
      },
      { headers: NO_STORE }
    )
  } catch (error) {
    return widgetErrorResponse(error)
  }
}

export const handleCreateMobileWidget: RouteHandler = async (context) => {
  try {
    const body = await readJsonObject(context.request)
    const repo = context.deps.widgetHub.repo(context.deps)
    const snapshot = repo.createOrUpsert({
      widgetId: typeof body['widgetId'] === 'string' ? body['widgetId'] : undefined,
      title: typeof body['title'] === 'string' ? body['title'] : undefined,
      html: typeof body['html'] === 'string' ? body['html'] : undefined,
      fit: body['fit'] as 'auto' | 'scroll' | 'scale' | undefined,
      state: body['state'] as Record<string, unknown> | undefined,
      target: body['target'] as MobileWidgetSnapshot['target'] | undefined,
      seatScopeRef:
        body['seatScopeRef'] === null
          ? null
          : typeof body['seatScopeRef'] === 'string'
            ? body['seatScopeRef']
            : undefined,
      threadId:
        body['threadId'] === null
          ? null
          : typeof body['threadId'] === 'string'
            ? body['threadId']
            : undefined,
    })
    emitWidgetUpdated(context, snapshot)
    if (body['state'] !== undefined) {
      context.deps.widgetHub.publish({
        type: 'widget.state',
        widgetId: snapshot.widgetId,
        revision: snapshot.state.revision,
        value: snapshot.state.value,
      })
    }
    return Response.json({ ok: true, widget: snapshot }, { headers: NO_STORE })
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
    const repo = context.deps.widgetHub.repo(context.deps)
    const snapshot = repo.get(widgetId, version)
    if (!snapshot) {
      return Response.json(
        { ok: false, code: 'widget_not_found', error: `widget ${widgetId} not found` },
        { status: 404, headers: NO_STORE }
      )
    }
    return Response.json(
      {
        ok: true,
        epoch: context.deps.widgetHub.epoch,
        seq: context.deps.widgetHub.currentSeq(),
        widget: snapshot,
      },
      { headers: NO_STORE }
    )
  } catch (error) {
    return widgetErrorResponse(error)
  }
}

export const handlePutMobileWidgetHtml: RouteHandler = async (context) => {
  try {
    const widgetId = context.params['id'] ?? ''
    const body = await readJsonObject(context.request)
    if (typeof body['html'] !== 'string') {
      throw new WidgetValidationError('invalid_html', 'html string is required', 400)
    }
    const repo = context.deps.widgetHub.repo(context.deps)
    const snapshot = repo.putHtml(widgetId, {
      html: body['html'],
      title: typeof body['title'] === 'string' ? body['title'] : undefined,
      fit: body['fit'] as 'auto' | 'scroll' | 'scale' | undefined,
      target: 'target' in body ? (body['target'] as MobileWidgetSnapshot['target']) : undefined,
    })
    emitWidgetUpdated(context, snapshot)
    return Response.json({ ok: true, widget: snapshot }, { headers: NO_STORE })
  } catch (error) {
    return widgetErrorResponse(error)
  }
}

export const handleEditMobileWidget: RouteHandler = async (context) => {
  try {
    const widgetId = context.params['id'] ?? ''
    const body = await readJsonObject(context.request)
    const repo = context.deps.widgetHub.repo(context.deps)
    const snapshot = repo.editHtml(widgetId, {
      edits: body['edits'] as MobileWidgetEdit[],
      title: typeof body['title'] === 'string' ? body['title'] : undefined,
    })
    emitWidgetUpdated(context, snapshot)
    return Response.json({ ok: true, widget: snapshot }, { headers: NO_STORE })
  } catch (error) {
    return widgetErrorResponse(error)
  }
}

export const handlePatchMobileWidgetState: RouteHandler = async (context) => {
  try {
    const widgetId = context.params['id'] ?? ''
    const body = await readJsonObject(context.request)
    const requestId = typeof body['requestId'] === 'string' ? body['requestId'] : undefined
    const expectedRevision =
      typeof body['expectedRevision'] === 'number' && Number.isFinite(body['expectedRevision'])
        ? body['expectedRevision']
        : undefined
    const repo = context.deps.widgetHub.repo(context.deps)
    const result = repo.patchState(widgetId, {
      ops: body['ops'] as MobileWidgetStateOp[],
      expectedRevision,
    })
    if (!result.ok) {
      return Response.json(
        {
          ok: false,
          code: result.code,
          error: result.error,
          widgetId,
          revision: result.revision,
          value: result.value,
          ...(requestId ? { requestId } : {}),
        },
        { status: 409, headers: NO_STORE }
      )
    }
    context.deps.widgetHub.publish({
      type: 'widget.state',
      widgetId: result.widgetId,
      revision: result.revision,
      value: result.value,
      ...(requestId ? { requestId } : {}),
    })
    return Response.json(
      {
        ok: true,
        widgetId: result.widgetId,
        revision: result.revision,
        value: result.value,
        ...(requestId ? { requestId } : {}),
      },
      { headers: NO_STORE }
    )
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
    const repo = context.deps.widgetHub.repo(context.deps)
    const snapshot = repo.setTarget(widgetId, {
      target: body['target'] as MobileWidgetSnapshot['target'],
      seatScopeRef:
        body['seatScopeRef'] === null
          ? null
          : typeof body['seatScopeRef'] === 'string'
            ? body['seatScopeRef']
            : undefined,
    })
    emitWidgetUpdated(context, snapshot)
    return Response.json({ ok: true, widget: snapshot }, { headers: NO_STORE })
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
    const repo = context.deps.widgetHub.repo(context.deps)
    const result = repo.recordError(widgetId, {
      revision: typeof body['revision'] === 'number' ? body['revision'] : undefined,
      device: body['device'] as WidgetDevice | undefined,
      kind: body['kind'] as WidgetErrorKind | undefined,
      message: body['message'],
      line: typeof body['line'] === 'number' ? body['line'] : null,
      column: typeof body['column'] === 'number' ? body['column'] : null,
      stack: typeof body['stack'] === 'string' ? body['stack'] : null,
    })
    if (!result.ignored) {
      context.deps.widgetHub.publish({
        type: 'widget.error',
        widgetId,
        revision: result.error.revision,
        error: result.error,
      })
    }
    return Response.json({ ok: true, ...result }, { headers: NO_STORE })
  } catch (error) {
    return widgetErrorResponse(error)
  }
}

async function resolveHrcTarget(
  hrcClient: AcpHrcClient,
  sessionRef: string
): Promise<
  | {
      ok: true
      scopeRef: string
      laneRef: string
      sessionRef: string
      hostSessionId: string
      generation: number
    }
  | { ok: false; error: string }
> {
  const { scopeRef, laneRef } = stripLaneFromRef(sessionRef)
  try {
    const sessions = await boundedHrcCall(
      hrcClient.listSessions({ scopeRef, laneRef, latestGeneration: true }),
      'HRC listSessions',
      5_000
    )
    const match = sessions[0]
    if (!match) {
      return { ok: false, error: `no session found for ${scopeRef} (lane ${laneRef})` }
    }
    return {
      ok: true,
      scopeRef: match.scopeRef,
      laneRef: match.laneRef,
      sessionRef: `${match.scopeRef}/lane:${match.laneRef}`,
      hostSessionId: match.hostSessionId,
      generation: match.generation,
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

async function steerWidgetDelivery(
  hrcClient: AcpHrcClient,
  sessionRef: string,
  envelopeText: string,
  idempotencyKey: string
): Promise<{
  state: 'resolved' | 'failed' | 'unknown'
  receipt: Record<string, unknown> | null
  error: string | null
}> {
  let reply: Awaited<ReturnType<AcpHrcClient['steer']>>
  try {
    reply = await boundedHrcCall(
      hrcClient.steer({
        target: sessionRef,
        body: envelopeText,
        origin: { principalRef: 'user:lance' },
        idempotencyKey,
      }),
      'HRC widget steer',
      STEER_TIMEOUT_MS
    )
  } catch (error) {
    try {
      const refusal = inputRefusal(error)
      const detail =
        refusal.detail !== null && typeof refusal.detail === 'object'
          ? (refusal.detail as Record<string, unknown>)
          : undefined
      const reason = typeof detail?.['reason'] === 'string' ? detail['reason'] : undefined
      if (refusal.code === 'not_submitted') {
        return {
          state: 'failed',
          receipt: null,
          error: reason ?? refusal.code,
        }
      }
      return {
        state: 'failed',
        receipt: null,
        error: `${refusal.code}${reason ? `: ${reason}` : ''}`,
      }
    } catch (unknownErr) {
      return {
        state: 'unknown',
        receipt: null,
        error: unknownErr instanceof Error ? unknownErr.message : String(unknownErr),
      }
    }
  }

  const r = reply as Record<string, unknown> & {
    disposition?: { type?: string; reason?: string }
  }
  const runId =
    typeof r['runId'] === 'string' && r['runId'] !== '' ? (r['runId'] as string) : undefined
  if (runId !== undefined) {
    const receipt: Record<string, unknown> = {
      sessionRef,
      runId,
      ...(typeof r['hostSessionId'] === 'string' ? { hostSessionId: r['hostSessionId'] } : {}),
      ...(typeof r['generation'] === 'number' ? { generation: r['generation'] } : {}),
      ...(typeof r['runtimeId'] === 'string' ? { runtimeId: r['runtimeId'] } : {}),
      ...(typeof r['status'] === 'string' ? { status: r['status'] } : {}),
      ...(typeof r['effectiveDoor'] === 'string' ? { effectiveDoor: r['effectiveDoor'] } : {}),
    }
    return { state: 'resolved', receipt, error: null }
  }
  const dispositionType = r.disposition?.type
  const reason = typeof r['reason'] === 'string' ? (r['reason'] as string) : r.disposition?.reason
  if (r['admission'] === 'rejected' || dispositionType === 'rejected') {
    return { state: 'failed', receipt: null, error: reason ?? 'rejected' }
  }
  return {
    state: 'unknown',
    receipt: null,
    error: reason ?? 'steer returned without runId or explicit rejection',
  }
}

export const handleSendMobileWidget: RouteHandler = async (context) => {
  try {
    const widgetId = context.params['id'] ?? ''
    const body = await readJsonObject(context.request)
    const repo = context.deps.widgetHub.repo(context.deps)
    const requestId = typeof body['requestId'] === 'string' ? body['requestId'] : undefined
    const dryRun = body['dryRun'] === true
    const expectedRevision =
      typeof body['expectedRevision'] === 'number' && Number.isFinite(body['expectedRevision'])
        ? body['expectedRevision']
        : undefined
    const expectedTarget =
      'expectedTarget' in body
        ? body['expectedTarget'] === null
          ? null
          : typeof body['expectedTarget'] === 'string'
            ? body['expectedTarget']
            : undefined
        : undefined

    if (dryRun) {
      const widget = repo.get(widgetId)
      if (!widget) {
        return Response.json(
          {
            ok: false,
            dryRun: true,
            code: 'widget_not_found',
            error: `widget ${widgetId} not found`,
          },
          { status: 404, headers: NO_STORE }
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
        return Response.json(
          {
            ok: false,
            dryRun: true,
            code: 'no_target',
            error: 'no delivery target configured for this widget',
          },
          { headers: NO_STORE }
        )
      }
      if (!context.deps.hrcClient) {
        return Response.json(
          { ok: false, dryRun: true, code: 'hrc_unconfigured', error: 'HRC client not configured' },
          { headers: NO_STORE }
        )
      }
      const resolved = await resolveHrcTarget(context.deps.hrcClient, targetSessionRef)
      if (!resolved.ok) {
        return Response.json(
          { ok: false, dryRun: true, error: resolved.error },
          { headers: NO_STORE }
        )
      }
      return Response.json(
        {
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
        },
        { headers: NO_STORE }
      )
    }

    const idempotencyKey =
      typeof body['idempotencyKey'] === 'string' && body['idempotencyKey'].trim()
        ? body['idempotencyKey'].trim()
        : requestId
          ? `widget:${widgetId}:${requestId}`
          : `widget:${widgetId}:${randomUUID()}`

    const reservation = repo.reserveSend({
      widgetId,
      idempotencyKey,
      value: body['value'],
      expectedRevision,
      expectedTarget,
    })

    if (reservation.kind === 'error') {
      return Response.json(
        {
          ok: false,
          state: 'failed',
          code: reservation.code,
          error: reservation.error,
          ...(requestId ? { requestId } : {}),
        },
        { status: reservation.status, headers: NO_STORE }
      )
    }

    if (reservation.kind === 'conflict') {
      return Response.json(
        {
          ok: false,
          state: 'failed',
          code: reservation.code,
          error: reservation.error,
          ...(reservation.currentRevision !== undefined
            ? { currentRevision: reservation.currentRevision }
            : {}),
          ...(reservation.currentTarget !== undefined
            ? { currentTarget: reservation.currentTarget }
            : {}),
          ...(requestId ? { requestId } : {}),
        },
        { status: 409, headers: NO_STORE }
      )
    }

    if (reservation.kind === 'replay') {
      const rec = reservation.record
      if (rec.state === 'resolved') {
        return Response.json(
          {
            ok: true,
            state: 'resolved',
            replayed: true,
            idempotencyKey: rec.idempotencyKey,
            receipt: rec.receipt,
            ...(requestId ? { requestId } : {}),
          },
          { headers: NO_STORE }
        )
      }
      if (rec.state === 'failed') {
        return Response.json(
          {
            ok: false,
            state: 'failed',
            replayed: true,
            idempotencyKey: rec.idempotencyKey,
            error: rec.error ?? 'delivery failed',
            ...(requestId ? { requestId } : {}),
          },
          { headers: NO_STORE }
        )
      }
      return Response.json(
        {
          ok: false,
          state: rec.state,
          replayed: true,
          idempotencyKey: rec.idempotencyKey,
          error: rec.error ?? 'prior delivery outcome is pending or uncertain',
          ...(requestId ? { requestId } : {}),
        },
        { headers: NO_STORE }
      )
    }

    const hrcClient = context.deps.hrcClient
    let settled: {
      state: 'resolved' | 'failed' | 'unknown'
      receipt: Record<string, unknown> | null
      error: string | null
    }

    if (!hrcClient) {
      settled = { state: 'failed', receipt: null, error: 'HRC client not configured' }
    } else {
      const targetSessionRef =
        normalizeSessionRefString(reservation.resolvedSessionRef) ?? reservation.resolvedSessionRef
      settled = await steerWidgetDelivery(
        hrcClient,
        targetSessionRef,
        reservation.record.envelopeText,
        idempotencyKey
      )
    }

    const saved = repo.settleSend({
      idempotencyKey,
      state: settled.state,
      receipt: settled.receipt,
      error: settled.error,
    })

    writeLogLine({
      level: settled.state === 'resolved' ? 'info' : 'warn',
      component: 'mobile-widgets',
      event: 'widget.send',
      data: {
        widgetId,
        idempotencyKey,
        targetSessionRef: reservation.resolvedSessionRef,
        state: saved.state,
        ...(saved.error ? { error: saved.error } : {}),
      },
    })

    context.deps.widgetHub.publish({
      type: 'widget.sendResult',
      widgetId,
      ...(requestId ? { requestId } : {}),
      idempotencyKey: saved.idempotencyKey,
      ok: saved.state === 'resolved',
      state: saved.state,
      receipt: saved.receipt,
      error: saved.error,
    })

    return Response.json(
      {
        ok: saved.state === 'resolved',
        state: saved.state,
        idempotencyKey: saved.idempotencyKey,
        receipt: saved.receipt,
        error: saved.error,
        ...(requestId ? { requestId } : {}),
      },
      { headers: NO_STORE }
    )
  } catch (error) {
    return widgetErrorResponse(error)
  }
}

export const handleArchiveMobileWidget: RouteHandler = async (context) => {
  try {
    const widgetId = context.params['id'] ?? ''
    const repo = context.deps.widgetHub.repo(context.deps)
    const existed = repo.archive(widgetId)
    if (!existed) {
      return Response.json(
        { ok: false, code: 'widget_not_found', error: `widget ${widgetId} not found` },
        { status: 404, headers: NO_STORE }
      )
    }
    context.deps.widgetHub.publish({ type: 'widget.archived', widgetId }, repo.list())
    return Response.json({ ok: true, widgetId, archived: true }, { headers: NO_STORE })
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
    return Response.json({ ok: true, ...result }, { headers: NO_STORE })
  } catch (error) {
    return widgetErrorResponse(error)
  }
}

export const handleMobileWidgetStreamUpgradeRequired: RouteHandler = async () =>
  Response.json(
    {
      ok: false,
      code: 'upgrade_required',
      error: 'Use a WebSocket upgrade for /v1/mobile/widgets/stream.',
    },
    { status: 426, headers: NO_STORE }
  )
