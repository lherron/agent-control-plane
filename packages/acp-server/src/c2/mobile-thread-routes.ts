import { mobileUnauthorizedResponse } from '../mobile-auth/gate.js'
import { MOBILE_IMAGE_INPUT } from '../mobile-image-input-store.js'
import type { RouteContext, RouteHandler } from '../routing/route-context.js'
import { existingC2Service } from './controller-host.js'
import { ThreadRequestError, knownRefusal, missingThreadRecord, reason } from './thread-records.js'
import { parseThoughtImageUploads } from './thread-thought-images.js'
import {
  handleCompletedThreads,
  handleWorkspaceDetail,
  logThreadRequestId,
  parseFixture,
  validThreadRequestId,
} from './thread-workspace-routes.js'
import { createThreads } from './threads.js'

async function createThreadResponse(
  { deps, mobileDeviceId }: RouteContext,
  threads: ReturnType<typeof createThreads>,
  requestId: string,
  body: Record<string, unknown>
): Promise<Response> {
  const project = body['project']
  const agent = body['agent']
  const title = body['title']
  const note = body['note']
  const fixture = parseFixture(body['fixture'])
  let selectors: { project: string; agent: string } | undefined
  if (project !== undefined || agent !== undefined) {
    if (typeof project !== 'string' || !project.trim())
      throw new ThreadRequestError('project_required')
    if (typeof agent !== 'string' || !agent.trim()) throw new ThreadRequestError('agent_required')
    selectors = { project: project.trim(), agent: agent.trim() }
  }
  if (typeof title !== 'string' || !title.trim()) throw new ThreadRequestError('title_required')
  if (note !== undefined && typeof note !== 'string')
    throw new ThreadRequestError('note_must_be_string')
  const images = body['imageUploadIds']
  if (Array.isArray(images) && images.length > MOBILE_IMAGE_INPUT.maxImagesPerInput)
    throw new ThreadRequestError('too_many_images')
  const uploadIds = parseThoughtImageUploads(images)
  if (uploadIds.length && !mobileDeviceId) return mobileUnauthorizedResponse()
  const result = await threads.createMobile({
    requestId,
    title: title.trim(),
    note: note?.trim() ?? '',
    ...(selectors ? { selectors } : {}),
    ...(fixture ? { fixture } : {}),
    ...(uploadIds.length ? { uploadIds, imageStore: deps.mobileImageInputStore } : {}),
  })
  if (result.ok || 'created' in result) return Response.json(result)
  return Response.json(result, { status: 400 })
}

function mobileThreadRoute(
  operation: 'list' | 'read' | 'options' | 'create' | 'open' | 'vesta-open'
): RouteHandler {
  return async (context) => {
    const { deps, params, url, request, mobileDeviceId, logFields } = context
    logThreadRequestId(context)
    if (operation === 'read' && url.searchParams.get('v') === '2')
      return handleWorkspaceDetail(context)
    const threads = createThreads(deps)
    const id = params['id'] ?? ''
    try {
      if (operation === 'list' && url.searchParams.get('state') === 'completed')
        return handleCompletedThreads(context)
      if (operation === 'list')
        return Response.json({
          ok: true,
          threads: await threads.list(url.searchParams.get('fixtures') === 'include', {
            readCards: existingC2Service(deps)?.threadCards,
            logFields,
            legacy: url.searchParams.get('v') !== '2',
          }),
        })
      if (operation === 'read')
        return Response.json({
          ok: true,
          thread: await threads.detail(id, existingC2Service(deps)?.threadCards),
        })
      if (operation === 'options')
        return Response.json(
          await threads.creationOptions(url.searchParams.get('project') ?? undefined)
        )

      if (mobileDeviceId) logFields?.({ mobileDeviceId })
      const raw: unknown = await request.json()
      if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new ThreadRequestError('body_must_be_object')
      const body = raw as Record<string, unknown>
      const requestId = body['requestId']
      if (!validThreadRequestId(requestId)) throw new ThreadRequestError('requestId_required')

      if (operation === 'open' || operation === 'vesta-open') {
        const result =
          operation === 'open'
            ? await threads.openNavigable(id, requestId)
            : await threads.openVestaNavigable(id, requestId)
        return Response.json(result, {
          status: result.ok ? 200 : result.outcome === 'unknown_outcome' ? 503 : 400,
        })
      }

      return await createThreadResponse(context, threads, requestId, body)
    } catch (error) {
      if (
        (operation === 'open' || operation === 'vesta-open' || operation === 'read') &&
        missingThreadRecord(error)
      )
        return Response.json(
          { ok: false, outcome: 'refused', reason: 'thread_not_found' },
          { status: 404 }
        )
      if (operation === 'create' && reason(error) === 'WRKQ_CONFLICT')
        return Response.json(
          { ok: false, outcome: 'conflict', reason: 'request_id_conflict' },
          { status: 409 }
        )
      if (error instanceof ThreadRequestError)
        return Response.json(
          {
            ok: false,
            outcome:
              error.status === 503
                ? 'unknown_outcome'
                : error.status === 409
                  ? 'conflict'
                  : 'refused',
            reason: error.message,
          },
          { status: error.status }
        )
      if (error instanceof SyntaxError)
        return Response.json(
          { ok: false, outcome: 'refused', reason: 'invalid_json' },
          { status: 400 }
        )
      if (knownRefusal(error))
        return Response.json(
          { ok: false, outcome: 'refused', reason: reason(error) },
          { status: 400 }
        )
      return Response.json(
        { ok: false, outcome: 'unknown_outcome', reason: 'thread_service_unavailable' },
        { status: 503 }
      )
    }
  }
}

export const handleMobileThreadList = mobileThreadRoute('list')
export const handleMobileThreadRead = mobileThreadRoute('read')
export const handleMobileThreadOptions = mobileThreadRoute('options')
export const handleMobileThreadCreate = mobileThreadRoute('create')
export const handleMobileThreadOpen = mobileThreadRoute('open')
export const handleMobileThreadVestaOpen = mobileThreadRoute('vesta-open')
