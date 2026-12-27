import { isLoopbackPeer } from '../routing/peer.js'
import type { RouteHandler } from '../routing/route-context.js'
import { messageWithImages } from './message-images.js'
import { object } from './thread-exchange-ledger.js'
import {
  askVesta,
  exchangePage,
  observeVestaBusy,
  parseAsk,
  vestaScope,
} from './thread-exchanges.js'
import { actOnProposal, linkExistingTask, parseProposalAction } from './thread-proposals.js'
import {
  ThreadRequestError,
  knownRefusal,
  missingThreadRecord,
  readThread,
  reason,
} from './thread-records.js'
import { logThreadRequestId, validThreadRequestId } from './thread-workspace-routes.js'
import { createThreads } from './threads.js'

type Operation = 'ask' | 'exchanges' | 'accept' | 'decline' | 'link'

function exchangeRefusal(error: unknown, requestId?: string) {
  const code = reason(error)
  const notThread = error instanceof ThreadRequestError && error.message === 'not_a_thread'
  const status = notThread
    ? 404
    : error instanceof ThreadRequestError
      ? error.status
      : error instanceof SyntaxError
        ? 400
        : missingThreadRecord(error)
          ? 404
          : /(?:COLLISION|CONFLICT|CLOSED)/.test(code)
            ? 409
            : knownRefusal(error) && !/(?:UNREACHABLE|UNAVAILABLE|TIMEOUT|INTERNAL)/.test(code)
              ? 400
              : 503
  const reasonCode = notThread
    ? 'thread_not_found'
    : error instanceof SyntaxError
      ? 'invalid_json'
      : status === 503
        ? 'owner_unavailable'
        : error instanceof ThreadRequestError
          ? error.message
          : code.toLowerCase()
  return Response.json(
    {
      ok: false,
      outcome: status === 409 ? 'conflict' : status === 503 ? 'unconfirmed' : 'refused',
      reason: reasonCode,
      ...(status === 503 && requestId ? { requestId } : {}),
    },
    { status }
  )
}

function exchangeRoute(operation: Operation): RouteHandler {
  return async (context) => {
    const { deps, params, request, url } = context
    if (!url.pathname.startsWith('/v1/mobile/') && !isLoopbackPeer(context.peer))
      return Response.json({ ok: false, outcome: 'loopback_required' }, { status: 403 })
    logThreadRequestId(context)
    let actionId: string | undefined
    try {
      const id = params['id'] ?? ''
      if (!/^[TW]-\d{5,}$/.test(id)) throw new ThreadRequestError('thread_not_found', 404)
      const threads = createThreads(deps)
      const work = await threads.client()
      const thread = await readThread(work, id)
      const vesta = vestaScope(deps.c2)
      if (operation === 'exchanges') {
        const [page, vestaBusy] = await Promise.all([
          exchangePage(work, thread, vesta, url.searchParams.get('cursor')),
          observeVestaBusy(deps.hrcClient, vesta),
        ])
        return Response.json({ ok: true, ...page, vestaBusy })
      }
      const body = object(await request.json())
      if (operation === 'ask') {
        const ask = parseAsk(body)
        actionId = ask.requestId
        const result = await askVesta(
          work,
          thread,
          vesta,
          ask,
          () => threads.workspace(id, true),
          // A second attempt after confirmed failure still references the first attempt's uploads.
          () =>
            messageWithImages(
              deps,
              { ...body, requestId: `${ask.exchangeId}/1` },
              `${vesta}/lane:main`,
              ask.text
            )
        )
        return Response.json(result, { status: result.ok ? 200 : 503 })
      }
      if (operation === 'link') {
        const { requestId, task } = body
        if (
          !validThreadRequestId(requestId) ||
          typeof task !== 'string' ||
          !/^T-\d{5,}$/.test(task)
        )
          throw new ThreadRequestError('invalid_link_request')
        actionId = requestId
        return Response.json(await linkExistingTask(work, thread, task, requestId))
      }
      const action = parseProposalAction(body, operation === 'decline')
      actionId = action.requestId
      const result = await actOnProposal(
        work,
        thread,
        vesta,
        action,
        operation === 'decline',
        (id, scope, key, text) =>
          threads.steerProposal(id, scope, key, text, deps.c2?.literalInputTimeoutMs)
      )
      return Response.json(result.body, { status: result.status })
    } catch (error) {
      return exchangeRefusal(error, actionId)
    }
  }
}

export const handleThreadAsk = exchangeRoute('ask')
export const handleThreadExchanges = exchangeRoute('exchanges')
export const handleThreadProposalAccept = exchangeRoute('accept')
export const handleThreadProposalDecline = exchangeRoute('decline')
export const handleThreadLink = exchangeRoute('link')
