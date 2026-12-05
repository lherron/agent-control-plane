import { type HrcRuntimeSnapshot, isTerminalRuntimeStatus } from 'hrc-core'
import type { C2Service } from './controller-host.js'
import { list, record } from './thread-records.js'
import { type TimelineRowKey, normalizeAt } from './thread-timeline.js'

export type StatusTask = {
  id: string
  title: string
  state: string
  updatedAt: string
  claimedScope?: string
  assigneePrincipalRef?: string
}

type Cards = Awaited<ReturnType<C2Service['threadCards']>> extends Map<string, infer Card>
  ? Card
  : never
type SeatStatus = 'busy' | 'idle' | 'inactive' | null
type StatusSeat = {
  scopeRef: string
  status: SeatStatus
  lastActivityAt?: string
  waitingFor?: string
}

const timelineLabels = {
  thought: 'Thought added',
  note: 'Note added',
  task_filed: 'Task filed',
  task_done: 'Task completed',
} satisfies Record<TimelineRowKey['kind'], string>

const seatPriority = { busy: 3, idle: 2, inactive: 0 }

function laterAt(first: string, second?: string) {
  return second && Date.parse(second) > Date.parse(first) ? second : first
}

function seatStatus(runtime: HrcRuntimeSnapshot | undefined, observed: unknown): SeatStatus {
  if (runtime) {
    if (runtime.status === 'busy') return 'busy'
    if (runtime.status === 'ready' || runtime.status === 'idle') return 'idle'
    return null
  }
  return observed === 'busy' || observed === 'idle' || observed === 'inactive' ? observed : null
}

function statusSeat(
  scopeRef: string,
  runtime: HrcRuntimeSnapshot | undefined,
  observed?: unknown,
  rosterAt?: unknown
): StatusSeat {
  const lastActivityAt =
    typeof rosterAt === 'string'
      ? laterAt(rosterAt, runtime?.lastActivityAt)
      : runtime?.lastActivityAt
  return {
    scopeRef,
    status: seatStatus(runtime, observed),
    ...(lastActivityAt && { lastActivityAt }),
    ...(runtime?.status === 'awaiting_input' && { waitingFor: 'Seat input' }),
  }
}

export function threadStatus(
  tasks: readonly StatusTask[],
  roster: readonly unknown[],
  inventory: { runtimes: readonly HrcRuntimeSnapshot[]; nodeId: string } | undefined,
  cards: Cards | undefined,
  last: Pick<TimelineRowKey, 'kind' | 'at' | 'ownerId'> | undefined
) {
  const runtimes = new Map<string, HrcRuntimeSnapshot>()
  for (const runtime of inventory?.runtimes ?? []) {
    if (isTerminalRuntimeStatus(runtime.status)) continue
    const prior = runtimes.get(runtime.scopeRef)
    if (
      !prior ||
      (prior.laneRef !== 'main' && runtime.laneRef === 'main') ||
      (prior.laneRef === runtime.laneRef && prior.generation < runtime.generation)
    )
      runtimes.set(runtime.scopeRef, runtime)
  }

  const seats = roster.map(record)
  const rows = tasks.map((task) => {
    const candidates: StatusSeat[] = []
    for (const seat of seats) {
      const scopeRef = seat['scopeRef']
      if (typeof scopeRef !== 'string') continue
      const taskTie =
        scopeRef.endsWith(`:task:${task.id}`) ||
        list(seat['ties'])
          .map(record)
          .some(
            (tie) => tie['subject'] === task.id && (tie['via'] === 'scope' || tie['via'] === 'work')
          )
      if (scopeRef !== task.claimedScope && !taskTie) continue
      const runtime =
        !seat['node'] || seat['node'] === inventory?.nodeId ? runtimes.get(scopeRef) : undefined
      candidates.push(
        statusSeat(scopeRef, runtime, seat['effectiveStatus'], seat['lastActivityAt'])
      )
    }
    if (task.claimedScope && !candidates.some(({ scopeRef }) => scopeRef === task.claimedScope)) {
      candidates.push(statusSeat(task.claimedScope, runtimes.get(task.claimedScope)))
    }
    const priority = (candidate: StatusSeat) =>
      candidate.status ? seatPriority[candidate.status] : 1
    const selected =
      candidates.find(({ scopeRef }) => scopeRef === task.claimedScope) ??
      candidates.sort(
        (a, b) =>
          priority(b) - priority(a) ||
          Number(b.scopeRef.startsWith(`${task.assigneePrincipalRef}:project:`)) -
            Number(a.scopeRef.startsWith(`${task.assigneePrincipalRef}:project:`)) ||
          (Date.parse(b.lastActivityAt ?? '') || 0) - (Date.parse(a.lastActivityAt ?? '') || 0) ||
          a.scopeRef.localeCompare(b.scopeRef)
      )[0]
    return {
      taskId: task.id,
      title: task.title,
      state: task.state,
      seatScopeRef: selected?.scopeRef ?? null,
      seatStatus: selected?.status ?? null,
      changedAt: normalizeAt(laterAt(task.updatedAt, selected?.lastActivityAt)),
      ...(selected?.waitingFor && { waitingFor: selected.waitingFor }),
    }
  })
  const questions =
    cards?.entries.reduce(
      (count, entry) =>
        count + entry.rows.filter((row) => row.state === 'open' && !row.unavailable).length,
      0
    ) ?? 0
  if (questions)
    return {
      kind: 'needs_you' as const,
      heading: `Needs you · ${questions} question${questions === 1 ? '' : 's'}`,
      rows,
    }
  const count = `${rows.length} task${rows.length === 1 ? '' : 's'}`
  if (rows.some((row) => row.seatStatus === 'busy'))
    return { kind: 'working' as const, heading: `Working · ${count}`, rows }
  if (rows.length) return { kind: 'waiting' as const, heading: `Waiting · ${count}`, rows }
  return {
    kind: 'quiet' as const,
    heading: 'Nothing in flight',
    ...(last && { last: { label: `${timelineLabels[last.kind]} · ${last.ownerId}`, at: last.at } }),
    rows,
  }
}
