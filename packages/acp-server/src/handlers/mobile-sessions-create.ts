import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { writeLogLine } from 'acp-core'
import {
  messageWithImages,
  renderImageMessage,
  resolveUploadedImagePaths,
} from '../c2/message-images.js'
import { ThreadRequestError } from '../c2/thread-records.js'
import { formatSessionIdentityHandle } from './shared.js'

import {
  buildScopeRef,
  formatSessionRef,
  normalizeSessionRef,
  parseScopeRef,
  validateToken,
} from 'agent-scope'
import { HrcDomainError, HrcErrorCode } from 'hrc-core'
import type {
  DeclarationRunMode,
  HrcRuntimeIntent,
  ResolveRuntimeIntentRequest,
  ResolveRuntimeIntentResponse,
  ResolvedDeclarationAgentSources,
  RestartStyle,
  StartRuntimeRequest,
} from 'hrc-core'

import { json } from '../http.js'
import { resolveLaunchIntent } from '../launch-role-scoped.js'
import {
  parseJsonBody,
  readOptionalTrimmedStringField,
  requireRecord,
  requireTrimmedStringField,
} from '../parsers/body.js'
import type { RouteHandler } from '../routing/route-context.js'
import { handleForcePrimary, parseMobileForce } from './mobile-force-primary.js'
import {
  claimStartPrompt,
  deliverMobileInitialPrompt,
  parseMobileInitialPrompt,
} from './mobile-initial-prompt.js'
import { parseMobileProvision, unpreservedProvision } from './mobile-provision.js'
import { restartRefusal } from './mobile-sessions-restart.js'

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
const MOBILE_RESTART_STYLE: RestartStyle = 'reuse_pty'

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
 * lanes (primary, minisvc, hrcdev) and any task the operator types by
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

export type MobileSessionConflictPolicy = 'suffix' | 'reject'

/**
 * Quick-pick roster lanes keep the suffix family; anything the operator typed
 * by hand — including the pinned `hrcdev` lane — names ONE exact scope, so it
 * claims that scope or is refused. There is no next slot to walk and no reuse
 * of somebody else's live conversation.
 */
export function resolveMobileConflictPolicy(taskId: string): MobileSessionConflictPolicy {
  return ROSTER_MOBILE_TASK_IDS.has(taskId) ? 'suffix' : 'reject'
}

/**
 * ACP names the scope and nothing else: `summonIntent: 'implicit'` leaves HRC
 * to resolve where that scope lives from policy and registry state, so no node
 * assertion crosses this boundary in either shape.
 */
export function buildMobileStartRequest(input: {
  conflictPolicy: MobileSessionConflictPolicy
  sessionRef: string
  runtimeIntent: HrcRuntimeIntent
  initialPrompt?: string | undefined
  idempotencyKey: string
  scopeConfirmation?: MobileScopeConfirmation | undefined
  localOnly?: boolean | undefined
}): StartRuntimeRequest {
  const intent = claimStartPrompt(input.runtimeIntent, input.initialPrompt)
  const localOnly = input.localOnly ? { localOnly: true } : {}
  if (input.conflictPolicy === 'suffix') {
    return {
      baseSessionRef: input.sessionRef,
      ...intent,
      conflictPolicy: input.scopeConfirmation === undefined ? 'suffix' : 'confirm',
      ...(input.scopeConfirmation?.confirmedTaskId !== undefined
        ? { confirmedTaskId: input.scopeConfirmation.confirmedTaskId }
        : {}),
      summonIntent: 'implicit',
      idempotencyKey: input.idempotencyKey,
      restartStyle: MOBILE_RESTART_STYLE,
      ...localOnly,
    }
  }
  return {
    sessionRef: input.sessionRef,
    ...intent,
    conflictPolicy: 'reject',
    summonIntent: 'implicit',
    idempotencyKey: input.idempotencyKey,
    restartStyle: MOBILE_RESTART_STYLE,
    ...localOnly,
  }
}

/**
 * T-08572 bounded pre-start branch: any declaration-resolution rejection sends
 * no claim or start request. Typed HRC rejections keep the HRC status, code
 * and detail, labelled with the declaration stage. Untyped rejections keep
 * today's projection without the label.
 */
