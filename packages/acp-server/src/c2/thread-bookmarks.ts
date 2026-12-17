/** Bookmarks: standing seats Lance points at a thread through HRC's work register, told by room mail. */
import { type WorkClient, WorkRpcError } from '@wrkq/client'
import { isTerminalRuntimeStatus } from 'hrc-core'
import { mapLimit } from './map-limit.js'
import type { ThreadContext } from './thread-context.js'
import { threadSeats, writeThreadWork } from './thread-hrc.js'
import { standingThreadSeat } from './thread-projection.js'
import { LANCE, TERMINAL, ThreadRequestError, knownRefusal, readThread } from './thread-records.js'

/** Running standing seats a composer may offer, minus those on another open thread. */
export async function bookmarkSeats(ctx: ThreadContext) {
  const hrc = ctx.host()
  const getWork = hrc.getSessionWork?.bind(hrc)
  if (!getWork) throw new Error('seat_work_unavailable')
  // The owner has no bounded parked-seat enumeration. Offer running standing seats;
  // never page through historical sessions to build a composer's optional field.
  const live = (await ctx.host().listRuntimes({ omitState: true })).filter(
    (runtime) =>
      runtime.laneRef === 'main' &&
      !isTerminalRuntimeStatus(runtime.status) &&
      !/:task:(?:T|W)-/.test(runtime.scopeRef)
  )
  const unique = [...new Map(live.map((runtime) => [runtime.scopeRef, runtime])).values()]
  const work = await ctx.client()
  const open = new Map<string, Promise<boolean>>()
  const seats = await mapLimit(unique, 8, async (runtime) => {
    try {
      const state = await getWork(runtime.scopeRef)
      if (state.work.kind === 'workstream') {
        const id = state.work.workstreamId
        let check = open.get(id)
        if (!check) {
          check = readThread(work, id).then((thread) => !TERMINAL.has(thread.state))
          open.set(id, check)
        }
        if (await check) return null
      }
      return {
        scopeRef: runtime.scopeRef,
        agent: runtime.scopeRef.split(':')[1],
        project: runtime.scopeRef.split(':')[3],
        status: 'active',
        disposition: null,
        work: state.work,
      }
    } catch (error) {
      if (knownRefusal(error)) return null
      throw error
    }
  })
  return seats
    .filter((s): s is NonNullable<typeof s> => s !== null)
    .sort((a, b) => a.scopeRef.localeCompare(b.scopeRef))
}

/** The seat a bookmark would bind, or the other open thread it is already on. */
export async function preflightSeat(ctx: ThreadContext, scope: string, id?: string) {
  if (!standingThreadSeat(scope)) throw new ThreadRequestError('bookmark_requires_standing_seat')
  const seat = (await threadSeats(ctx.host(), scope, true))[0]
  if (!seat || (seat.status !== 'active' && seat.disposition !== 'parked'))
    throw new ThreadRequestError('seat_unavailable')
  if (seat.work?.kind === 'workstream' && seat.work.workstreamId !== id) {
    const other = await readThread(await ctx.client(), seat.work.workstreamId)
    if (!TERMINAL.has(other.state)) return { conflict: other }
  }
  return { seat }
}

/**
 * Mail a seat once per key. wrkq refuses a used key and sends nothing, so that refusal means an
 * earlier attempt already sent this note. It checks the key per agent, not per seat: notes to
 * several seats in one request need the seat in the key.
 */
export async function mailThreadSeat(
  work: WorkClient,
  id: string,
  scope: string,
  text: string,
  key: string,
  note = false
) {
  try {
    await work.wrkq.room.say({
      ref: id,
      to: [scope],
      body: text,
      ...(note ? { note: true } : { fyi: true }),
      principalRef: LANCE,
      idempotencyKey: key,
    })
  } catch (error) {
    if (
      error instanceof WorkRpcError &&
      error.domainCode === 'WRKQ_CONFLICT' &&
      error.data?.['idempotencyKey'] === key
    )
      return
    throw error
  }
}

/** Put a standing seat on the thread, then tell it. */
export async function bindBookmark(
  ctx: ThreadContext,
  work: WorkClient,
  id: string,
  scope: string,
  workEtag: number | undefined,
  text: string,
  key: string
) {
  await writeThreadWork(ctx.host(), scope, { kind: 'workstream', workstreamId: id }, workEtag)
  await mailThreadSeat(work, id, scope, text, key)
}
