import { isTerminalRuntimeStatus } from 'hrc-core'
import { mapLimit } from './map-limit.js'
import type { ThreadContext } from './thread-context.js'
import { TERMINAL, knownRefusal, readThread } from './thread-records.js'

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