function declarationFailure(error: unknown, requestId: string): unknown {
  if (error instanceof HrcDomainError) {
    return new HrcDomainError(error.code, error.message, {
      ...error.detail,
      stage: 'declaration',
      attemptState: 'not_claimed',
      requestId,
    })
  }
  return error
}

function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

/**
 * T-08572 non-substitution assertion on the producer's single-provenance echo:
 * provenance must be caller-side, every sent key must echo the same directory
 * by realpath (never raw strings), and the intent placement agentRoot must be
 * the base agentRoot. Fails closed before the start request as internal_error
 * with no attempt-state label.
 */
function assertDeclarationProvenance(input: {
  sentAgentSources: { agentsRoot?: string | undefined; aspHome?: string | undefined } | undefined
  agentSources: ResolvedDeclarationAgentSources | undefined
  sentAgentRoot: string
  intentAgentRoot: unknown
}): void {
  const fail = (reason: string): never => {
    throw new HrcDomainError(
      HrcErrorCode.INTERNAL_ERROR,
      `HRC declaration echo mismatch: ${reason}`,
      {
        reason,
      }
    )
  }
  const provenance = input.agentSources?.provenance
  if (provenance !== 'caller-agent-root' && provenance !== 'caller') {
    fail(`provenance ${provenance ?? 'missing'}`)
  }
  for (const key of ['agentsRoot', 'aspHome'] as const) {
    const sent = input.sentAgentSources?.[key]
    if (sent === undefined) continue
    const echoed = input.agentSources?.[key]
    if (typeof echoed !== 'string') fail(`echo missing ${key}`)
    const sentReal = realpathOrNull(sent)
    const echoedReal = typeof echoed === 'string' ? realpathOrNull(echoed) : null
    if (sentReal === null || echoedReal === null || sentReal !== echoedReal) {
      fail(`echo substituted ${key}`)
    }
  }
  const sentRootReal = realpathOrNull(input.sentAgentRoot)
  const intentRootReal =
    typeof input.intentAgentRoot === 'string' ? realpathOrNull(input.intentAgentRoot) : null
  if (sentRootReal === null || intentRootReal === null || sentRootReal !== intentRootReal) {
    fail('intent agentRoot')
  }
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
  if (code === HrcErrorCode.SCOPE_NOT_LOCAL) {
    return json(
      {
        ok: false,
        requestId: input.requestId,
        code: 'remote_seat_images_unsupported',
        message: 'remote_seat_images_unsupported',
        attemptState: 'not_claimed',
        detail: input.error.detail,
      },
      422
    )
  }
  if (code === 'successor_provision_conflict') {
    const refused = restartRefusal(input.error)
    return json({ ...refused.body, requestId: input.requestId }, refused.status)
  }
  if (!isMobileSessionErrorCode(input.error.code)) return undefined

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

  const receivedAt = new Date().toISOString()
  const body = requireRecord(await parseJsonBody(request))
  assertAllowedFields(body)
  const agentId = requireTrimmedStringField(body, 'agentId')
  const projectId = requireTrimmedStringField(body, 'projectId')
  const requestId = requireTrimmedStringField(body, 'requestId')
  const idempotencyKey = deriveMobileSessionIdempotencyKey(requestId)
  let initialPrompt = parseMobileInitialPrompt(body)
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
  let hasImages = false
  if ('imageUploadIds' in body) {
    const confirmed = scopeConfirmation?.confirmedTaskId
    const scope = confirmed
      ? buildScopeRef({ agentId, projectId, taskId: confirmed })
      : baseScopeRef
    try {
      if (force !== undefined) {
        initialPrompt =
          (await messageWithImages(
            deps,
            body,
            formatSessionRef({ scopeRef: scope, laneRef: 'main' }),
            initialPrompt ?? ''
          )) || undefined
      } else {
        const paths = resolveUploadedImagePaths(deps, body)
        hasImages = paths.length > 0
        if (hasImages) {
          initialPrompt = renderImageMessage(initialPrompt ?? '', paths) || undefined
        }
      }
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
  }
  if (force !== undefined) {
    return await handleForcePrimary({
      deps,
      force,
      requestId,
      sessionRef: formatSessionRef(baseSession),
      initialPrompt,
      provision,
    })
  }

  const baseIntent = await resolveLaunchIntent(deps, baseSession)
  const declarationRequest: ResolveRuntimeIntentRequest = {
    agentId,
    agentRoot: baseIntent.placement.agentRoot,
    ...(baseIntent.placement.projectRoot !== undefined
      ? { projectRoot: baseIntent.placement.projectRoot }
      : {}),
    cwd: baseIntent.placement.cwd as string,
    runMode: baseIntent.placement.runMode as DeclarationRunMode,
    interactive: true,
    preferredMode: 'headless',
    ...(provision !== undefined ? { provision } : {}),
    ...(deps.hrcAgentSources !== undefined ? { agentSources: deps.hrcAgentSources } : {}),
  }
  let resolved: ResolveRuntimeIntentResponse
  try {
    resolved = await deps.hrcClient.resolveRuntimeIntent(declarationRequest)
  } catch (error) {
    throw declarationFailure(error, requestId)
  }
  const unpreserved =
    provision === undefined ? [] : unpreservedProvision(provision, resolved.intent.summonDirectives)
  if (unpreserved.length > 0) {
    throw new HrcDomainError(
      HrcErrorCode.INTERNAL_ERROR,
      `HRC did not preserve the requested ${unpreserved.join(' and ')} directive`,
      { unpreserved }
    )
  }
  for (const warning of resolved.declaration.warnings) {
    writeLogLine({
      level: 'warn',
      component: 'mobile',
      event: 'mobile.session.declaration_warning',
      data: { requestId, warning },
    })
  }
  assertDeclarationProvenance({
    sentAgentSources: deps.hrcAgentSources,
    agentSources: resolved.declaration.agentSources,
    sentAgentRoot: baseIntent.placement.agentRoot,
    intentAgentRoot: (resolved.intent.placement as { agentRoot?: unknown } | undefined)?.agentRoot,
  })
  const runtimeIntent = {
    ...baseIntent,
    harness: resolved.intent.harness,
    execution: resolved.intent.execution,
    ...(provision?.harness !== undefined && resolved.intent.selection !== undefined
      ? { selection: resolved.intent.selection }
      : {}),
    ...(provision !== undefined && resolved.intent.provision !== undefined
      ? { provision: resolved.intent.provision }
      : {}),
    ...(provision !== undefined && resolved.intent.summonDirectives !== undefined
      ? { summonDirectives: resolved.intent.summonDirectives }
      : {}),
    ...(viewerWindow !== undefined ? { presentation: { viewerWindow } } : {}),
  }

  const conflictPolicy = resolveMobileConflictPolicy(taskId)

  try {
    const started = await deps.hrcClient.startRuntime(
      buildMobileStartRequest({
        conflictPolicy,
        scopeConfirmation,
        sessionRef: formatSessionRef(baseSession),
        runtimeIntent,
        initialPrompt,
        idempotencyKey,
        ...(hasImages ? { localOnly: true } : {}),
      })
    )
    // Both claim-and-start shapes report the scope they actually claimed; the
    // response DTO is projected from that claim, never from what ACP asked for.
    if (started.claim === undefined) {
      throw new Error(`HRC ${conflictPolicy} start response did not include the claimed session`)
    }

    return json({
      claimedScope: formatSessionIdentityHandle(started.claim.scopeRef, started.claim.identity),
      sessionRef: started.claim.sessionRef,
      hostSessionId: started.hostSessionId,
      runtimeId: started.runtimeId,
      status: started.status,
      replayed: started.claim.replayed,
      ...(provision !== undefined && resolved.intent.summonDirectives !== undefined
        ? { summonDirectives: resolved.intent.summonDirectives }
        : {}),
      ...(initialPrompt !== undefined
        ? {
            initialPrompt: await deliverMobileInitialPrompt({
              deps,
              hrc: deps.hrcClient,
              initialPrompt,
              requestId,
              receivedAt,
              idempotencyKey,
              sessionRef: started.claim.sessionRef,
              hostSessionId: started.hostSessionId,
              runtimeId: started.runtimeId,
              replayed: started.claim.replayed,
              startResult: started.initialPrompt,
            }),
          }
        : {}),
    })
  } catch (error) {
    if (error instanceof HrcDomainError) {
      const mapped = mobileSessionErrorResponse({
        error,
        requestId,
        agentId,
        projectId,
        taskId,
      })
      if (mapped !== undefined) return mapped
    }
    throw error
  }
}
