import {
  HrcDomainError,
  HrcErrorCode,
  type HrcFence,
  type HrcRuntimeSnapshot,
  type HrcSessionRecord,
  type SessionPageItem,
  parseFence,
  splitSessionRef,
} from 'hrc-core'
import type { AcpHrcClient } from '../deps.js'
import { badRequest, json } from '../http.js'
import {
  INPUT_UNCERTAIN,
  MOBILE_IMAGE_INPUT,
  type MobileImageInputStore,
  type MobileInputFailure,
  type MobileInputOutcome,
  type StoredMobileInput,
  THOUGHT_UPLOAD_SCOPE_PREFIX,
} from '../mobile-image-input-store.js'
import {
  isRecord,
  parseJsonBody,
  requireRecord,
  requireTrimmedStringField,
} from '../parsers/body.js'
import type { RouteHandler } from '../routing/route-context.js'
import { federatedSessionReadFromStatus, requireHrcClient } from './mobile-hrc.js'
import {
  INPUT_UNAVAILABLE,
  findMobileTimelineIdentity,
  inputError,
  mobileQueueKey,
  queueUncertainOutcome,
  reconcileMobileQueueInput,
} from './mobile-input-outcomes.js'
import {
  isMobileDesktopRuntime,
  latestRuntimeForSession,
  sessionRef,
  supportsMobileImageInput,
  supportsMobileQueueInput,
} from './mobile-session-projection.js'

export const REMOTE_CONTROL_UNAVAILABLE_MESSAGE =
  'Remote timeline, history, literal input, and interrupt are unavailable in mobile federation Phase 1.'

export function isRemoteProjectionSource(value: unknown): boolean {
  return value === 'remote_runtime_projection'
}

const FEDERATED_READ_CACHE_MS = 30_000

const federatedReadCache = new WeakMap<object, { value: boolean; at: number }>()

export async function federatedSessionReadDeclared(hrcClient: AcpHrcClient): Promise<boolean> {
  const cached = federatedReadCache.get(hrcClient)
  if (cached !== undefined && Date.now() - cached.at < FEDERATED_READ_CACHE_MS) return cached.value
  if (typeof hrcClient.getStatus !== 'function') return false
  try {
    const value = federatedSessionReadFromStatus(
      await hrcClient.getStatus({ includeSessions: false })
    )
    federatedReadCache.set(hrcClient, { value, at: Date.now() })
    return value
  } catch {
    // An unanswerable status is not a declaration; do not remember it.
    return false
  }
}

/** HRC refusals that say "the home could not answer now", which a client retries. */
export function sessionHomeRefusal(error: unknown): { code: string; message: string } | undefined {
  if (error instanceof HrcDomainError && error.code.startsWith('session_home_')) {
    return { code: error.code, message: error.message }
  }
  return undefined
}

export function remoteControlUnavailable(clientInputId?: string): Response {
  return json(
    {
      ok: false,
      ...(clientInputId !== undefined ? { clientInputId } : {}),
      code: 'remote_control_unavailable',
      message: REMOTE_CONTROL_UNAVAILABLE_MESSAGE,
    },
    422
  )
}

/**
 * Look up a session on the LOCAL hrc node by hostSessionId, plus its latest
 * runtime. Returns undefined when this node does not own the session — callers
 * decide whether that is a 400, a 404, or a routing signal.
 */
export async function findLocalMobileSessionByHostSessionId(
  hrcClient: AcpHrcClient,
  hostSessionId: string
): Promise<
  | {
      record: HrcSessionRecord
      runtime?: HrcRuntimeSnapshot | undefined
    }
  | undefined
> {
  // HRC's by-host read uses the local session store and includes retained
  // generations, independent of the dashboard's inventory recency window.
  let record: HrcSessionRecord
  try {
    record = await hrcClient.getSession(hostSessionId)
  } catch (error) {
    if (error instanceof HrcDomainError && error.code === HrcErrorCode.UNKNOWN_HOST_SESSION) {
      return undefined
    }
    throw error
  }
  const runtimes = await hrcClient.listRuntimes({ hostSessionId })
  return { record, runtime: latestRuntimeForSession(record, runtimes) }
}

