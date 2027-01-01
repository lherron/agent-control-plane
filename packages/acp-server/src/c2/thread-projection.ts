/** Seats read from HRC, for what the kernel's c2 module doesn't answer: completed threads. */
import { HrcDomainError, isTerminalRuntimeStatus } from 'hrc-core'
import type { AcpHrcClient } from '../deps.js'
import { sessionRef } from '../handlers/mobile-session-projection.js'
import { mapLimit } from './map-limit.js'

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
  attentionSource?: string | undefined
  remote?: boolean | undefined
  workstreamId?: string | undefined
  session?: ThreadSession | undefined
}

function standingThreadSeat(scope: string): boolean {
  return /^agent:[^:]+:project:[^:]+:task:[^:]+$/.test(scope) && !/:task:(?:T|W)-/.test(scope)
}

export function threadSeatState(seat: ProjectedThreadSeat): string {
  if (seat.remote) return 'Remote seat'
  if (seat.disposition === 'parked') return 'Parked'
  if (seat.session && seat.attentionSource === 'tool') return 'Session needs input'
  if (!seat.session) return 'No runtime'
  if (seat.runtimeStatus === 'starting' || seat.runtimeStatus === 'busy') return 'Working'
  return 'Seat idle'
}

// Keep desktop attention and bookmark selection independent of the mobile label.
export function desktopThreadSeatState(seat: ProjectedThreadSeat): string {
  if (!seat.remote && seat.disposition !== 'parked' && seat.attentionSource) return 'Waiting on you'
  return threadSeatState(seat)
}

const STATE_ORDER = [
  'Waiting on you',
  'Working',
  'Seat idle',
  'Parked',
  'Remote seat',
  'No runtime',
]

export function rankedThreadSeats(seats: ProjectedThreadSeat[]): ProjectedThreadSeat[] {
  return [...seats].sort(
    (a, b) =>
      STATE_ORDER.indexOf(desktopThreadSeatState(a)) -
        STATE_ORDER.indexOf(desktopThreadSeatState(b)) || a.scopeRef.localeCompare(b.scopeRef)
  )
}

export async function readThreadSeatInventory(hrc: AcpHrcClient) {
  const [runtimes, status] = await Promise.all([
    hrc.listRuntimes({ omitState: true }),
    hrc.getStatus({ includeSessions: false }),
  ])
  return { runtimes, nodeId: status.node.nodeId }
}

export async function projectThreadSeats(
  hrc: AcpHrcClient,
  ownScopes: ReadonlySet<string>,
  threadIds: ReadonlySet<string>,
  now: number,
  inventory?: ReturnType<typeof readThreadSeatInventory>
): Promise<ProjectedThreadSeat[]> {
  if (!hrc.getSessionByContinuity || !hrc.getSessionWork)
    throw new Error('thread_seats_unavailable')
  const getContinuity = hrc.getSessionByContinuity.bind(hrc)
  const getWork = hrc.getSessionWork.bind(hrc)

  // C2's seat document observes live and recent seats. Named own seats retain
  // their exact continuity even after it ages out of the discovery window.
  const [recent, { runtimes: runtimeRows, nodeId }] = await Promise.all([
    threadIds.size
      ? hrc.listSessions({
          latestGeneration: true,
          laneRef: 'main',
          updatedSince: new Date(now - THREAD_WINDOW_MS).toISOString(),
        })
      : [],
    inventory ?? readThreadSeatInventory(hrc),
  ])
  const scopes = new Set(ownScopes)
  for (const row of recent) {
    if (standingThreadSeat(row.scopeRef)) scopes.add(row.scopeRef)
  }
  const runtimes = new Map(
    runtimeRows
      .filter((runtime) => !isTerminalRuntimeStatus(runtime.status))
      .map((runtime) => [runtime.hostSessionId, runtime])
  )

  const seats = await mapLimit([...scopes], 8, async (scopeRef) => {
    try {
      const work = ownScopes.has(scopeRef) ? undefined : (await getWork(scopeRef)).work
      if (work && (work.kind !== 'workstream' || !threadIds.has(work.workstreamId))) return null
      const target = { scopeRef, laneRef: 'main' }
      const record = await getContinuity(target)
      const { hostSessionId, generation } = record.generation
      const runtime = runtimes.get(hostSessionId)
      // Missing local runtime facts say nothing about a remote seat's runtime.
      const location =
        !runtime && typeof hrc.locateScope === 'function'
          ? await hrc.locateScope(scopeRef)
          : undefined
      const remote = location?.authority.state === 'bound' && !location.authority.isLocal
      const attention = remote ? undefined : await hrc.getSessionAttention(target)
      const { laneRef } = record.continuity
      const session =
        runtime && runtime.generation === generation
          ? {
              scopeRef,
              laneRef,
              hostSessionId,
              generation,
              runtimeId: runtime.runtimeId,
              nodeId,
              sessionRef: sessionRef(scopeRef, laneRef),
            }
          : undefined
      const lastActivityAt = record.facts.lastActivityAt ?? record.generation.createdAt
      return {
        scopeRef,
        agentId: record.identity.agentId,
        laneRef,
        runtimeStatus: runtime?.status ?? null,
        disposition: record.disposition,
        lastActivityAt:
          runtime?.lastActivityAt && Date.parse(runtime.lastActivityAt) > Date.parse(lastActivityAt)
            ? runtime.lastActivityAt
            : lastActivityAt,
        attentionSource:
          attention?.hostSessionId === hostSessionId ? attention.attention?.source : undefined,
        remote,
        session,
        workstreamId: work?.kind === 'workstream' ? work.workstreamId : undefined,
      } satisfies ProjectedThreadSeat
    } catch (error) {
      if (
        error instanceof HrcDomainError &&
        (error.code === 'unknown_session' ||
          error.code === 'unknown_host_session' ||
          error.code === 'session_home_unknown')
      )
        return null
      throw error
    }
  })
  return seats.filter((seat) => seat !== null)
}
