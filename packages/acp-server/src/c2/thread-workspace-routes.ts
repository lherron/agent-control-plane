import { WorkRpcError } from '@wrkq/client'
import { writeLogLine } from 'acp-core'
import { storeMobileImageUpload } from '../handlers/mobile-image-upload.js'
import { isLoopbackPeer } from '../routing/peer.js'
import type { RouteContext, RouteHandler } from '../routing/route-context.js'
import {
  NoOpenFeedbackThread,
  formatAppFeedbackBody,
  readAppFeedbackTarget,
} from './app-feedback-target.js'
import { existingC2Service } from './cards.js'
import { listThreadArtifacts, readThreadArtifact } from './thread-artifacts.js'
import { EXCHANGE_ID } from './thread-exchange-ledger.js'
import { pinWorkspaceSource } from './thread-extensions.js'
import { readThreadNoteImage, threadCreateUploadScope } from './thread-note-images.js'
import { deferVestaWake, pendingVestaWake } from './thread-open.js'
import {
  ThreadRequestError,
  knownRefusal,
  missingThreadRecord,
  readThread,
  reason,
} from './thread-records.js'
import { sequenceThread } from './thread-sequence.js'
import {
  type ThoughtSaveTimings,
  parseThoughtImageUploads,
  readThoughtImage,
  thoughtUploadScope,
} from './thread-thought-images.js'
import { workspaceActivity } from './thread-workspace-activity.js'
import { addWorkspaceThought } from './thread-workspace-rows.js'
import { openWorkspaceSource, parseWorkspaceSource } from './thread-workspace-sources.js'
import { workspaceTask } from './thread-workspace-task.js'
import { readWorkspaceTimeline, workspaceDone } from './thread-workspace-timeline.js'
import { createThreads } from './threads.js'

type Operation =
  | 'detail'
  | 'activity'
  | 'task'
  | 'done'
  | 'timeline'
  | 'source'
  | 'artifacts'
  | 'artifact'
  | 'thought'
  | 'thought-edit'
  | 'thought-image-upload'
  | 'thought-image'
  | 'pin'
  | 'edit'
  | 'close'
  | 'reopen'

export const validThreadRequestId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)

export function logThreadRequestId(context: RouteContext) {
  const header = context.request.headers.get('x-request-id')
  if (validThreadRequestId(header)) context.logFields?.({ requestId: header })
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ThreadRequestError('body_must_be_object')
  return value as Record<string, unknown>
}

export function parseFixture(value: unknown) {
  if (value === undefined) return undefined
  const { purpose } = object(value)
  if (typeof purpose !== 'string' || !purpose.trim() || purpose.length > 280)
    throw new ThreadRequestError('fixture_purpose_required')
  return { purpose: purpose.trim() }
}

async function writeBody(context: RouteContext, operation: Operation) {
  const raw = object(await context.request.json())
  const requestId = raw['requestId']
  if (!validThreadRequestId(requestId)) throw new ThreadRequestError('requestId_required')
  const expectEtag = raw['expectEtag']
  if (
    operation !== 'thought' &&
    (typeof expectEtag !== 'number' ||
      !Number.isSafeInteger(expectEtag) ||
      expectEtag < (operation === 'pin' ? 0 : 1))
  )
    throw new ThreadRequestError('expectEtag_required')
  return { raw, requestId, expectEtag: Number(expectEtag) }
}

function workspaceRefusal(error: unknown, operation: Operation): Response {
  if (error instanceof NoOpenFeedbackThread)
    return Response.json(
      {
        ok: false,
        outcome: 'refused',
        reason: error.message,
        message: `No open feedback thread for ${error.projectTitle}`,
      },
      { status: error.status }
    )
  let status = 503
  let code = 'owner_unavailable'
  if (
    missingThreadRecord(error) ||
    (error instanceof ThreadRequestError && error.message === 'not_a_thread')
  ) {
    status = 404
    code = 'thread_not_found'
  } else if (error instanceof ThreadRequestError) {
    status = error.status
    code = error.message
  } else if (error instanceof SyntaxError) {
    status = 400
    code = 'invalid_json'
  } else if (
    error instanceof WorkRpcError &&
    error.domainCode === 'WRKQ_CONFLICT' &&
    error.data?.['reason'] === 'cursor_changed'
  ) {
    status = 409
    code = 'cursor_changed'
  } else if (reason(error) === 'WRKQ_CONFLICT') {
    status = 409
    code = 'request_id_conflict'
  } else if (knownRefusal(error)) {
    status = 400
    code = reason(error)
  } else if (['thought', 'thought-edit', 'pin', 'edit', 'close', 'reopen'].includes(operation)) {
    code = 'unknown_outcome'
  }
  const outcome = status === 503 ? 'unknown_outcome' : status === 409 ? 'conflict' : 'refused'
  return Response.json({ ok: false, outcome, reason: code }, { status })
}

