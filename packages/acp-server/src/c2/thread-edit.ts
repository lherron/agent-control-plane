import { requireFixtureMark, seatRecord } from './thread-bindings.js'
import { bindBookmark, mailThreadSeat, preflightSeat } from './thread-bookmarks.js'
import type { ThreadContext } from './thread-context.js'
import { threadSeats, writeThreadWork } from './thread-hrc.js'
/** Editing a thread: title and note under the owner fence, and moving its bookmark. */
import { readThreadView } from './thread-reads.js'
import { LANCE, ThreadRequestError, ownerConflict, readThread, reason } from './thread-records.js'

export async function editThread(
  ctx: ThreadContext,
  selector: string,
  body: {
    requestId: string
    expectEtag: number
    title?: string
    note?: string
    seat?: string | null
  }
) {
  const work = await ctx.client()
  const thread = await readThread(work, selector)
  const id = thread.id
  if (body.seat !== undefined) await requireFixtureMark(work, thread)
  const own = await seatRecord(work, id)
  if (own && body.seat !== undefined) throw new ThreadRequestError('own_seat_cannot_change')
  let newWorkEtag: number | undefined
  if (body.seat) {
    const check = await preflightSeat(ctx, body.seat, id)
    newWorkEtag = check.seat?.workEtag
    if (check.conflict)
      return {
        ok: false,
        outcome: 'seat_refused',
        reason: 'seat_on_open_thread',
        thread: check.conflict,
      }
  }
  try {
    await work.wrkq.task.update({
      task: id,
      actor: LANCE,
      expectEtag: body.expectEtag,
      idempotencyKey: body.requestId,
      patch: {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.note !== undefined ? { description: body.note } : {}),
      },
    })
  } catch (error) {
    if (ownerConflict(error))
      return { ok: false, outcome: 'conflict', current: await readThreadView(ctx, id) }
    throw error
  }
  if (body.seat !== undefined) {
    try {
      for (const seat of await threadSeats(ctx.host(), undefined, true)) {
        if (
          seat.work?.kind !== 'workstream' ||
          seat.work.workstreamId !== id ||
          seat.scopeRef === body.seat
        )
          continue
        await writeThreadWork(ctx.host(), seat.scopeRef, { kind: 'none' }, seat.workEtag)
        await mailThreadSeat(
          work,
          id,
          seat.scopeRef,
          `Lance took this seat off thread ${id}.`,
          `${body.requestId}:unbind:${seat.scopeRef}`
        )
      }
      if (body.seat)
        await bindBookmark(
          ctx,
          work,
          id,
          body.seat,
          newWorkEtag,
          `Lance put this seat on thread ${id}.`,
          `${body.requestId}:bind`
        )
    } catch (error) {
      return {
        ok: false,
        updated: true,
        outcome: 'seat_refused',
        reason: reason(error),
        thread: await readThreadView(ctx, id),
      }
    }
  }
  return { ok: true, outcome: 'updated', thread: await readThreadView(ctx, id) }
}
