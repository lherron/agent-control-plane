import type { RouteHandler } from '../routing/route-context.js'
import {
  ThreadRequestError,
  createThreads,
  knownRefusal,
  missingThreadRecord,
  reason,
} from './threads.js'

function mobileThreadRoute(
  operation: 'list' | 'read' | 'options' | 'create' | 'open'
): RouteHandler {
  return async ({ deps, params, url, request, mobileDeviceId, logFields }) => {
    const threads = createThreads(deps)
    const id = params['id'] ?? ''
    try {
      if (operation === 'list') return Response.json({ ok: true, threads: await threads.list() })
      if (operation === 'read') return Response.json({ ok: true, thread: await threads.detail(id) })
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
      if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(requestId))
        throw new ThreadRequestError('requestId_required')

      if (operation === 'open') {
        const result = await threads.openNavigable(id, requestId)
        return Response.json(result, {
          status: result.ok ? 200 : result.outcome === 'unknown_outcome' ? 503 : 400,
        })
      }

      const project = body['project']
      const agent = body['agent']
      const title = body['title']
      const note = body['note']
      if (typeof project !== 'string' || !project.trim())
        throw new ThreadRequestError('project_required')
      if (typeof agent !== 'string' || !agent.trim()) throw new ThreadRequestError('agent_required')
      if (typeof title !== 'string' || !title.trim()) throw new ThreadRequestError('title_required')
      if (note !== undefined && typeof note !== 'string')
        throw new ThreadRequestError('note_must_be_string')
      const result = await threads.create(
        {
          requestId,
          project: project.trim(),
          agent: agent.trim(),
          prompt: note?.trim() || title.trim(),
        },
        title.trim()
      )
      if (result.ok || 'created' in result) return Response.json(result)
      return Response.json(result, { status: 400 })
    } catch (error) {
      if ((operation === 'open' || operation === 'read') && missingThreadRecord(error))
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
            outcome: error.status === 409 ? 'conflict' : 'refused',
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
