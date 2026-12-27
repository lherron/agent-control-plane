import { createHash } from 'node:crypto'
import { HrcDomainError } from 'hrc-core'
import { canonicalRequest } from '../handlers/mobile-input-outcomes.js'
import { deliverRemoteMobileInput } from '../handlers/mobile-remote-input.js'
import type { MobileImageInputStore } from '../mobile-image-input-store.js'
import { isLoopbackPeer } from '../routing/peer.js'
import type { RouteContext, RouteHandler } from '../routing/route-context.js'
import { SeatRestartRefusal, routeAnswers } from '../seat-restart-client.js'
import { renderImageMessage } from './message-images.js'
import { threadCreateUploadScope } from './thread-note-images.js'
import { deferVestaWake } from './thread-open.js'
import { ThreadRequestError, readThread, unlessMissing } from './thread-records.js'
import { sequenceThread } from './thread-sequence.js'
import { parseThoughtImageUploads } from './thread-thought-images.js'
import { parseFixture, validThreadRequestId } from './thread-workspace-routes.js'
import { addWorkspaceThought } from './thread-workspace-rows.js'
import { createThreads } from './threads.js'

// Keep operator seat preferences independent of the router's candidate descriptions.
async function mainAgents(deps: RouteContext['deps']) {
  const work = await createThreads(deps).client()
  const policy = await unlessMissing(
    work.wrkq.ext.show({
      subject: { container: 'P-00918' },
      ns: 'route',
      kind: 'policy',
      id: 'main',
    })
  )
  const agents = new Map<string, string>()
  for (const [slug, agent] of Object.entries(policy?.ext.body ?? {})) {
    if (typeof agent !== 'string' || !/^[\w.-]+$/.test(agent))
      throw new ThreadRequestError('invalid_main_agent', 503)
    agents.set(slug, agent)
  }
  return agents
}

