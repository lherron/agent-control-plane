import type { KernelCaller } from '../kernel-client.js'
import { isLoopbackPeer } from '../routing/peer.js'
import type { RouteHandler } from '../routing/route-context.js'
import { ThreadRequestError, knownRefusal, reason } from './thread-records.js'
import {
  handleWorkspaceDetail,
  logThreadRequestId,
  parseFixture,
  validThreadRequestId,
} from './thread-workspace-routes.js'
import { createThreads } from './threads.js'

/** The seat behind `acp c2 thread rebind`, which names itself. Anyone else here is Lance. */
function callerSeat(request: Request): KernelCaller | undefined {
  const scopeRef = request.headers.get('x-acp-caller-scope')
  const agent = /^agent:([^:]+):/.exec(scopeRef ?? '')?.[1]
  return scopeRef && agent ? { principalRef: `agent:${agent}`, scopeRef } : undefined
}

function route(
  operation: 'read' | 'options' | 'create' | 'edit' | 'open' | 'close' | 'rebind'
): RouteHandler {
  return async (context) => {
    if (!isLoopbackPeer(context.peer))
      return Response.json({ ok: false, outcome: 'loopback_required' }, { status: 403 })
    logThreadRequestId(context)
    if (operation === 'read' && context.url.searchParams.get('v') === '2')
      return handleWorkspaceDetail(context)
    const service = createThreads(context.deps)
    const id = context.params['id'] ?? ''
    try {
      if (operation === 'read') return Response.json({ ok: true, thread: await service.read(id) })
      if (operation === 'options')
        return Response.json(
          await service.options(context.url.searchParams.get('project') ?? undefined)
        )
      const raw: unknown = await context.request.json()
      if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new ThreadRequestError('body_must_be_object')
      const b = raw as Record<string, unknown>
      if (!validThreadRequestId(b['requestId'])) throw new ThreadRequestError('requestId_required')
      for (const key of ['project', 'agent', 'prompt', 'title', 'note', 'outcome']) {
        if (b[key] !== undefined && typeof b[key] !== 'string')
          throw new ThreadRequestError(`${key}_must_be_string`)
      }
      if (b['seat'] !== undefined && b['seat'] !== null && typeof b['seat'] !== 'string')
        throw new ThreadRequestError('seat_must_be_string_or_null')
      if (
        (operation === 'edit' || operation === 'close' || operation === 'rebind') &&
        (!Number.isSafeInteger(b['expectEtag']) || Number(b['expectEtag']) < 1)
      )
        throw new ThreadRequestError('expectEtag_required')
      if (b['wakeVesta'] !== undefined && typeof b['wakeVesta'] !== 'boolean')
        throw new ThreadRequestError('wakeVesta_must_be_boolean')
      const input = b as {
        requestId: string
        expectEtag: number
        title?: string
        note?: string
        seat?: string | null
        project?: string
        agent?: string
        prompt?: string
        outcome?: string
        wakeVesta?: boolean
      }
      const fixture = operation === 'create' ? parseFixture(b['fixture']) : undefined
      if (operation === 'rebind') {
        const result = await service.rebind(id, input, callerSeat(context.request))
        return Response.json(result, { status: result.outcome === 'conflict' ? 409 : 200 })
      }
      if (operation === 'close') {
        const result = await service.close(id, input, { workspace: input.outcome !== undefined })
        return Response.json(result, { status: result.outcome === 'conflict' ? 409 : 200 })
      }
      const result =
        operation === 'create'
          ? await service.create({
              ...input,
              ...(fixture ? { fixture } : {}),
            })
          : operation === 'edit'
            ? await service.edit(id, input)
            : await service.open(id, input.requestId)
      return Response.json(result, { status: result.outcome === 'conflict' ? 409 : 200 })
    } catch (error) {
      if (error instanceof ThreadRequestError && error.message === 'request_id_conflict')
        return Response.json(
          { ok: false, outcome: 'conflict', reason: error.message },
          { status: 409 }
        )
      const refused =
        error instanceof ThreadRequestError || error instanceof SyntaxError || knownRefusal(error)
      return Response.json(
        { ok: false, outcome: refused ? 'refused' : 'unknown_outcome', reason: reason(error) },
        { status: refused ? 400 : 503 }
      )
    }
  }
}
export const handleThreadOptions = route('options')
export const handleThreadRead = route('read')
export const handleThreadCreate = route('create')
export const handleThreadEdit = route('edit')
export const handleThreadOpen = route('open')
export const handleThreadClose = route('close')
export const handleThreadRebind = route('rebind')
