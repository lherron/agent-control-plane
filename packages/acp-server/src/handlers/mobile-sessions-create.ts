import { createHash } from 'node:crypto'
import { writeLogLine } from 'acp-core'
import {
  buildScopeRef,
  formatSessionRef,
  normalizeSessionRef,
  parseScopeRef,
  validateToken,
} from 'agent-scope'
import { HrcDomainError, HrcErrorCode } from 'hrc-core'
import type { StartRuntimeResponse, SummonSeatRequest } from 'hrc-core'

import { messageWithImages, resolveUploadedImagePaths } from '../c2/message-images.js'
import { ThreadRequestError } from '../c2/thread-records.js'
import { json } from '../http.js'
import {
  isRecord,
  parseJsonBody,
  readOptionalTrimmedStringField,
  requireRecord,
  requireTrimmedStringField,
} from '../parsers/body.js'
import type { RouteHandler } from '../routing/route-context.js'
import { handleForcePrimary, parseMobileForce } from './mobile-force-primary.js'
import { initialPromptDelivery, parseMobileInitialPrompt } from './mobile-initial-prompt.js'
import {
  type MobileProvision,
  parseMobileProvision,
  unpreservedProvision,
} from './mobile-provision.js'
import { restartRefusal } from './mobile-sessions-restart.js'
import { type StartedFirstMessage, recordStartPhotos } from './mobile-start-photos.js'
import { formatSessionIdentityHandle } from './shared.js'

const IDEMPOTENCY_KEY_PREFIX = 'acp-mobile-session:v1:'
const DEFAULT_MOBILE_TASK_ID = 'primary'
const ALLOWED_FIELDS = new Set([
  'agentId',
  'projectId',
  'taskId',
  'viewerWindow',
  'harness',
  'model',
  'reasoningEffort',
  'requestId',
  'force',
  'scopeConfirmation',
  'initialPrompt',
  'imageUploadIds',
])

/**
 * The quick-pick lanes the mobile roster owns. Pressing one of these means
 * "give me a free session near this lane", so a collision walks the suffix
 * roster (`primary` -> `primary-nova`) instead of failing.
 */
const ROSTER_MOBILE_TASK_IDS = new Set(['primary', 'minisvc'])

type MobileSessionErrorCode =
  | 'session_roster_exhausted'
  | 'idempotency_key_conflict'
  | 'roster_claim_superseded'
  | 'session_scope_occupied'
  | 'session_scope_confirmation_required'

const MOBILE_SESSION_ERROR_MESSAGES: Record<MobileSessionErrorCode, string> = {
  session_roster_exhausted: 'too many open sessions',
  idempotency_key_conflict: 'requestId was reused for a different session request',
  roster_claim_superseded: 'try again',
  session_scope_occupied: 'that scope is already open',
  session_scope_confirmation_required: 'confirm the alternate scope before creating a session',
}

function assertAllowedFields(body: Record<string, unknown>): void {
  for (const field of Object.keys(body)) {
    if (!ALLOWED_FIELDS.has(field)) {
      throw new HrcDomainError(HrcErrorCode.MALFORMED_REQUEST, `unexpected field ${field}`, {
        field,
      })
    }
  }
}

export function deriveMobileSessionIdempotencyKey(requestId: string): string {
  const digest = createHash('sha256').update(requestId, 'utf8').digest('hex')
  return `${IDEMPOTENCY_KEY_PREFIX}${digest}`
}

/**
 * Mobile clients pick a session scope by task token — the well-known operator
 * lanes (primary, minisvc) and any task the operator types by
 * hand. There is no server-side allowlist: the only constraint is the canonical
 * agent-scope token grammar, checked here so a malformed token is rejected at
 * the MALFORMED_REQUEST boundary rather than escaping as an untyped ScopeRef
 * parse failure downstream.
 */
export function resolveMobileTaskId(body: Record<string, unknown>): string {
  const taskId = readOptionalTrimmedStringField(body, 'taskId') ?? DEFAULT_MOBILE_TASK_ID
  const tokenError = validateToken(taskId, 'taskId')
  if (tokenError !== undefined) {
    throw new HrcDomainError(HrcErrorCode.MALFORMED_REQUEST, tokenError, { field: 'taskId' })
  }
  return taskId
}

type MobileScopeConfirmation = { mode: 'require'; confirmedTaskId?: string | undefined }