type Fields = Record<string, unknown>
function fingerprint(value: Fields) {
  return createHash('sha256').update(canonicalRequest(value)).digest('hex')
}
function object(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ThreadRequestError('invalid_request')
  return value as Fields
}
function destination(deps: RouteContext['deps'], id: unknown, overrides?: Map<string, string>) {
  if (typeof id !== 'string') throw new ThreadRequestError('destination_required')
  const thread = /^thread:([WT]-\d+)$/.exec(id)?.[1]
  if (thread) return { id, thread, displayName: thread }
  const named = /^seat:([\w.-]+)@([\w.-]+):([\w.-]+)$/.exec(id)
  const project = named?.[2] ?? /^(?:main|new):([\w.-]+)$/.exec(id)?.[1]
  if (!project && id !== 'new:') throw new ThreadRequestError('invalid_destination')
  const admin = project ? deps.adminStore.projects.get(project) : undefined
  if (id.startsWith('new:'))
    return {
      id,
      project,
      displayName: project ? `New thread · ${admin?.displayName ?? project}` : 'New thread',
    }
  if (!project) throw new ThreadRequestError('project_required')
  const agent = named?.[1] ?? overrides?.get(project) ?? admin?.defaultAgentId ?? 'mable'
  const task = named?.[3] ?? 'primary'
  const seat = `${agent}@${project}:${task}`
  return {
    id,
    seat,
    displayName: seat,
    sessionRef: `agent:${agent}:project:${project}:task:${task}/lane:main`,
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
          const agents = destinations.some((d) => object(d)['type'] === 'main_seat')
            ? await mainAgents(deps)
            : undefined
          result['destinations'] = destinations.map((item) => {
            const d = object(item)
            const resolved = destination(deps, d['id'], agents)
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

type Target = { sessionRef: string; hostSessionId: string; generation: number }
async function resolveTarget(
  deps: RouteContext['deps'],
  sessionRef: string,
  hasImages: boolean
): Promise<Target> {
  const hrc = deps.hrcClient
  if (!hrc) throw new ThreadRequestError('hrc_unavailable', 503)
  const current = await hrc.resolveSession({ sessionRef })
  // Seat image references are paths in this ACP's local upload spool.
  if (hasImages && current.found && current.homeNodeId)
    throw new ThreadRequestError('remote_seat_images_unsupported', 422)
  const prior = current.session?.lastAppliedIntentJson
  if (current.found && current.session.status === 'active' && prior) {
    return { sessionRef, hostSessionId: current.hostSessionId, generation: current.generation }
  }
  // A bare session has no launch intent. HRC also selects the successor of an
  // archived conversation here, before we persist the first delivery fence.
  if (!hrc.ensureTarget) throw new ThreadRequestError('seat_unavailable', 503)
  const runtimeIntent =
    prior ??
    (
      await hrc.resolveRuntimeIntent({
        scopeRef: sessionRef.split('/lane:')[0] as string,
        runMode: 'task',
        interactive: true,
        preferredMode: 'headless',
      })
    ).intent
  const target = await hrc.ensureTarget({ sessionRef, runtimeIntent })
  if (!target.activeHostSessionId || !target.generation)
    throw new ThreadRequestError('seat_unavailable', 503)
  return { sessionRef, hostSessionId: target.activeHostSessionId, generation: target.generation }
}

async function deliver(input: Input, raw: Fields) {
  const { deps, store, draft, hash } = input
  const { requestId, text, uploadIds, context } = draft
  const id = raw['destination']
  const fixture = parseFixture(raw['fixture'])
  const pickRef = raw['pickRef'] ?? null
  const signature = fingerprint({ hash, destination: id, pickRef, fixture })
  let row = store.routeSend(requestId)
  const agents =
    !row && typeof id === 'string' && id.startsWith('main:') ? await mainAgents(deps) : undefined
  const accepted = destination(deps, id, agents)
  if (!row) {
    const pick = typeof pickRef === 'string' ? store.routePick(pickRef, hash) : null
    if (pickRef !== null && !pick) throw new ThreadRequestError('pick_mismatch', 409)
    let target: Target | undefined
    if (accepted.sessionRef) {
      try {
        target = await resolveTarget(deps, accepted.sessionRef, uploadIds.length > 0)
      } catch (error) {
        // No message has been attempted or reserved yet.
        const reason =
          error instanceof HrcDomainError
            ? error.code
            : error instanceof ThreadRequestError
              ? error.message
              : 'seat_unavailable'
        return Response.json(
          { ok: false, outcome: 'refused', destination: accepted.id, reason },
          {
            status:
              error instanceof ThreadRequestError
                ? error.status
                : error instanceof HrcDomainError
                  ? 422
                  : 503,
          }
        )
      }
    }
    row = store.reserveRoute(
      requestId,
      signature,
      { pick, context, imageUploadIds: uploadIds, destination: accepted.id },
      target
    )
  }
  if (!row || row.fingerprint !== signature)
    throw new ThreadRequestError('request_id_conflict', 409)
  if (row.receipt) return Response.json(JSON.parse(row.receipt))
  const done = (data: Fields) => {
    const result = { ok: true, destination: accepted.id, ...data }
    store.finishRoute(requestId, result)
    return Response.json(result)
  }
  const key = `route-${fingerprint({ requestId })}`
  if (row.target) {
    const target = JSON.parse(row.target) as Target
    const { hostSessionId, sessionRef, generation } = target
    const hrc = deps.hrcClient
    if (!hrc) throw new ThreadRequestError('hrc_unavailable', 503)
    const saved = store.lookup(hostSessionId, key)
    if (saved?.outcome.state !== 'accepted') {
      const message = saved?.outcome.text ?? renderImageMessage(text, imagePaths(input))
      await deliverRemoteMobileInput(
        hrc,
        store,
        hostSessionId,
        {
          sessionRef,
          text: message.trim(),
          fences: { expectedHostSessionId: hostSessionId, expectedGeneration: generation },
        },
        key
      )
    }
    const record = store.lookup(hostSessionId, key)
    if (record?.outcome.state === 'accepted')
      return done({ ...target, outcome: 'delivered', clientInputId: key, runId: record.ownerRunId })
    const state = record?.outcome.state
    return Response.json(
      {
        ok: false,
        ...target,
        destination: accepted.id,
        outcome: state === 'not_admitted' || state === 'refused' ? state : 'uncertain',
      },
      { status: state === 'refused' ? 422 : 503 }
    )
  }
  const threads = createThreads(deps)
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
    deferVestaWake(
      { operation: 'thought', threadId, requestId: key, commentId: result.comment.id },
      () => threads.wakeVestaForThought(work, threadId, key, result.comment)
    )
    return done({ outcome: 'delivered', threadId, commentId: result.comment.id })
  }
  const title = text.trim().split(/\s+/).slice(0, 10).join(' ').slice(0, 100) || '[Attached images]'
  const created = await threads.createMobile({
    requestId,
    title,
    note: text,
    uploadIds,
    imageStore: store,
    ...(accepted.project ? { routedProject: accepted.project } : {}),
    ...(fixture ? { fixture } : {}),
  })
  if (!created.ok || !('threadId' in created))
    return Response.json({ ...created, destination: accepted.id }, { status: 503 })
  return done({
    outcome: 'created',
    threadId: created.threadId,
    seatScopeRef: `agent:vesta:project:${accepted.project ?? 'c2'}:task:${created.threadId}`,
  })
}
