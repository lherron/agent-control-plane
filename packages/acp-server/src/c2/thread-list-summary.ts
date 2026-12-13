import type { WorkClient } from '@wrkq/client'
import { parseScopeRef } from 'agent-scope'
import { isTerminalRuntimeStatus } from 'hrc-core'
import type { RequestLogFields } from '../routing/route-context.js'
import {
  WORKSTREAM_ROSTER_IDS_LIMIT,
  WORKSTREAM_ROSTER_SCOPES_LIMIT,
  callThreadListSeats,
} from '../seat-restart-client.js'
import type { C2Service } from './controller-host.js'
import { withinOwnerRead } from './thread-card-owners.js'
import type { readThreadSeatInventory } from './thread-projection.js'
import { type Thread, type ThreadExtensionLookup, record } from './thread-records.js'
import { type StatusTask, threadStatus } from './thread-status.js'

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

function canonicalScope(scopeRef: string) {
  try {
    return parseScopeRef(scopeRef).scopeRef
  } catch {
    return undefined
  }
}

function chunks(values: string[], limit: number) {
  const parts: string[][] = []
  for (let offset = 0; offset < values.length; offset += limit) {
    parts.push(values.slice(offset, offset + limit))
  }
  return parts
}

async function readRoster(workstreamIds: string[], claimedScopes: string[], deadline: number) {
  const roster = new Map<string, Record<string, unknown>>()
  const exact = new Map<string, Seat>()
  const confirmedScopes = new Set<string>()
  const ids = chunks(workstreamIds, WORKSTREAM_ROSTER_IDS_LIMIT)
  const scopes = chunks(claimedScopes, WORKSTREAM_ROSTER_SCOPES_LIMIT)
  await Promise.all(
    Array.from({ length: Math.max(ids.length, scopes.length) }, async (_, index) => {
      const refs = scopes[index] ?? []
      const batch = await withinOwnerRead(
        callThreadListSeats(ids[index] ?? [], refs),
        deadline
      ).catch(() => undefined)
      if (!batch) return
      for (const scope of refs) confirmedScopes.add(scope)
      for (const row of batch.workstreams) {
        const entry = record(row)
        if (typeof entry['workstreamId'] === 'string') roster.set(entry['workstreamId'], entry)
      }
      for (const row of batch.seats) {
        const seat = record(row)
        const { scopeRef } = seat
        if (typeof scopeRef === 'string') exact.set(scopeRef, { ...seat, scopeRef })
      }
    })
  )
  return { roster, exact, confirmedScopes }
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

function indexRuntimeSeats(inventory: Inventory) {
  const byTask = new Map<string, Seat[]>()
  for (const runtime of inventory.runtimes) {
    if (isTerminalRuntimeStatus(runtime.status)) continue
    const id = scopeTask(runtime.scopeRef)
    if (!id) continue
    const candidates = byTask.get(id) ?? []
    candidates.push({
      scopeRef: runtime.scopeRef,
      node: inventory.nodeId,
      ties: [{ via: 'scope', subject: id }],
    })
    byTask.set(id, candidates)
  }
  return byTask
}

function candidateSeats(
  tasks: readonly StatusTask[],
  projected: unknown[],
  exact: Map<string, Seat>,
  runtime: Map<string, Seat[]>
) {
  const candidates = new Map<string, Seat>()
  for (const task of tasks) {
    for (const seat of runtime.get(task.id) ?? []) candidates.set(seat.scopeRef, seat)
    const claimed = task.claimedScope && exact.get(task.claimedScope)
    if (claimed) candidates.set(claimed.scopeRef, claimed)
  }
  for (const row of projected) {
    const seat = record(row)
    const { scopeRef } = seat
    if (seat['projected'] === true && typeof scopeRef === 'string')
      candidates.set(scopeRef, { ...seat, scopeRef })
  }
  return [...candidates.values()]
}

const seatRank = { busy: 0, idle: 1, inactive: 2 } as const

export async function readThreadListSummaries(
  work: WorkClient,
  open: readonly Thread[],
  inventory: Promise<Inventory>,
  readCards: C2Service['threadCards'] | undefined,
  logFields: ((fields: RequestLogFields) => void) | undefined,
  extensions?: ThreadExtensionLookup
) {
  const deadline = Date.now() + LIST_OWNER_MS
  const measure = <T>(field: string, read: Promise<T>) =>
    timeThreadListRead(field, logFields, withinOwnerRead(read, deadline)).catch(() => undefined)
  const workstreamIds = open.map(({ id }) => id)
  const linkedRead = measure(
    'threadListTasksMs',
    work.wrkq.workstream.taskSummary({ workstreamIds })
  )
  const rosterRead = linkedRead.then((linked) => {
    if (!linked) return undefined
    const claims = new Set<string>()
    for (const { active } of linked.workstreams) {
      for (const task of active) {
        const scope = task.claimedScope && canonicalScope(task.claimedScope)
        if (scope) claims.add(scope)
      }
    }
    return timeThreadListRead(
      'threadListRosterMs',
      logFields,
      readRoster(workstreamIds, [...claims], deadline)
    )
  })
  const [linked, seats, cards, runtimeInventory] = await Promise.all([
    linkedRead,
    rosterRead,
    readCards &&
      timeThreadListRead('threadListCardsMs', logFields, readCards(open, 'list', extensions)).catch(
        () => undefined
      ),
    inventory,
  ])
  const runtimeSeats = indexRuntimeSeats(runtimeInventory)
  const linkedById = new Map((linked?.workstreams ?? []).map((row) => [row.workstreamId, row]))
  const summaries = new Map<string, SummaryRow>(
    open.map((thread) => {
      const coverage = linkedById.get(thread.id)
      const roster = seats?.roster.get(thread.id)
      if (
        !seats ||
        !coverage ||
        coverage.coverageEtag !== thread.etag ||
        roster?.['coverageEtag'] !== thread.etag ||
        !Array.isArray(roster['seats']) ||
        coverage.active.some(({ claimedScope }) => {
          const scope = claimedScope && canonicalScope(claimedScope)
          return scope && !seats.confirmedScopes.has(scope)
        })
      ) {
        return [thread.id, { summaryAvailability: 'unavailable' }]
      }
      const candidates = candidateSeats(coverage.active, roster['seats'], seats.exact, runtimeSeats)
      const threadCards = cards?.get(thread.id)
      const status = threadStatus(
        coverage.active,
        candidates,
        runtimeInventory,
        threadCards?.questions ?? 0,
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
          summaryAvailability: threadCards?.cards.status === 'ready' ? 'complete' : 'partial',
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
  return { summaries, cards }
}