async function resolveMobileSessionByHostSessionId(
  hrcClient: AcpHrcClient,
  hostSessionId: string
): Promise<{
  record: HrcSessionRecord
  runtime?: HrcRuntimeSnapshot | undefined
}> {
  const resolved = await findLocalMobileSessionByHostSessionId(hrcClient, hostSessionId)
  if (resolved === undefined) {
    badRequest(`session not found: ${hostSessionId}`, { hostSessionId })
  }
  return resolved
}

/** The home's own facts about a seat; an older home may not name its node. */
export type RemoteSessionItem = Omit<SessionPageItem, 'nodeId'> & { nodeId?: string | undefined }

export type MobileReadSession = {
  record: HrcSessionRecord
  runtime?: HrcRuntimeSnapshot | undefined
} & (
  | { remote: false }
  /** Answered by the scope's home through HRC's federated read, not this node. */
  | { remote: true; item: RemoteSessionItem }
)

/** HRC answers `home` on the single-session get; the pinned hrc-core type lacks it. */
function homeNodeId(session: object): string | undefined {
  const home = (session as { home?: unknown }).home
  const nodeId = isRecord(home) ? home['nodeId'] : undefined
  return typeof nodeId === 'string' && nodeId.length > 0 ? nodeId : undefined
}

/**
 * T-10418 §5.2 — the read-only lookup behind timeline open and history ONLY.
 *
 * The local lookup runs first, unchanged. On a local miss with a client
 * `sessionRef` and the declared capability, the canonical continuity is read
 * by scope and lane through HRC's home-routed `sessions/get`, so a local
 * shadow is never selected. The home's active host session must be the one
 * requested (otherwise the generation rolled). Runtime inventory is never
 * consulted, so a runtime-less continuity still resolves. Input and interrupt
 * keep `resolveMobileSessionByHostSessionId` and can never reach this.
 */
export async function resolveMobileSessionForRead(
  hrcClient: AcpHrcClient,
  input: { hostSessionId: string; sessionRef: string | undefined }
): Promise<MobileReadSession> {
  const local = await findLocalMobileSessionByHostSessionId(hrcClient, input.hostSessionId)
  if (local !== undefined) return { ...local, remote: false }
  if (
    input.sessionRef === undefined ||
    hrcClient.getSessionByContinuity === undefined ||
    !(await federatedSessionReadDeclared(hrcClient))
  ) {
    badRequest(`session not found: ${input.hostSessionId}`, {
      hostSessionId: input.hostSessionId,
    })
  }
  const { scopeRef, laneRef } = splitSessionRef(input.sessionRef)
  let canonical: Awaited<ReturnType<NonNullable<AcpHrcClient['getSessionByContinuity']>>>
  try {
    canonical = await hrcClient.getSessionByContinuity({ scopeRef, laneRef })
  } catch (error) {
    if (sessionHomeRefusal(error) !== undefined) throw error
    badRequest(`session not found: ${input.hostSessionId}`, {
      hostSessionId: input.hostSessionId,
    })
  }
  if (canonical.generation.hostSessionId !== input.hostSessionId) {
    badRequest(`session not found: ${input.hostSessionId} (generation rolled)`, {
      hostSessionId: input.hostSessionId,
      currentHostSessionId: canonical.generation.hostSessionId,
    })
  }
  const { hostSessionId, generation, createdAt } = canonical.generation
  const lastActivityAt = canonical.facts.lastActivityAt ?? createdAt
  return {
    record: {
      hostSessionId,
      scopeRef,
      laneRef,
      generation,
      status: canonical.generation.status,
      createdAt,
      updatedAt: lastActivityAt,
      ...(canonical.identity !== undefined ? { identity: canonical.identity } : {}),
    } as HrcSessionRecord,
    remote: true,
    item: {
      nodeId: homeNodeId(canonical),
      hostSessionId,
      scopeRef,
      laneRef,
      generation,
      agentId: canonical.identity?.agentId ?? scopeRef,
      createdAt,
      effectiveStatus: canonical.facts.effectiveStatus as SessionPageItem['effectiveStatus'],
      executionMode: (canonical.facts.executionMode ??
        'nonInteractive') as SessionPageItem['executionMode'],
      lastActivityAt,
      disposition: canonical.disposition,
      dispositionAt: canonical.dispositionAt,
    },
  }
}

