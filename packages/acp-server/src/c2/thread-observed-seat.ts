import type { AcpHrcClient } from '../deps.js'
import { mobileStatus, sessionRef } from '../handlers/mobile-session-projection.js'
import { isRecord } from '../parsers/body.js'
import { mapLimit } from './hrc-adapter.js'
import { threadVestaScope } from './thread-bindings.js'
import type { ThreadSession, readThreadSeatInventory } from './thread-projection.js'

type Inventory = Awaited<ReturnType<typeof readThreadSeatInventory>>

export type ObservedThreadSeat = {
  scopeRef: string
  laneRef: 'main'
  state: 'Seat idle' | 'Working' | 'Waiting on you' | 'Parked'
  session?: ThreadSession
}

/** Display evidence for open workstreams without a working seat or standing bookmark. */
export async function observeTrackedSeats(
  hrc: AcpHrcClient,
  threadIds: readonly string[],
  inventory: Inventory
): Promise<Map<string, ObservedThreadSeat>> {
  const { runtimes, nodeId } = inventory
  const getContinuity = hrc.getSessionByContinuity?.bind(hrc)
  if (!threadIds.length || !getContinuity || !nodeId) return new Map()
  const idsByScope = new Map(
    threadIds.filter((id) => /^W-\d+$/.test(id)).map((id) => [threadVestaScope(id), id])
  )
  const candidates = new Map<string, typeof runtimes>()
  for (const runtime of runtimes) {
    if (
      runtime.laneRef !== 'main' ||
      !idsByScope.has(runtime.scopeRef) ||
      mobileStatus('active', runtime) !== 'active'
    )
      continue
    const rows = candidates.get(runtime.scopeRef) ?? []
    rows.push(runtime)
    candidates.set(runtime.scopeRef, rows)
  }

  const observed = await mapLimit([...candidates], 8, async ([scopeRef, rows]) => {
    const laneRef = 'main'
    const threadId = idsByScope.get(scopeRef)
    if (!threadId) return null
    try {
      // The exact continuity read includes its lane's work register and active generation.
      const record = await getContinuity({ scopeRef, laneRef })
      const { hostSessionId, generation, status } = record.generation
      if (
        record.continuity.scopeRef !== scopeRef ||
        record.continuity.laneRef !== laneRef ||
        status !== 'active' ||
        !hostSessionId ||
        !Number.isSafeInteger(generation) ||
        generation < 1 ||
        !('home' in record) ||
        !isRecord(record.home) ||
        record.home['state'] !== 'local' ||
        record.home['nodeId'] !== nodeId ||
        !('work' in record) ||
        !isRecord(record.work) ||
        record.work['kind'] !== 'workstream' ||
        record.work['workstreamId'] !== threadId ||
        !('workEtag' in record) ||
        typeof record.workEtag !== 'number' ||
        !Number.isSafeInteger(record.workEtag) ||
        record.workEtag < 1
      )
        return null

      const live = (await hrc.listRuntimes({ hostSessionId, omitState: true })).filter(
        (runtime) =>
          runtime.scopeRef === scopeRef &&
          runtime.laneRef === laneRef &&
          runtime.hostSessionId === hostSessionId &&
          runtime.generation === generation &&
          mobileStatus(status, runtime) === 'active'
      )
      const runtime = live[0]
      if (
        live.length !== 1 ||
        !runtime?.runtimeId ||
        !rows.some(
          (row) =>
            row.hostSessionId === hostSessionId &&
            row.generation === generation &&
            row.runtimeId === runtime.runtimeId
        )
      )
        return null

      const state: ObservedThreadSeat['state'] =
        record.disposition === 'parked'
          ? 'Parked'
          : runtime.status === 'awaiting_input'
            ? 'Waiting on you'
            : runtime.status === 'ready' || runtime.status === 'idle'
              ? 'Seat idle'
              : 'Working'
      return [
        threadId,
        {
          scopeRef,
          laneRef,
          state,
          session: {
            scopeRef,
            laneRef,
            sessionRef: sessionRef(scopeRef, laneRef),
            nodeId,
            hostSessionId,
            generation,
            runtimeId: runtime.runtimeId,
          },
        },
      ] as const
    } catch {
      return null
    }
  })
  return new Map(observed.filter((entry) => entry !== null))
}
