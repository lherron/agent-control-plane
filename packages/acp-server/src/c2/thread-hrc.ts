/** HRC wire fields observed on max3. The SDK's session DTO omits continuity facts. */
import { HrcDomainError, isTerminalRuntimeStatus } from 'hrc-core'
import type { AcpHrcClient } from '../deps.js'

import type { SessionWork as ThreadWork } from '../hrc-client.js'

export function dedicatedThreadId(scopeRef: string): string | undefined {
  return /^agent:[^:]+:project:[^:]+:task:(W-\d+)$/.exec(scopeRef)?.[1]
}

export type ThreadSeat = {
  scopeRef: string
  laneRef: string
  hostSessionId: string
  generation: number
  priorHostSessionId?: string | undefined
  status: string
  runtimeId?: string | null | undefined
  runtimeStatus?: string | null | undefined
  runtimeCreatedAt?: string | undefined
  createdAt?: string | undefined
  lastActivityAt?: string
  disposition?: string | null | undefined
  work?: ThreadWork
  workEtag?: number
  continuation?: unknown
}

export type ThreadRuntimeIdentity = Pick<
  ThreadSeat,
  'scopeRef' | 'laneRef' | 'hostSessionId' | 'generation' | 'runtimeId'
>

export function sameThreadRuntime(a: ThreadRuntimeIdentity, b: ThreadRuntimeIdentity): boolean {
  return (
    a.scopeRef === b.scopeRef &&
    a.laneRef === b.laneRef &&
    a.hostSessionId === b.hostSessionId &&
    a.generation === b.generation &&
    a.runtimeId === b.runtimeId
  )
}

export async function threadSeats(
  client: AcpHrcClient,
  scopeRef?: string,
  withWork = false
): Promise<ThreadSeat[]> {
  const [sessions, runtimes] = await Promise.all([
    client.listSessions({ all: true, latestGeneration: true, ...(scopeRef ? { scopeRef } : {}) }),
    client.listRuntimes({ omitState: true, ...(scopeRef ? { scopeRef } : {}) }),
  ])
  const eligible = new Set<string>()
  if (withWork && !scopeRef && client.listSessionsPage) {
    let cursor: string | undefined
    do {
      const page = await client.listSessionsPage({
        nodes: 'local',
        limit: 200,
        ...(cursor ? { cursor } : {}),
      })
      for (const row of page.items)
        if (row.disposition === 'parked' || row.effectiveStatus === 'active')
          eligible.add(row.scopeRef)
      cursor = page.nextCursor
    } while (cursor)
  }
  const seats: ThreadSeat[] = []
  for (const session of sessions) {
    if (session.laneRef !== 'main' || (scopeRef && session.scopeRef !== scopeRef)) continue
    const runtime = runtimes.find(
      (r) =>
        r.scopeRef === session.scopeRef &&
        r.laneRef === session.laneRef &&
        r.generation === session.generation &&
        r.hostSessionId === session.hostSessionId &&
        !isTerminalRuntimeStatus(r.status)
    )
    const seat: ThreadSeat = {
      ...session,
      runtimeId: runtime?.runtimeId,
      runtimeStatus: runtime?.status,
      runtimeCreatedAt: runtime?.createdAt,
      ...(runtime?.lastActivityAt ? { lastActivityAt: runtime.lastActivityAt } : {}),
    }
    if (withWork && client.getSessionByContinuity && client.getSessionWork) {
      if (!scopeRef && !runtime && !eligible.has(session.scopeRef)) continue
      let record: Awaited<ReturnType<NonNullable<AcpHrcClient['getSessionByContinuity']>>>
      try {
        record = await client.getSessionByContinuity({
          scopeRef: session.scopeRef,
          laneRef: 'main',
        })
      } catch (error) {
        if (!scopeRef && error instanceof HrcDomainError) continue
        throw error
      }
      seat.disposition = record.disposition
      if (runtime || record.disposition === 'parked') {
        const work = await client.getSessionWork(session.scopeRef)
        seat.work = work.work
        seat.workEtag = work.workEtag
        seats.push(seat)
      }
    } else seats.push(seat)
  }
  return seats
}

/** The prompt is the first turn; existing sessions retain their conversation. */
export async function submitThreadPrompt(
  client: AcpHrcClient,
  scopeRef: string,
  requestId: string,
  body: string,
  ensure: boolean,
  preferredMode: 'headless' | 'interactive',
  reserveInitialStart?: () => boolean
) {
  if (!client.invoke || ((ensure || reserveInitialStart) && !client.ensureTarget))
    throw new Error('thread_submission_unavailable')
  const { intent } = await client.resolveRuntimeIntent({
    scopeRef,
    runMode: 'task',
    interactive: true,
    preferredMode,
  })
  const sessionRef = `${scopeRef}/lane:main`
  let target = sessionRef
  if (reserveInitialStart) {
    const [existing] = await threadSeats(client, scopeRef)
    const ensured = existing
      ? undefined
      : await client.ensureTarget?.({ sessionRef, runtimeIntent: intent })
    const hostSessionId = existing?.hostSessionId ?? ensured?.activeHostSessionId
    if (!hostSessionId || (existing?.generation ?? ensured?.generation) !== 1)
      throw new Error('initial_thread_session_unconfirmed')
    target = hostSessionId
  } else if (ensure) {
    await client.ensureTarget?.({ sessionRef, runtimeIntent: intent })
  }
  if (reserveInitialStart && !reserveInitialStart()) return undefined
  return client.invoke({
    target,
    body,
    origin: { principalRef: 'agent:lance' },
    runtimeIntent: intent,
    coldBirth: { promptMode: 'append-to-priming' },
    turnPolicy: 'open',
    idempotencyKey: requestId,
  })
}

/** Start the selected continuation successor without claiming another generation. */
export async function startResumedThreadSeat(
  client: AcpHrcClient,
  scopeRef: string,
  hostSessionId: string,
  allowStaleGeneration = true
) {
  const { intent } = await client.resolveRuntimeIntent({
    scopeRef,
    runMode: 'task',
    interactive: true,
    preferredMode: 'headless',
  })
  const started = await client.startRuntime({
    hostSessionId,
    intent,
    allowStaleGeneration,
    restartStyle: 'reuse_pty',
  })
  if (!started.runtimeId || isTerminalRuntimeStatus(started.status))
    throw new Error('runtime_start_not_admitted')
  return started
}

export async function archiveThreadSeat(
  client: AcpHrcClient,
  seat: ThreadSeat,
  reason: string
): Promise<void> {
  if (seat.status !== 'active' || !seat.runtimeId || !seat.runtimeStatus) return
  await client.terminate(seat.runtimeId, {
    scopeRef: seat.scopeRef,
    dropContinuation: false,
    actor: 'agent:lance',
    source: 'c2-threads',
    reason,
  })
}

export async function writeThreadWork(
  client: AcpHrcClient,
  scopeRef: string,
  work: ThreadWork,
  ifMatch?: number
): Promise<void> {
  if (!client.getSessionWork || !client.putSessionWork) throw new Error('seat_work_unavailable')
  const current = await client.getSessionWork(scopeRef)
  if (JSON.stringify(current.work) === JSON.stringify(work)) return
  await client.putSessionWork(
    { scopeRef, work, ifMatch: ifMatch ?? current.workEtag },
    'agent:lance'
  )
}