export function requireHostSessionIdParam(params: Record<string, string>): string {
  const value = params['hostSessionId']
  if (typeof value !== 'string' || value.trim().length === 0) {
    badRequest('hostSessionId path segment is required')
  }
  if (value.startsWith(THOUGHT_UPLOAD_SCOPE_PREFIX)) badRequest('Invalid hostSessionId')
  return value
}

const INVALID_INPUT: MobileInputFailure = {
  status: 400,
  code: 'invalid_input',
  message: 'Invalid text, enter flag, or image attachment references.',
}
const INVALID_IMAGE_FENCE: MobileInputFailure = {
  status: 400,
  code: 'invalid_fence',
  message: 'Image input requires an exact host session and generation fence.',
}
const STALE_CONTEXT: MobileInputFailure = {
  status: 409,
  code: 'stale_context',
  message: 'The host session or generation fence is stale.',
}
const INELIGIBLE_TERMINAL: MobileInputFailure = {
  status: 422,
  code: 'session_not_interactive',
  message: 'This session cannot accept mobile images.',
}
const QUEUE_UNSUPPORTED: MobileInputFailure = {
  status: 409,
  code: 'queue_input_unsupported',
  message: 'The target has no serving Codex Desktop queue.',
  reason: 'desktop_queue_unavailable',
}
const INPUT_CONFLICT: MobileInputFailure = {
  status: 409,
  code: 'input_conflict',
  message: 'Input ID was used for a different request.',
}
const REMOTE_INPUT: MobileInputFailure = {
  status: 422,
  code: 'remote_control_unavailable',
  message: REMOTE_CONTROL_UNAVAILABLE_MESSAGE,
}

function malformedMobileText(): Response {
  return json(
    {
      error: {
        code: 'malformed_request',
        message: 'text must be a non-empty string',
        details: { field: 'text' },
      },
    },
    400
  )
}