function parseScopeConfirmation(
  body: Record<string, unknown>,
  taskId: string
): MobileScopeConfirmation | undefined {
  if (!Object.hasOwn(body, 'scopeConfirmation')) return undefined
  const value = body['scopeConfirmation']
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HrcDomainError(HrcErrorCode.MALFORMED_REQUEST, 'scopeConfirmation must be an object')
  }
  const choice = value as Record<string, unknown>
  if (
    choice['mode'] !== 'require' ||
    Object.keys(choice).some((k) => k !== 'mode' && k !== 'confirmedTaskId') ||
    !ROSTER_MOBILE_TASK_IDS.has(taskId) ||
    body['force'] !== undefined
  ) {
    throw new HrcDomainError(
      HrcErrorCode.MALFORMED_REQUEST,
      'scopeConfirmation requires an ordinary roster creation'
    )
  }
  if (Object.hasOwn(choice, 'confirmedTaskId')) {
    const task = choice['confirmedTaskId']
    if (
      typeof task !== 'string' ||
      !task ||
      task !== task.trim() ||
      validateToken(task, 'taskId') !== undefined
    ) {
      throw new HrcDomainError(
        HrcErrorCode.MALFORMED_REQUEST,
        'confirmedTaskId must be a valid task token'
      )
    }
    // HRC validates membership against its authoritative finite roster.
    return { mode: 'require', confirmedTaskId: task }
  }
  return { mode: 'require' }
}

/**
 * Which seat HRC may claim. A build that asks for confirmation gets a proposal
 * when its seat is taken. An older build gets the first free seat of the
 * roster. A task the operator typed is that one seat or a refusal. A stopped
 * seat starts a new conversation; the phone continues one through Resume.
 */
function seatChoice(
  taskId: string,
  confirmation: MobileScopeConfirmation | undefined
): Pick<SummonSeatRequest, 'fresh' | 'confirm' | 'confirmed_task_id'> & { continuation: 'fresh' } {
  const continuation = 'fresh'
  if (confirmation === undefined)
    return ROSTER_MOBILE_TASK_IDS.has(taskId) ? { continuation, fresh: true } : { continuation }
  return {
    continuation,
    confirm: true,
    ...(confirmation.confirmedTaskId !== undefined
      ? { confirmed_task_id: confirmation.confirmedTaskId }
      : {}),
  }
}

/** Summon wraps the start route's own detail; installed phones read it unwrapped. */
function unwrapSummonError(error: HrcDomainError): HrcDomainError {
  if (!('hrc_code' in error.detail)) return error
  const own = error.detail['detail']
  return new HrcDomainError(error.code, error.message, isRecord(own) ? own : {}, error.httpStatus)
}

/** The seat started without its message: the start route's answer is in the refusal. */
function startedWithoutMessage(error: HrcDomainError): StartRuntimeResponse | undefined {
  const { code }: { code: string } = error
  return code === 'initial_message_undelivered'
    ? (error.detail['claimResult'] as StartRuntimeResponse)
    : undefined
}

function isMobileSessionErrorCode(code: string): code is MobileSessionErrorCode {
  return code in MOBILE_SESSION_ERROR_MESSAGES
}

function mobileSessionErrorResponse(input: {
  error: HrcDomainError
  requestId: string
  agentId: string
  projectId: string
  taskId: string
}): Response | undefined {
  const { code }: { code: string } = input.error
  if (code === 'successor_provision_conflict') {
    const refused = restartRefusal(input.error)
    return json({ ...refused.body, requestId: input.requestId }, refused.status)
  }
  if (!isMobileSessionErrorCode(input.error.code)) {
    if (input.error.status !== undefined) return undefined
    // A code this build doesn't know. A 4xx tells the phone that nothing
    // started, and its next press would be a new request. So only HRC's 400
    // stays one; any other may have started, and the phone repeats the same one.
    return json(
      { error: { code, message: input.error.message, details: input.error.detail } },
      input.error.httpStatus === 400 ? 400 : 502
    )
  }

  if (input.error.code === HrcErrorCode.IDEMPOTENCY_KEY_CONFLICT) {
    writeLogLine({
      level: 'error',
      component: 'mobile',
      event: 'mobile.session.idempotency_key_conflict',
      data: {
        requestId: input.requestId,
        agentId: input.agentId,
        projectId: input.projectId,
        taskId: input.taskId,
        details: input.error.detail,
      },
    })
  }

  return json(
    {
      ok: false,
      requestId: input.requestId,
      code: input.error.code,
      message: MOBILE_SESSION_ERROR_MESSAGES[input.error.code],
      ...(input.error.code === 'session_scope_confirmation_required'
        ? { detail: input.error.detail }
        : {}),
    },
    409
  )
}

