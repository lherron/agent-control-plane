import { HrcDomainError, isTerminalRuntimeStatus } from 'hrc-core'
import type { SessionPageItem } from 'hrc-sdk'
import type { AcpHrcClient } from '../deps.js'
import { sessionRef } from '../handlers/mobile-session-projection.js'
import { mapLimit } from './hrc-adapter.js'

export const THREAD_WINDOW_MS = 24 * 60 * 60 * 1000

export type ThreadSession = {
  hostSessionId: string
  generation: number
  runtimeId: string
  scopeRef: string
  laneRef: string
  nodeId: string
  sessionRef: string
}

export type ProjectedThreadSeat = {
  scopeRef: string
  agentId: string
  laneRef: string
  runtimeStatus: string | null
  lastActivityAt?: string | undefined
  disposition?: string | null | undefined
  attention?: boolean | undefined
  workstreamId?: string | undefined
  session?: ThreadSession | undefined
}

export function standingThreadSeat(scope: string): boolean {
  return /^agent:[^:]+:project:[^:]+:task:[^:]+$/.test(scope) && !/:task:(?:T|W)-/.test(scope)
}

export function threadSeatState(seat: ProjectedThreadSeat): string {
  if (seat.disposition === 'parked') return 'Parked'
  if (seat.attention) return 'Waiting on you'
  if (!seat.session) return 'No runtime'
  if (seat.runtimeStatus === 'starting' || seat.runtimeStatus === 'busy') return 'Working'
  return 'Seat idle'
}

const STATE_ORDER = ['Waiting on you', 'Working', 'Seat idle', 'Parked', 'No runtime']

export function rankedThreadSeats(seats: ProjectedThreadSeat[]): ProjectedThreadSeat[] {
  return [...seats].sort(
    (a, b) =>
      STATE_ORDER.indexOf(threadSeatState(a)) - STATE_ORDER.indexOf(threadSeatState(b)) ||
      a.scopeRef.localeCompare(b.scopeRef)
  )
}

export async function projectThreadSeats(
  hrc: AcpHrcClient,
  ownScopes: ReadonlySet<string>,
  threadIds: ReadonlySet<string>,
  now: number
): Promise<ProjectedThreadSeat[]> {
  if (!hrc.listSessionsPage || !hrc.getSessionWork) throw new Error('thread_seats_unavailable')
  const getWork = hrc.getSessionWork.bind(hrc)
  const index = new Map<string, SessionPageItem>()
  let cursor: string | undefined
  do {
    const page = await hrc.listSessionsPage({
      nodes: 'local',
      laneRef: 'main',
      limit: 200,
      ...(cursor ? { cursor } : {}),
    })
    if (!page.complete) throw new Error('thread_seats_incomplete')
    for (const row of page.items) {
      if (row.laneRef !== 'main') continue
      const own = ownScopes.has(row.scopeRef)
      const eligible =
        threadIds.size > 0 &&
        standingThreadSeat(row.scopeRef) &&
        (row.effectiveStatus === 'active' ||
          row.disposition === 'parked' ||
          Date.parse(row.lastActivityAt) > now - THREAD_WINDOW_MS)
      if (!own && !eligible) continue
      const prior = index.get(row.scopeRef)
      if (!prior || prior.generation < row.generation) index.set(row.scopeRef, row)
    }
    cursor = page.nextCursor
  } while (cursor)
  if (index.size === 0) return []
  const runtimes = new Map(
    (await hrc.listRuntimes({ omitState: true }))
      .filter((runtime) => !isTerminalRuntimeStatus(runtime.status))
      .map((runtime) => [runtime.hostSessionId, runtime])
  )
  const seats = await mapLimit([...index.values()], 8, async (row) => {
    try {
      const work = ownScopes.has(row.scopeRef) ? undefined : (await getWork(row.scopeRef)).work
      if (work && (work.kind !== 'workstream' || !threadIds.has(work.workstreamId))) return null
      const runtime = runtimes.get(row.hostSessionId)
      const attention = await hrc.getSessionAttention({ scopeRef: row.scopeRef, laneRef: 'main' })
      const session =
        runtime && runtime.generation === row.generation
          ? {
              scopeRef: row.scopeRef,
              laneRef: row.laneRef,
              hostSessionId: row.hostSessionId,
              generation: row.generation,
              runtimeId: runtime.runtimeId,
              nodeId: row.nodeId,
              sessionRef: sessionRef(row.scopeRef, row.laneRef),
            }
          : undefined
      return {
        scopeRef: row.scopeRef,
        agentId: row.agentId,
        laneRef: row.laneRef,
        runtimeStatus: runtime?.status ?? null,
        disposition: row.disposition,
        lastActivityAt: runtime?.lastActivityAt ?? row.lastActivityAt,
        attention: attention.hostSessionId === row.hostSessionId && Boolean(attention.attention),
        session,
        workstreamId: work?.kind === 'workstream' ? work.workstreamId : undefined,
      } satisfies ProjectedThreadSeat
    } catch (error) {
      if (error instanceof HrcDomainError && error.code === 'unknown_session') return null
      throw error
    }
  })
  return seats.filter((seat) => seat !== null)
}