export function workspaceRoute(
  operation: Exclude<
    Operation,
    'thought' | 'thought-edit' | 'thought-image-upload' | 'thought-image'
  >
): RouteHandler {
  return async (context) => {
    const { deps, params, url } = context
    if (!url.pathname.startsWith('/v1/mobile/') && !isLoopbackPeer(context.peer))
      return Response.json({ ok: false, outcome: 'loopback_required' }, { status: 403 })
    logThreadRequestId(context)
    const id = params['id'] ?? ''
    try {
      if (!/^[TW]-\d{5,}$/.test(id)) throw new ThreadRequestError('thread_not_found', 404)
      const service = createThreads(deps)
      if (operation === 'detail')
        return Response.json(
          await service.workspace(
            id,
            false,
            existingC2Service(deps)?.threadCards,
            url.searchParams.get('history') === 'paged'
          )
        )
      if (operation === 'reopen') {
        const { requestId, expectEtag } = await writeBody(context, operation)
        const result = await service.reopen(id, { requestId, expectEtag })
        return Response.json(result, { status: 'outcome' in result ? 409 : 200 })
      }
      if (operation === 'edit' || operation === 'close') {
        const { raw, requestId, expectEtag } = await writeBody(context, operation)
        if (operation === 'close') {
          const outcome = raw['outcome']
          if (outcome !== undefined && typeof outcome !== 'string')
            throw new ThreadRequestError('outcome_must_be_string')
          const wakeVesta = raw['wakeVesta']
          if (wakeVesta !== undefined && typeof wakeVesta !== 'boolean')
            throw new ThreadRequestError('wakeVesta_must_be_boolean')
          const result = await service.close(
            id,
            { requestId, expectEtag, outcome, wakeVesta },
            { workspace: true, surface: 'mobile' }
          )
          return Response.json(result, { status: result.outcome === 'conflict' ? 409 : 200 })
        }
        const title = raw['title']
        const note = raw['note']
        const seat = raw['seat']
        if (title !== undefined && typeof title !== 'string')
          throw new ThreadRequestError('title_must_be_string')
        if (note !== undefined && typeof note !== 'string')
          throw new ThreadRequestError('note_must_be_string')
        if (seat !== undefined && seat !== null && typeof seat !== 'string')
          throw new ThreadRequestError('seat_must_be_string_or_null')
        const result = await service.edit(id, {
          requestId,
          expectEtag,
          ...(title !== undefined ? { title } : {}),
          ...(note !== undefined ? { note } : {}),
          ...(seat !== undefined ? { seat } : {}),
        })
        return Response.json(result, { status: result.outcome === 'conflict' ? 409 : 200 })
      }
      if (operation === 'pin') {
        const { raw, expectEtag } = await writeBody(context, operation)
        const work = await service.client()
        const thread = await readThread(work, id)
        const source = parseWorkspaceSource(raw['source'])
        if (!source) throw new ThreadRequestError('invalid_source')
        const result = await pinWorkspaceSource(work, thread, expectEtag, source)
        return Response.json(result, { status: result.ok ? 200 : 409 })
      }
      const work = await service.client()
      const thread = await readThread(work, id)
      const cursor = url.searchParams.get('cursor')
      switch (operation) {
        case 'activity':
          return Response.json(await workspaceActivity(work, thread, cursor))
        case 'task':
          return Response.json(await workspaceTask(deps, work, thread, params['tid'] ?? ''))
        case 'done':
          return Response.json(await workspaceDone(work, thread, cursor))
        case 'timeline':
          return Response.json((await readWorkspaceTimeline(work, thread, cursor)).page)
        case 'source':
          return Response.json(
            await openWorkspaceSource(
              work,
              thread,
              url.searchParams.get('kind') ?? '',
              url.searchParams.get('ref') ?? ''
            )
          )
        case 'artifacts':
          return Response.json(await listThreadArtifacts(work, thread, params['tid'] ?? '', cursor))
        case 'artifact':
          return await readThreadArtifact(work, thread, params['tid'] ?? '', params['path'] ?? '')
      }
    } catch (error) {
      return workspaceRefusal(error, operation)
    }
  }
}

export const handleWorkspaceDetail = workspaceRoute('detail')
export const handleWorkspaceActivity = workspaceRoute('activity')
export const handleWorkspaceTask = workspaceRoute('task')
export const handleWorkspaceDone = workspaceRoute('done')
export const handleWorkspaceTimeline = workspaceRoute('timeline')
export const handleWorkspaceSource = workspaceRoute('source')
export const handleWorkspaceArtifactList = workspaceRoute('artifacts')
export const handleWorkspaceArtifact = workspaceRoute('artifact')
export const handleWorkspacePin = workspaceRoute('pin')
export const handleWorkspaceEdit = workspaceRoute('edit')
export const handleWorkspaceClose = workspaceRoute('close')
export const handleWorkspaceReopen = workspaceRoute('reopen')

