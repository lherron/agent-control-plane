/**
 * Move a thread's own seat to the same agent in another project (R-01177, T-16332).
 *
 * The door rewrites the thread's binding records under their fences and puts the
 * thread's work on the new seat. It starts and archives nothing: the caller moves
 * the conversation with a seat handoff, summons the new seat, then calls again so
 * the work lands on the now-existing session. Every call is safe to repeat.
 */
import { isThreadVestaScope, requireFixtureMark } from './thread-bindings.js'
import type { ThreadContext } from './thread-context.js'
import { workspaceExtension } from './thread-extensions.js'
import { dedicatedThreadId, threadSeats, writeThreadWork } from './thread-hrc.js'
import { LANCE, ThreadRequestError, readThread } from './thread-records.js'

function agentOf(scope: string): string | undefined {
  return /^agent:([^:]+):/.exec(scope)?.[1]
}

export async function rebindThreadSeat(
  ctx: ThreadContext,
  id: string,
  body: { seat?: string | null; expectEtag: number }
) {
  const target = body.seat
  if (typeof target !== 'string' || dedicatedThreadId(target) !== id)
    throw new ThreadRequestError('seat_must_be_dedicated_scope_for_thread')
  const work = await ctx.client()
  const thread = await readThread(work, id)
  await requireFixtureMark(work, thread)
  if (thread.state !== 'open') throw new ThreadRequestError('thread_closed', 409)

  const seat = await workspaceExtension(work, id, 'seat')
  const from = seat?.body['scopeRef']
  if (!seat || typeof from !== 'string' || dedicatedThreadId(from) !== id)
    throw new ThreadRequestError('no_own_seat', 409)
  if (agentOf(from) !== agentOf(target)) throw new ThreadRequestError('seat_agent_must_match')

  const alreadyBound = from === target
  if (!alreadyBound) {
    if (seat.etag !== body.expectEtag)
      return {
        ok: false,
        outcome: 'conflict',
        threadId: id,
        seatScopeRef: from,
        seatEtag: seat.etag,
      }
    const [old] = await threadSeats(ctx.host(), from)
    if (old?.runtimeStatus === 'busy' || old?.runtimeStatus === 'starting')
      return { ok: false, outcome: 'seat_refused', reason: 'old_seat_busy', threadId: id }
  }

  let seatEtag = seat.etag
  if (!alreadyBound) {
    const { ext } = await work.wrkq.ext.put({
      subject: { task: id },
      ns: 'acp',
      kind: 'thread',
      id: 'seat',
      body: { ...seat.body, scopeRef: target },
      ifMatch: seat.etag,
      principalRef: LANCE,
    })
    seatEtag = ext.etag
  }

  let companion: 'moved' | 'unchanged' | 'none' = 'none'
  const vesta = await workspaceExtension(work, id, 'vesta')
  const vestaScope = vesta?.body['scopeRef']
  if (vesta && typeof vestaScope === 'string') {
    companion = 'unchanged'
    // A Vesta companion elsewhere follows a Vesta seat; a repeat call finds it already moved.
    if (
      vestaScope !== target &&
      isThreadVestaScope(vestaScope, id) &&
      isThreadVestaScope(target, id)
    ) {
      await work.wrkq.ext.put({
        subject: { task: id },
        ns: 'acp',
        kind: 'thread',
        id: 'vesta',
        body: { ...vesta.body, scopeRef: target },
        ifMatch: vesta.etag,
        principalRef: LANCE,
      })
      companion = 'moved'
    }
  }

  // The old seat keeps its session; only its claim on this thread's work goes.
  let oldWorkCleared = false
  if (!alreadyBound) {
    for (const old of await threadSeats(ctx.host(), from, true)) {
      if (old.work?.kind === 'workstream' && old.work.workstreamId === id) {
        await writeThreadWork(ctx.host(), from, { kind: 'none' }, old.workEtag)
        oldWorkCleared = true
      }
    }
  }

  const [fresh] = await threadSeats(ctx.host(), target)
  let workAttached = false
  if (fresh) {
    await writeThreadWork(ctx.host(), target, { kind: 'workstream', workstreamId: id })
    workAttached = true
  }

  return {
    ok: true,
    outcome: alreadyBound ? 'already_bound' : 'rebound',
    threadId: id,
    from,
    seatScopeRef: target,
    seatEtag,
    companion,
    oldWorkCleared,
    workAttached,
  }
}
