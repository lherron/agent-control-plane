import { createHash } from 'node:crypto'
import { loadWrkqProjectRegistry } from '../handlers/agent-inspection.js'
import { canonicalRequest } from '../handlers/mobile-input-outcomes.js'
import type { MobileImageInputStore } from '../mobile-image-input-store.js'
import { isLoopbackPeer } from '../routing/peer.js'
import type { RouteContext, RouteHandler } from '../routing/route-context.js'
import { SeatRestartRefusal, routeAnswers } from '../seat-restart-client.js'
import { DEFAULT_MAIN_AGENT, readMainAgents } from './main-agents.js'
import { renderImageMessage } from './message-images.js'
import { type Answer, unsent } from './routed-delivery.js'
import { threadCreateUploadScope } from './thread-note-images.js'
import { ThreadRequestError, readThread } from './thread-records.js'
import { ThreadsUnavailable } from './thread-requests.js'
import { sequenceThread } from './thread-sequence.js'
import { parseThoughtImageUploads } from './thread-thought-images.js'
import { parseFixture, validThreadRequestId } from './thread-workspace-routes.js'
import { addWorkspaceThought } from './thread-workspace-rows.js'
import { createThreads } from './threads.js'

type Fields = Record<string, unknown>
function fingerprint(value: Fields) {
  return createHash('sha256').update(canonicalRequest(value)).digest('hex')
}
function object(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ThreadRequestError('invalid_request')
  return value as Fields
}
/** wrkq's project titles. A destination falls back to the project's id without them. */
async function projectTitles(deps: RouteContext['deps']) {
  const registry = await createThreads(deps)
    .client()
    .then(loadWrkqProjectRegistry)
    .catch(() => [])
  return new Map(registry.map(({ slug, title }) => [slug, title]))
}
async function mainAgents(deps: RouteContext['deps']) {
  return readMainAgents(await createThreads(deps).client())
}
function destination(
  id: unknown,
  agents?: Map<string, string>,
  titles?: Map<string | undefined, string | null | undefined>
) {
  if (typeof id !== 'string') throw new ThreadRequestError('destination_required')
  const thread = /^thread:([WT]-\d+)$/.exec(id)?.[1]
  if (thread) return { id, thread, displayName: thread }
  const named = /^seat:([\w.-]+)@([\w.-]+):([\w.-]+)$/.exec(id)
  const project = named?.[2] ?? /^(?:main|new):([\w.-]+)$/.exec(id)?.[1]
  if (!project && id !== 'new:') throw new ThreadRequestError('invalid_destination')
  if (id.startsWith('new:'))
    return {
      id,
      project,
      displayName: project ? `New thread · ${titles?.get(project) || project}` : 'New thread',
    }
  if (!project) throw new ThreadRequestError('project_required')
  const agent = named?.[1] ?? agents?.get(project) ?? DEFAULT_MAIN_AGENT
  const task = named?.[3] ?? 'primary'
  const seat = `${agent}@${project}:${task}`
  return {
    id,
    seat,
    displayName: seat,
  }
}

function route(send: boolean): RouteHandler {
  return async ({ request, deps, peer, url }) => {
    if (!url.pathname.startsWith('/v1/mobile/') && !isLoopbackPeer(peer))
      return Response.json({ ok: false, reason: 'loopback_required' }, { status: 403 })
    try {
      const store = deps.mobileImageInputStore
      if (!store) throw new ThreadRequestError('input_store_unavailable', 503)
      const raw = object(await request.json().catch(() => null))
      const { requestId, text } = raw
      const uploadIds = parseThoughtImageUploads(raw['imageUploadIds'])
      if (
        !validThreadRequestId(requestId) ||
        typeof text !== 'string' ||
        (!text.trim() && !uploadIds.length)
      )
        throw new ThreadRequestError('invalid_draft')
      const context: Record<string, string> = {}
      const source = object(raw['context'] ?? {})
      for (const name of ['app', 'screen', 'project', 'seat', 'thread']) {
        const value = source[name]
        if (value === undefined || value === null) continue
        if (typeof value !== 'string' || value.length > 512 || value.includes('\0'))
          throw new ThreadRequestError('invalid_context')
        context[name] = value
      }
      const draft = { requestId, text, uploadIds, context }
      const input = { deps, store, draft, hash: fingerprint(draft) }
      if (!send) return pick(input)
      return await sequenceThread(store, `route:${requestId}`, () => deliver(input, raw))
    } catch (error) {
      if (error instanceof ThreadRequestError)
        return Response.json({ ok: false, reason: error.message }, { status: error.status })
      return Response.json({ ok: false, outcome: 'uncertain' }, { status: 503 })
    }
  }
}
export const handleRoutePick = route(false)
export const handleRouteSend = route(true)
type Input = {
  deps: RouteContext['deps']
  store: MobileImageInputStore
  draft: { requestId: string; text: string; uploadIds: string[]; context: Record<string, string> }
  hash: string
}
function imagePaths({ store, draft }: Input) {
  return draft.uploadIds.map((id) => {
    const path = store.routeImagePath(threadCreateUploadScope(draft.requestId), id)
    if (!path) throw new ThreadRequestError('image_not_found', 404)
    return path
  })
}
function pick(input: Input) {
  const { deps, draft, store, hash } = input
  const args = {
    text: draft.text,
    images: imagePaths(input),
    draft: draft.requestId,
    ...draft.context,
  }
  const abort = new AbortController()
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (value: unknown) => {
        if (!abort.signal.aborted)
          controller.enqueue(new TextEncoder().encode(`${JSON.stringify(value)}\n`))
      }
      try {
        for await (const result of routeAnswers(args, abort.signal)) {
          if (abort.signal.aborted) return
          const destinations = result['destinations']
          if (!Array.isArray(destinations)) break
          const [agents, titles] = await Promise.all([
            destinations.some((d) => object(d)['type'] === 'main_seat')
              ? mainAgents(deps)
              : undefined,
            destinations.some((d) => String(object(d)['id']).startsWith('new:'))
              ? projectTitles(deps)
              : undefined,
          ])
          result['destinations'] = destinations.map((item) => {
            const d = object(item)
            const resolved = destination(d['id'], agents, titles)
            return {
              ...d,
              displayName: d['title'] || resolved.displayName,
              ...(resolved.seat ? { seat: resolved.seat } : {}),
            }
          })
          const pickRef = store.saveRoutePick(hash, result)
          emit({ ok: true, result: { ...result, pickRef } })
          if (result['final'] === true) return
        }
        emit({ ok: false, reason: 'pick_failed' })
      } catch (error) {
        emit(
          error instanceof SeatRestartRefusal
            ? { ok: false, reason: error.code, detail: error.detail['reason'] }
            : { ok: false, reason: 'pick_failed' }
        )
      } finally {
        if (!abort.signal.aborted) controller.close()
      }
    },
    cancel() {
      abort.abort()
    },
  })
  return new Response(stream, {
    headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' },
  })
}