export const handleCompletedThreads: RouteHandler = async (context) => {
  const { deps, url } = context
  if (!url.pathname.startsWith('/v1/mobile/') && !isLoopbackPeer(context.peer))
    return Response.json({ ok: false, outcome: 'loopback_required' }, { status: 403 })
  logThreadRequestId(context)
  try {
    if (url.searchParams.get('state') !== 'completed')
      throw new ThreadRequestError('completed_state_required')
    return Response.json(
      await createThreads(deps).completed(
        url.searchParams.get('cursor'),
        url.searchParams.get('fixtures') === 'include'
      )
    )
  } catch (error) {
    return workspaceRefusal(error, 'detail')
  }
}

export const handleDesktopThreads: RouteHandler = async (context) => {
  const { deps, url } = context
  if (!isLoopbackPeer(context.peer))
    return Response.json({ ok: false, outcome: 'loopback_required' }, { status: 403 })
  if (url.searchParams.get('state') === 'completed' || url.searchParams.get('v') !== '2')
    return handleCompletedThreads(context)
  logThreadRequestId(context)
  try {
    return Response.json(
      await createThreads(deps).active(
        url.searchParams.get('cursor'),
        url.searchParams.get('fixtures') === 'include',
        existingC2Service(deps)?.threadCards
      )
    )
  } catch (error) {
    return workspaceRefusal(error, 'detail')
  }
}

export const handleWorkspaceThought: RouteHandler = async (context) => {
  const { deps, params, url } = context
  if (!url.pathname.startsWith('/v1/mobile/') && !isLoopbackPeer(context.peer))
    return Response.json({ ok: false, outcome: 'loopback_required' }, { status: 403 })
  logThreadRequestId(context)
  const startedAt = performance.now()
  const timings: ThoughtSaveTimings = { attachmentsMs: 0, commentCommitMs: 0 }
  const project = params['project']
  let threadId = params['id'] ?? ''
  let requestId: string | undefined
  let status = 200
  try {
    if (project === undefined && !/^[TW]-\d{5,}$/.test(threadId))
      throw new ThreadRequestError('thread_not_found', 404)
    const service = createThreads(deps)
    const { raw, requestId: key } = await writeBody(context, 'thought')
    requestId = key
    const work = await service.client()
    const feedback = project === undefined ? undefined : await readAppFeedbackTarget(work, project)
    const thread = feedback?.thread ?? (await readThread(work, threadId))
    threadId = thread.id
    const mobile = url.pathname.startsWith('/v1/mobile/')
    const uploadIds = mobile ? parseThoughtImageUploads(raw['imageUploadIds']) : []
    const body = raw['body']
    if (typeof body !== 'string' || (!body.trim() && !uploadIds.length))
      throw new ThreadRequestError('body_required')
    const thoughtBody = feedback ? formatAppFeedbackBody(raw, body, feedback.projectTitle) : body
    // Serialize image publication with other saves, independent of the seat lifecycle.
    const result = await sequenceThread(deps.hrcClient ?? deps, `thought-save:${thread.id}`, () =>
      addWorkspaceThought(
        work,
        thread,
        key,
        thoughtBody,
        uploadIds,
        deps.mobileImageInputStore,
        timings,
        feedback?.projectId
      )
    )
    if (!mobile) return Response.json(result)
    const response = Response.json({ ...result, vestaWake: pendingVestaWake })
    deferVestaWake(
      { operation: 'thought', threadId: thread.id, requestId: key, commentId: result.comment.id },
      () =>
        service.wakeVestaForThought(
          work,
          thread.id,
          feedback ? `app-feedback/${feedback.projectId}/${key}` : key,
          result.comment
        )
    )
    return response
  } catch (error) {
    const response = workspaceRefusal(error, 'thought')
    status = response.status
    return response
  } finally {
    if (requestId)
      writeLogLine(
        {
          level: status < 400 ? 'info' : status < 500 ? 'warn' : 'error',
          component: 'acp-c2',
          event: 'thread.thought.save',
          data: {
            threadId,
            requestId,
            ...timings,
            totalMs: Math.round(performance.now() - startedAt),
            status,
          },
        },
        'stdout'
      )
  }
}