export const handleCreateMobileSession: RouteHandler = async ({ deps, request }) => {
  if (deps.hrcClient === undefined) {
    throw new Error('acp-server hrcClient: no HRC client wired')
  }

  const body = requireRecord(await parseJsonBody(request))
  assertAllowedFields(body)
  const agentId = requireTrimmedStringField(body, 'agentId')
  const projectId = requireTrimmedStringField(body, 'projectId')
  const requestId = requireTrimmedStringField(body, 'requestId')
  const initialPrompt = parseMobileInitialPrompt(body)
  const taskId = resolveMobileTaskId(body)
  const scopeConfirmation = parseScopeConfirmation(body, taskId)
  const force = parseMobileForce(body)
  const provision = parseMobileProvision(body)
  // T-07603: no service default. HRC derives placement from scope shape, so a
  // mobile session lands in the operator's interactive window without ACP naming
  // a window at all. An explicit client-supplied key is still forwarded and still
  // overrides the derived placement.
  const viewerWindow = readOptionalTrimmedStringField(body, 'viewerWindow')

  const baseScopeRef = buildScopeRef({ agentId, projectId, taskId })
  // parseScopeRef is the token/grammar validation boundary for the separate
  // agentId and projectId request fields before any placement or HRC call.
  parseScopeRef(baseScopeRef)
  const baseSession = normalizeSessionRef({ scopeRef: baseScopeRef, laneRef: 'main' })
  const sessionRef = formatSessionRef(baseSession)
  let images: string[] = []
  let forcePrompt = initialPrompt
  const recordPhotos = async (started: StartedFirstMessage): Promise<void> => {
    // Checked when the paths were resolved.
    const uploadIds = (body['imageUploadIds'] ?? []) as string[]
    if (uploadIds.length === 0) return
    await recordStartPhotos(deps, { ...started, requestId, uploadIds, text: initialPrompt })
  }
  try {
    if (force === undefined) images = resolveUploadedImagePaths(deps, body)
    else
      forcePrompt =
        (await messageWithImages(deps, body, sessionRef, initialPrompt ?? '')) || undefined
  } catch (error) {
    if (!(error instanceof ThreadRequestError)) throw error
    return json(
      {
        ok: false,
        requestId,
        code: error.message,
        message: error.message,
        attemptState: 'not_claimed',
      },
      error.status
    )
  }
  if (force !== undefined) {
    return await handleForcePrimary({
      deps,
      force,
      requestId,
      sessionRef,
      initialPrompt: forcePrompt,
      provision,
      recordPhotos,
    })
  }

  const answer = (
    started: StartRuntimeResponse,
    applied?: MobileProvision | undefined
  ): Response => {
    // The seat HRC claimed, never the one ACP asked for.
    const { claim } = started
    if (claim === undefined)
      throw new Error('HRC summon answer did not include the claimed session')
    return json({
      claimedScope: formatSessionIdentityHandle(claim.scopeRef, claim.identity),
      sessionRef: claim.sessionRef,
      hostSessionId: started.hostSessionId,
      runtimeId: started.runtimeId,
      status: started.status,
      replayed: claim.replayed,
      ...(applied !== undefined ? { summonDirectives: applied } : {}),
      ...(initialPrompt !== undefined || images.length > 0
        ? { initialPrompt: initialPromptDelivery(started.initialPrompt) }
        : {}),
    })
  }

  try {
    const summoned = await deps.hrcClient.summonSeat({
      session_ref: sessionRef,
      request_id: deriveMobileSessionIdempotencyKey(requestId),
      ...seatChoice(taskId, scopeConfirmation),
      ...(initialPrompt !== undefined ? { body: initialPrompt } : {}),
      ...(images.length > 0 ? { images } : {}),
      ...(provision !== undefined
        ? { provision: provision as SummonSeatRequest['provision'] }
        : {}),
      ...(viewerWindow !== undefined ? { viewer_window: viewerWindow } : {}),
    })
    const applied = summoned.summon_directives as MobileProvision | undefined
    const unpreserved = provision === undefined ? [] : unpreservedProvision(provision, applied)
    if (unpreserved.length > 0) {
      writeLogLine({
        level: 'warn',
        component: 'mobile',
        event: 'mobile.session.directives_not_preserved',
        data: { requestId, sessionRef: summoned.session_ref, requested: provision, applied },
      })
    }
    const { claim, hostSessionId, initialPrompt: first } = summoned.hrc
    if (first?.delivered === true && claim !== undefined) {
      await recordPhotos({ sessionRef: claim.sessionRef, hostSessionId, runId: first.runId })
    }
    return answer(summoned.hrc, applied)
  } catch (caught) {
    if (!(caught instanceof HrcDomainError)) throw caught
    const started = startedWithoutMessage(caught)
    if (started !== undefined) return answer(started)
    const error = unwrapSummonError(caught)
    const mapped = mobileSessionErrorResponse({ error, requestId, agentId, projectId, taskId })
    if (mapped !== undefined) return mapped
    throw error
  }
}