async function deliver(input: Input, raw: Fields) {
  const { deps, store, draft, hash } = input
  const { requestId, text, uploadIds, context } = draft
  const id = raw['destination']
  const fixture = parseFixture(raw['fixture'])
  const pickRef = raw['pickRef'] ?? null
  const signature = fingerprint({ hash, destination: id, pickRef, fixture })
  const accepted = destination(id)
  const saved = store.routeSend(requestId)
  const threads = createThreads(deps, 'mobile')
  let row = saved
  if (!row) {
    const pick = typeof pickRef === 'string' ? store.routePick(pickRef, hash) : null
    if (pickRef !== null && !pick) throw new ThreadRequestError('pick_mismatch', 409)
    // A repeat needs the same words, even after the uploads have expired.
    const message =
      accepted.seat && uploadIds.length ? renderImageMessage(text, imagePaths(input)) : undefined
    row = store.reserveRoute(requestId, signature, {
      pick,
      context,
      imageUploadIds: uploadIds,
      destination: accepted.id,
      message,
    })
  }
  if (!row || row.fingerprint !== signature)
    throw new ThreadRequestError('request_id_conflict', 409)
  if (row.receipt) return Response.json(JSON.parse(row.receipt))
  const answer = ({ status, body, unsent }: Answer) => {
    if (unsent && !saved) store.releaseRoute(requestId)
    return Response.json(body, { status })
  }
  if (accepted.seat || (!accepted.thread && !uploadIds.length)) {
    const { message } = JSON.parse(row.decision) as { message?: string }
    return answer(
      await threads.deliver(
        {
          requestId,
          destination: accepted.id,
          text: message ?? renderImageMessage(text, imagePaths(input)),
          ...(accepted.seat && uploadIds.length ? { localFiles: true } : {}),
          ...(!accepted.seat && fixture ? { fixture } : {}),
        },
        saved !== null
      )
    )
  }
  const done = (data: Fields) => {
    const result = { ok: true, destination: accepted.id, ...data }
    store.finishRoute(requestId, result)
    return Response.json(result)
  }
  const key = `route-${fingerprint({ requestId })}`
  if (accepted.thread) {
    const threadId = accepted.thread
    const work = await threads.client()
    const result = await sequenceThread(
      deps.hrcClient ?? deps,
      `thought-save:${threadId}`,
      async () => {
        const thread = await readThread(work, threadId)
        if (thread.state !== 'open') throw new ThreadRequestError('thread_closed', 409)
        return addWorkspaceThought(
          work,
          thread,
          key,
          text,
          uploadIds,
          store,
          { attachmentsMs: 0, commentCommitMs: 0 },
          undefined,
          threadCreateUploadScope(requestId)
        )
      }
    )
    return done({ outcome: 'delivered', threadId, commentId: result.comment.id })
  }
  const title = text.trim().split(/\s+/).slice(0, 10).join(' ').slice(0, 100) || '[Attached images]'
  const created = await threads
    .createMobile({
      requestId,
      title,
      note: text,
      uploadIds,
      imageStore: store,
      ...(accepted.project ? { routedProject: accepted.project } : {}),
      ...(fixture ? { fixture } : {}),
    })
    .catch((error) => {
      if (error instanceof ThreadsUnavailable && !saved) return null
      throw error
    })
  if (!created) return answer(unsent(accepted.id))
  if (!created.ok || !('threadId' in created))
    return Response.json({ ...created, destination: accepted.id }, { status: 503 })
  return done({
    outcome: 'created',
    threadId: created.threadId,
    seatScopeRef: `agent:vesta:project:${accepted.project ?? 'c2'}:task:${created.threadId}`,
  })
}