export const handleWorkspaceThoughtEdit: RouteHandler = async (context) => {
  const { deps, params } = context
  logThreadRequestId(context)
  const startedAt = performance.now()
  let threadId = params['id'] ?? ''
  const commentId = params['commentId'] ?? ''
  let requestId: string | undefined
  let response: Response
  try {
    if (!/^[TW]-\d{5,}$/.test(threadId)) throw new ThreadRequestError('thread_not_found', 404)
    const { raw, requestId: key, expectEtag } = await writeBody(context, 'thought-edit')
    requestId = key
    const body = raw['body']
    if (typeof body !== 'string') throw new ThreadRequestError('body_required')
    const uploadIds = parseThoughtImageUploads(raw['imageUploadIds'])
    const service = createThreads(deps)
    const work = await service.client()
    const thread = await readThread(work, threadId)
    threadId = thread.id
    const { wake, ...result } = await sequenceThread(
      deps.hrcClient ?? deps,
      `thought-save:${threadId}`,
      () =>
        service.editThought(work, thread, commentId, {
          requestId: key,
          expectEtag,
          body,
          uploadIds,
          store: deps.mobileImageInputStore,
        })
    )
    response = Response.json(wake ? { ...result, vestaWake: pendingVestaWake } : result, {
      status: result.ok ? 200 : 409,
    })
    if (wake)
      deferVestaWake({ operation: 'thought-edit', threadId, requestId: key, commentId }, () =>
        service.wakeVestaForThoughtEdit(work, threadId, key, wake)
      )
  } catch (error) {
    response = workspaceRefusal(error, 'thought-edit')
  }
  const { status } = response
  if (requestId)
    writeLogLine(
      {
        level: status < 400 ? 'info' : status < 500 ? 'warn' : 'error',
        component: 'acp-c2',
        event: 'thread.thought.edit',
        data: {
          threadId,
          commentId,
          requestId,
          totalMs: Math.round(performance.now() - startedAt),
          status,
        },
      },
      'stdout'
    )
  return response
}

function thoughtImageRoute(operation: 'thought-image-upload' | 'thought-image'): RouteHandler {
  return async ({ deps, params, request, url }) => {
    try {
      const id = params['id'] ?? ''
      const project = params['project']
      if (project === undefined && !/^[TW]-\d{5,}$/.test(id))
        throw new ThreadRequestError('thread_not_found', 404)
      const work = await createThreads(deps).client()
      const thread =
        project === undefined
          ? await readThread(work, id)
          : (await readAppFeedbackTarget(work, project)).thread
      if (operation === 'thought-image') {
        if (
          project === undefined &&
          url.searchParams.get('source') === 'note' &&
          !url.searchParams.has('commentId')
        )
          return await readThreadNoteImage(work, thread, params['attachmentId'] ?? '')
        return await readThoughtImage(
          work,
          thread,
          params['attachmentId'] ?? '',
          url.searchParams.get('commentId')
        )
      }
      if (!deps.mobileImageInputStore) throw new ThreadRequestError('upload_unavailable', 503)
      return await storeMobileImageUpload(
        request,
        deps.mobileImageInputStore,
        thoughtUploadScope(thread)
      )
    } catch (error) {
      return workspaceRefusal(error, operation)
    }
  }
}

export const handleWorkspaceThoughtImageUpload = thoughtImageRoute('thought-image-upload')
export const handleWorkspaceThoughtImage = thoughtImageRoute('thought-image')

export const handleThreadCreateImageUpload: RouteHandler = async ({
  deps,
  params,
  request,
  peer,
  url,
}) => {
  if (!url.pathname.startsWith('/v1/mobile/') && !isLoopbackPeer(peer))
    return Response.json({ ok: false, outcome: 'loopback_required' }, { status: 403 })
  try {
    const requestId = params['requestId']
    // The exchange ID and attempt travel as one percent-encoded path component.
    const [exchange, attempt, extra] = requestId?.split('/') ?? []
    if (
      !requestId ||
      !(
        validThreadRequestId(requestId) ||
        (exchange &&
          EXCHANGE_ID.test(exchange) &&
          attempt &&
          /^[1-9][0-9]*$/.test(attempt) &&
          Number.isSafeInteger(Number(attempt)) &&
          extra === undefined)
      )
    )
      throw new ThreadRequestError('requestId_required')
    if (!deps.mobileImageInputStore) throw new ThreadRequestError('upload_unavailable', 503)
    return await storeMobileImageUpload(
      request,
      deps.mobileImageInputStore,
      threadCreateUploadScope(requestId)
    )
  } catch (error) {
    return workspaceRefusal(error, 'thought-image-upload')
  }
}

export const handleAppFeedbackTarget: RouteHandler = async ({ deps, params }) => {
  let response: Response
  try {
    const work = await createThreads(deps).client()
    const { thread } = await readAppFeedbackTarget(work, params['project'] ?? '')
    response = Response.json({ ok: true, threadId: thread.id, title: thread.title })
  } catch (error) {
    response = workspaceRefusal(error, 'detail')
  }
  response.headers.set('Cache-Control', 'no-store')
  return response
}
