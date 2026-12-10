import type { WorkClient } from '@wrkq/client'
import { parseScopeRef } from 'agent-scope'
import { isTerminalRuntimeStatus } from 'hrc-core'
import type { RequestLogFields } from '../routing/route-context.js'
import { KernelRequestTimeout, callThreadListSeats } from '../seat-restart-client.js'
import type { C2Service } from './controller-host.js'
import { withinOwnerRead } from './thread-card-owners.js'
import type { readThreadSeatInventory } from './thread-projection.js'
import { type Thread, type ThreadExtensionLookup, record } from './thread-records.js'
import { threadStatus } from './thread-status.js'

type Inventory = Awaited<ReturnType<typeof readThreadSeatInventory>>
type Seat = Record<string, unknown> & { scopeRef: string }
type ReadStatus = ReturnType<typeof threadStatus>
type SummaryRow =
  | { summaryAvailability: 'unavailable' }
  | {
      summaryAvailability: 'complete' | 'partial'
      summary: {
        statusKind: ReadStatus['kind']
        openTaskCount: number
        workingTaskCount: number
        tasks: Pick<ReadStatus['rows'][number], 'taskId' | 'title' | 'state' | 'seatStatus'>[]
      }
    }
const LIST_OWNER_MS = 200
const ROSTER_REFRESH_MS = 750
const ROSTER_MAX_AGE_MS = 2_000
let rosterSnapshot: { seats: unknown[]; readAt: number } | undefined
let refreshingRoster: Promise<unknown[] | undefined> | undefined

function readRoster() {
  const now = performance.now()
  const age = rosterSnapshot ? now - rosterSnapshot.readAt : Number.POSITIVE_INFINITY
  if (age >= ROSTER_REFRESH_MS) {
    refreshingRoster ??= callThreadListSeats()
      .then((seats) => {
        rosterSnapshot = { seats, readAt: now }
        return seats
      })
      .catch((error: unknown) => {
        if (!(error instanceof KernelRequestTimeout)) rosterSnapshot = undefined
        return undefined
      })
      .finally(() => {
        refreshingRoster = undefined
      })
  }
  return rosterSnapshot && age < ROSTER_MAX_AGE_MS
    ? Promise.resolve(rosterSnapshot.seats)
    : Promise.resolve(refreshingRoster)
}

export function readThreadListRoster(logFields: ((fields: RequestLogFields) => void) | undefined) {
  return timeThreadListRead(
    'threadListRosterMs',
    logFields,
    withinOwnerRead(readRoster(), Date.now() + LIST_OWNER_MS)
  ).catch(() => undefined)
}

function scopeTask(scopeRef: string) {
  try {
    return parseScopeRef(scopeRef).taskId
  } catch {
    return undefined
  }
}

export async function timeThreadListRead<T>(
  field: string,
  logFields: ((fields: RequestLogFields) => void) | undefined,
  read: Promise<T>
): Promise<T> {
  const start = performance.now()
  try {
    return await read
  } finally {
    logFields?.({ [field]: Math.round(performance.now() - start) })
  }
}

function indexSeats(seats: unknown[], inventory: Inventory) {
  const byScope = new Map<string, Seat>()
  for (const row of seats) {
    const seat = record(row)
    const { scopeRef } = seat
    if (typeof scopeRef === 'string') byScope.set(scopeRef, { ...seat, scopeRef })
  }
  for (const runtime of inventory.runtimes) {
    if (!byScope.has(runtime.scopeRef) && !isTerminalRuntimeStatus(runtime.status))
      byScope.set(runtime.scopeRef, { scopeRef: runtime.scopeRef, node: inventory.nodeId })
  }

  const byTask = new Map<string, Seat[]>()
  for (const [scopeRef, seat] of byScope) {
    const taskId = scopeTask(scopeRef)
    const workId = record(seat['work'])['taskId']
    const ties = [
      ...(taskId ? [{ subject: taskId, via: 'scope' }] : []),
      ...(typeof workId === 'string' ? [{ subject: workId, via: 'work' }] : []),
    ]
    const candidate = { ...seat, ties }
    for (const id of new Set(ties.map(({ subject }) => subject))) {
      const candidates = byTask.get(id) ?? []
      candidates.push(candidate)
      byTask.set(id, candidates)
    }
  }
  return { byScope, byTask }
}

const seatRank = { busy: 0, idle: 1, inactive: 2 } as const

export async function readThreadListSummaries(
  work: WorkClient,
  open: readonly Thread[],
  inventory: Promise<Inventory>,
  rosterRead: ReturnType<typeof readThreadListRoster>,
  readCards: C2Service['threadCards'] | undefined,
  logFields: ((fields: RequestLogFields) => void) | undefined,
  extensions?: ThreadExtensionLookup
) {
  const deadline = Date.now() + LIST_OWNER_MS
  const measure = <T>(field: string, read: Promise<T>) =>
    timeThreadListRead(field, logFields, withinOwnerRead(read, deadline)).catch(() => undefined)
  const [linked, roster, cards, runtimeInventory] = await Promise.all([
    measure(
      'threadListTasksMs',
      work.wrkq.workstream.taskSummary({ workstreamIds: open.map(({ id }) => id) })
    ),
    rosterRead,
    readCards &&
      timeThreadListRead('threadListCardsMs', logFields, readCards(open, 'list', extensions)).catch(
        () => undefined
      ),
    inventory,
  ])
  const { byScope, byTask } = indexSeats(roster ?? [], runtimeInventory)
  const linkedById = new Map((linked?.workstreams ?? []).map((row) => [row.workstreamId, row]))
  return new Map<string, SummaryRow>(
    open.map((thread) => {
      const coverage = linkedById.get(thread.id)
      if (!roster || coverage?.coverageEtag !== thread.etag)
        return [thread.id, { summaryAvailability: 'unavailable' }]
      const candidates = new Map<string, Seat>()
      for (const task of coverage.active) {
        const claimed = task.claimedScope && byScope.get(task.claimedScope)
        if (claimed) candidates.set(claimed.scopeRef, claimed)
        for (const seat of byTask.get(task.id) ?? []) candidates.set(seat.scopeRef, seat)
      }
      const threadCards = cards?.get(thread.id)
      const status = threadStatus(
        coverage.active,
        [...candidates.values()],
        runtimeInventory,
        threadCards,
        undefined
      )
      const tasks = status.rows
        .map(({ taskId, title, state, seatStatus }) => ({ taskId, title, state, seatStatus }))
        .sort(
          (a, b) =>
            (a.seatStatus ? seatRank[a.seatStatus] : 2) -
            (b.seatStatus ? seatRank[b.seatStatus] : 2)
        )
      return [
        thread.id,
        {
          summaryAvailability: threadCards?.status === 'ready' ? 'complete' : 'partial',
          summary: {
            statusKind: status.kind,
            openTaskCount: tasks.length,
            workingTaskCount: tasks.filter(({ seatStatus }) => seatStatus === 'busy').length,
            tasks: tasks.slice(0, 3),
          },
        },
      ]
    })
  )
}