function canonicalRequest(body: Record<string, unknown>): string {
  return JSON.stringify(body, (_key: string, value: unknown) =>
    isRecord(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value
  )
}

function savedInputResponse(record: StoredMobileInput): Response {
  const { outcome, status } = record
  const { clientInputId, state, acceptedAt } = outcome
  if (state === 'recording' || state === 'delivering') {
    return json({ ok: false, clientInputId, state }, 202)
  }
  if (state === 'queued') {
    return json({ ok: true, clientInputId, state, queuedAt: outcome.queuedAt }, 202)
  }
  if (state === 'accepted') return json({ ok: true, clientInputId, acceptedAt })
  if (outcome.code === 'malformed_request') return malformedMobileText()
  return inputError(
    {
      status: status ?? INPUT_UNCERTAIN.status,
      code: outcome.code ?? INPUT_UNCERTAIN.code,
      message: outcome.message ?? INPUT_UNCERTAIN.message,
      ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
    },
    clientInputId
  )
}

type ImageRequest = { uploadIds: string[]; fences: HrcFence } | MobileInputFailure

function imageRequest(body: Record<string, unknown>): ImageRequest {
  const attachments = body['attachments']
  if (
    !Array.isArray(attachments) ||
    attachments.length < 1 ||
    attachments.length > MOBILE_IMAGE_INPUT.maxImagesPerInput ||
    (body['text'] !== undefined && typeof body['text'] !== 'string') ||
    (body['enter'] !== undefined && body['enter'] !== true)
  )
    return INVALID_INPUT

  const uploadIds: string[] = []
  for (const attachment of attachments) {
    const id = isRecord(attachment) ? attachment['uploadId'] : undefined
    if (typeof id !== 'string' || id.length === 0 || id.length > 160) return INVALID_INPUT
    uploadIds.push(id)
  }
  const fences = exactInputFence(body['fences'])
  if (fences === undefined) return INVALID_IMAGE_FENCE
  return { uploadIds, fences }
}

function exactInputFence(rawFence: unknown): HrcFence | undefined {
  if (!isRecord(rawFence)) return undefined
  const expectedHostSessionId = rawFence['expectedHostSessionId']
  const expectedGeneration = rawFence['expectedGeneration']
  if (
    typeof expectedHostSessionId !== 'string' ||
    expectedHostSessionId.length === 0 ||
    typeof expectedGeneration !== 'number' ||
    !Number.isSafeInteger(expectedGeneration) ||
    expectedGeneration < 0 ||
    (rawFence['followLatest'] !== undefined && rawFence['followLatest'] !== false)
  ) {
    return undefined
  }
  return { expectedHostSessionId, expectedGeneration }
}

function desktopInputFence(
  body: Record<string, unknown>,
  host: string,
  generation: number,
  runtime: HrcRuntimeSnapshot | undefined
): { fences: HrcFence } | MobileInputFailure {
  if (body['enter'] !== undefined && body['enter'] !== true) return INVALID_INPUT
  const fences = exactInputFence(body['fences'])
  if (fences === undefined) {
    return { ...INVALID_IMAGE_FENCE, message: 'Desktop input requires both fences.' }
  }
  if (fences.expectedHostSessionId !== host || fences.expectedGeneration !== generation) {
    return STALE_CONTEXT
  }
  if (!supportsMobileQueueInput(runtime)) return QUEUE_UNSUPPORTED
  return { fences }
}

async function dispatchMobileQueue(
  hrc: AcpHrcClient,
  store: MobileImageInputStore,
  host: string,
  record: StoredMobileInput,
  fences: HrcFence
): Promise<Response> {
  const { outcome } = record
  const { clientInputId, generation } = outcome
  const finishRefusal = (failure: MobileInputFailure) =>
    savedInputResponse(
      store.storeQueueOutcome(
        record,
        {
          ...outcome,
          state: 'refused',
          code: failure.code,
          message: failure.message,
          ...(failure.reason === undefined ? {} : { reason: failure.reason }),
        },
        failure.status
      )
    )
  if (hrc.dispatchMobileQueueInput === undefined || hrc.readMobileQueueRun === undefined) {
    return finishRefusal(INPUT_UNAVAILABLE)
  }
  try {
    const receipt = await hrc.dispatchMobileQueueInput({
      hostSessionId: host,
      fences,
      prompt: outcome.deliveredText ?? '',
      idempotencyKey: mobileQueueKey(host, clientInputId),
      waitFor: 'accepted',
    })
    if (receipt.admission === 'rejected' && receipt.submissionId) {
      return finishRefusal({
        status: 422,
        code: receipt.error?.code ?? 'input_refused',
        message:
          receipt.reason ?? receipt.error?.message ?? 'The desktop broker refused this input.',
      })
    }
    if (receipt.hostSessionId !== host || receipt.generation !== generation || !receipt.runId) {
      throw new Error('HRC admission did not identify the fenced Desktop run.')
    }
    const admitted = receipt.admission === 'admitted' && Boolean(receipt.submissionId)
    return savedInputResponse(
      store.storeQueueOutcome(
        record,
        {
          ...outcome,
          state: admitted ? 'queued' : 'delivering',
          ...(admitted ? { queuedAt: new Date().toISOString() } : {}),
        },
        202,
        record.queue,
        receipt.runId
      )
    )
  } catch (error) {
    if (error instanceof HrcDomainError) {
      if (error.code === 'stale_context') return finishRefusal(STALE_CONTEXT)
      const detail = isRecord(error.detail) ? error.detail : {}
      const reason = detail['reason'] ?? detail['code'] ?? error.code
      if (typeof reason === 'string' && reason.startsWith('participant_')) {
        return finishRefusal({ ...QUEUE_UNSUPPORTED, message: error.message, reason })
      }
    }
    const attemptEndedAt = Date.now()
    return savedInputResponse(
      store.storeQueueOutcome(
        record,
        queueUncertainOutcome(outcome, attemptEndedAt),
        INPUT_UNCERTAIN.status,
        { processId: store.processId, attemptEndedAt }
      )
    )
  }
}

function imageCaption(text: string): string {
  // The mobile timeline suppresses these priming/collaboration prefixes.
  if (text.startsWith('You are Cody,') || text.startsWith('[DM #')) return `Caption: ${text}`
  return text
}

function terminalInputRefusal(error: unknown): MobileInputFailure | undefined {
  if (!(error instanceof HrcDomainError)) return undefined
  switch (error.code) {
    case 'stale_context':
      return STALE_CONTEXT
    case 'idempotency_key_conflict':
      return {
        status: 409,
        code: 'input_conflict',
        message: 'Input ID was used for a different request.',
      }
    case 'malformed_request':
    case 'malformed':
    case 'invalid_selector':
    case 'invalid_fence':
    case 'unknown_session':
    case 'unknown_host_session':
      return { status: 422, code: 'input_failed', message: error.message }
    default:
      return undefined
  }
}

async function deliverMobileTerminalInput(
  hrc: AcpHrcClient,
  session: HrcSessionRecord,
  body: Record<string, unknown>,
  clientInputId: string,
  text: string
): Promise<{ runId?: string; inputApplicationId?: string } | MobileInputFailure> {
  const { hostSessionId, generation, scopeRef, laneRef } = session
  const target = sessionRef(scopeRef, laneRef.replace(/^lane:/, ''))
  const idempotencyKey = `mobile-input:${hostSessionId}:${clientInputId}`
  const rawFence = body['fences']
  const fences =
    typeof rawFence === 'object' && rawFence !== null ? (rawFence as HrcFence) : undefined

  try {
    if (body['enter'] === false) {
      const reply = await hrc.deliverLiteralBySelector({
        selector: { sessionRef: target },
        text,
        enter: false,
        idempotencyKey,
        ...(fences === undefined ? {} : { fences }),
      })
      if (reply.uncertain || !reply.delivered) return INPUT_UNCERTAIN
      return reply.inputApplicationId === undefined
        ? {}
        : { inputApplicationId: reply.inputApplicationId }
    }

    // By-host lookup also returns archived generations. Steer resolves the current
    // generation by session ref, so refuse old hosts and check fences before sending.
    const fence = parseFence(fences)
    if (
      session.status !== 'active' ||
      (fence.expectedHostSessionId !== undefined &&
        fence.expectedHostSessionId !== hostSessionId) ||
      (fence.expectedGeneration !== undefined && fence.expectedGeneration !== generation)
    ) {
      return STALE_CONTEXT
    }

    const reply = await hrc.steer({
      target,
      body: text,
      origin: { principalRef: 'agent:lance' },
      idempotencyKey,
    })
    const disposition = reply.disposition
    const type = disposition?.type
    const reason =
      reply.reason ??
      (disposition?.type === 'rejected' || disposition?.type === 'lost'
        ? disposition.reason
        : type === 'expired' || type === 'cancelled'
          ? type
          : undefined)
    if (
      reply.admission === 'rejected' ||
      type === 'rejected' ||
      type === 'lost' ||
      type === 'expired' ||
      type === 'cancelled'
    ) {
      return {
        status: 422,
        code: 'input_refused',
        message: reason ?? 'HRC refused this input.',
        ...(reason === undefined ? {} : { reason }),
      }
    }
    if (reply.admission !== 'admitted') return INPUT_UNCERTAIN
    // The fence pre-check can race with rotation. The receipt still acknowledges
    // delivery, but a successor's run cannot identify a frame on the requested host.
    if (
      'runId' in reply &&
      reply.hostSessionId === hostSessionId &&
      reply.generation === generation &&
      typeof reply.runId === 'string'
    ) {
      return { runId: reply.runId }
    }
    return {}
  } catch (error) {
    return terminalInputRefusal(error) ?? INPUT_UNCERTAIN
  }
}

async function deliverLegacyMobileText(
  hrcClient: AcpHrcClient,
  hostSessionId: string,
  body: Record<string, unknown>,
  clientInputId: string,
  text: string
): Promise<Response> {
  try {
    const { record, runtime } = await resolveMobileSessionByHostSessionId(hrcClient, hostSessionId)
    if (isMobileDesktopRuntime(runtime)) return inputError(INPUT_UNAVAILABLE, clientInputId)
    const delivery = await deliverMobileTerminalInput(hrcClient, record, body, clientInputId, text)
    if ('code' in delivery) return inputError(delivery, clientInputId)
    return json({ ok: true, clientInputId, acceptedAt: new Date().toISOString() })
  } catch (error) {
    return inputError(
      {
        status: 422,
        code: 'input_failed',
        message: error instanceof Error ? error.message : String(error),
      },
      clientInputId
    )
  }
}

export const handleMobileInput: RouteHandler = async ({ deps, request, params }) => {
  const hrc = requireHrcClient(deps)
  const host = requireHostSessionIdParam(params)
  const body = requireRecord(await parseJsonBody(request))
  const clientInputId = requireTrimmedStringField(body, 'clientInputId')
  const remote = isRemoteProjectionSource(body['sourceKind'])

  const references = body['attachments']
  const hasAttachments =
    references !== undefined && !(Array.isArray(references) && references.length === 0)
  const store = deps.mobileImageInputStore
  if (store === undefined) {
    if (remote) return remoteControlUnavailable(clientInputId)
    if (hasAttachments) return inputError(INPUT_UNAVAILABLE, clientInputId)
    return deliverLegacyMobileText(
      hrc,
      host,
      body,
      clientInputId,
      requireTrimmedStringField(body, 'text')
    )
  }
  const rawText = body['text']
  const text = typeof rawText === 'string' ? rawText.trim() : ''
  let outcome: MobileInputOutcome
  let recordId: number | undefined
  try {
    const reservation = store.reserve(
      host,
      clientInputId,
      canonicalRequest(body),
      text || null,
      hasAttachments
    )
    if (reservation.kind === 'conflict') return inputError(INPUT_CONFLICT, clientInputId)
    let record = reservation.record
    if (reservation.kind === 'replay') {
      if (record.queue === undefined) return savedInputResponse(record)
      if (record.outcome.state !== 'not_admitted') {
        return savedInputResponse(await reconcileMobileQueueInput(store, record, host, hrc))
      }
      const retry = store.claimQueueRetry(record)
      if (retry === undefined) {
        return savedInputResponse(store.lookup(host, clientInputId) ?? record)
      }
      record = retry
    }
    outcome = record.outcome
    const id = record.id
    recordId = id

    const finish = (failure: MobileInputFailure): Response => {
      const { status, code, message, reason } = failure
      const state = code === INPUT_UNCERTAIN.code ? 'uncertain' : 'refused'
      const failed = {
        ...outcome,
        state,
        code,
        message,
        ...(reason === undefined ? {} : { reason }),
      } as const
      if (record.queue === undefined) store.storeOutcome(id, failed, status)
      else store.storeQueueOutcome(record, failed, status)
      return inputError(failure, clientInputId)
    }

    if (remote) return finish(REMOTE_INPUT)
    const image = hasAttachments ? imageRequest(body) : undefined
    if (image !== undefined && 'code' in image) return finish(image)
    if (image === undefined && text.length === 0) {
      // Preserve the existing parser refusal for malformed legacy text while
      // recording the keyed outcome for later lookup and conflict checks.
      const message = 'text must be a non-empty string'
      finish({ status: 400, code: 'malformed_request', message })
      return malformedMobileText()
    }

    let target: Awaited<ReturnType<typeof findLocalMobileSessionByHostSessionId>>
    try {
      target = await findLocalMobileSessionByHostSessionId(hrc, host)
    } catch (error) {
      return finish(
        image === undefined
          ? {
              status: 422,
              code: 'input_failed',
              message: error instanceof Error ? error.message : String(error),
            }
          : INPUT_UNAVAILABLE
      )
    }
    if (target === undefined) {
      return finish(
        image === undefined
          ? { status: 422, code: 'input_failed', message: `session not found: ${host}` }
          : STALE_CONTEXT
      )
    }
    const { generation } = target.record
    const desktop = record.queue !== undefined || isMobileDesktopRuntime(target.runtime)
    let queueFences: HrcFence | undefined
    if (desktop) {
      if (record.queue === undefined) {
        const bound = store.bindQueue(host, record)
        if (bound === undefined) return finish(INPUT_CONFLICT)
        record = bound
      }
      const fence = desktopInputFence(body, host, generation, target.runtime)
      if ('code' in fence) return finish(fence)
      queueFences = fence.fences
    } else if (image !== undefined) {
      if (
        image.fences.expectedHostSessionId !== host ||
        image.fences.expectedGeneration !== generation
      ) {
        return finish(STALE_CONTEXT)
      }
      if (!supportsMobileImageInput(target.runtime)) return finish(INELIGIBLE_TERMINAL)
    }

    const caption = imageCaption(text)
    const prepared = store.startDelivery(
      host,
      record,
      image?.uploadIds ?? [],
      generation,
      (attachments) => {
        if (image === undefined) return text
        const imageLines = attachments.map(
          (attachment, index) => `Image ${index + 1}: ${store.path(attachment)}`
        )
        return caption.length === 0
          ? imageLines.join('\n')
          : `${caption}\n\n${imageLines.join('\n')}`
      }
    )
    if (prepared === undefined) {
      return finish({
        status: 404,
        code: 'upload_not_found',
        message: 'An upload is missing or expired.',
      })
    }
    outcome = prepared
    if (queueFences !== undefined) {
      const delivery = store.lookup(host, clientInputId)
      if (delivery === undefined) throw new Error('Mobile Desktop input reservation is missing.')
      return await dispatchMobileQueue(hrc, store, host, delivery, queueFences)
    }

    const delivery = await deliverMobileTerminalInput(
      hrc,
      target.record,
      body,
      clientInputId,
      prepared.deliveredText ?? text
    )
    if ('code' in delivery) return finish(delivery)
    if (delivery.inputApplicationId !== undefined)
      outcome.inputApplicationId = delivery.inputApplicationId

    const runId = image === undefined ? undefined : delivery.runId
    const acceptedAt = new Date().toISOString()
    const timelineIdentity =
      runId === undefined
        ? undefined
        : await findMobileTimelineIdentity(hrc, host, generation, runId)
    store.storeOutcome(
      id,
      {
        ...outcome,
        state: 'accepted',
        acceptedAt,
        ...(timelineIdentity === undefined ? {} : { timelineIdentity }),
      },
      200,
      runId
    )
    return json({ ok: true, clientInputId, acceptedAt })
  } catch {
    if (recordId !== undefined) {
      try {
        store.abandonPending(recordId)
      } catch {
        // The durable reservation stays in place and startup recovery fences it.
      }
    }
    return inputError(INPUT_UNAVAILABLE, clientInputId)
  }
}

export const handleMobileInterrupt: RouteHandler = async ({ deps, request, params }) => {
  const hrcClient = requireHrcClient(deps)
  const hostSessionId = requireHostSessionIdParam(params)
  const body = requireRecord(await parseJsonBody(request))
  const clientInputId = requireTrimmedStringField(body, 'clientInputId')

  if (isRemoteProjectionSource(body['sourceKind'])) {
    return remoteControlUnavailable(clientInputId)
  }

  try {
    const { runtime } = await resolveMobileSessionByHostSessionId(hrcClient, hostSessionId)
    if (runtime === undefined) {
      return json(
        { ok: false, clientInputId, code: 'not_interruptible', message: 'No runtime is attached.' },
        422
      )
    }
    await hrcClient.interrupt(runtime.runtimeId)
    return json({ ok: true, clientInputId })
  } catch (error) {
    return json(
      {
        ok: false,
        clientInputId,
        code: 'interrupt_failed',
        message: error instanceof Error ? error.message : String(error),
      },
      422
    )
  }
}
