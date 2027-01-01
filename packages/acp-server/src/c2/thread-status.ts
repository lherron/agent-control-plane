/**
 * What the kernel's c2 module says about open threads. It decides the status, the working
 * seat and readiness; this is the one place where its answer becomes ACP's words and fields.
 */
import { writeLogLine } from 'acp-core'

import {
  type ModuleThreadStatus,
  type SeatState,
  callThreadStatus,
} from '../seat-restart-client.js'
import { existingC2Service } from './cards.js'
import type { ThreadContext } from './thread-context.js'
import type { Thread } from './thread-records.js'
import { type TimelineRowKey, normalizeAt } from './thread-timeline.js'

type ModuleStatus = NonNullable<ModuleThreadStatus['status']>
type TaskRow = ModuleStatus['rows'][number]

/**
 * `answerMs` bounds one answer. `settleMs` is how long a read waits for the module when it
 * hasn't caught up with the thread or with the last card action.
 */
const READ = {
  list: { answerMs: 1_000, settleMs: 200 },
  detail: { answerMs: 3_000, settleMs: 700 },
}
const SETTLE_EVERY_MS = 50

/** The module's answer for each open thread; a thread it can't answer now is left out. */
export async function readThreadStatuses(
  ctx: ThreadContext,
  threads: readonly Thread[],
  view: keyof typeof READ
): Promise<Map<string, ModuleThreadStatus>> {
  const open = threads.filter((thread) => thread.state === 'open')
  if (!open.length) return new Map()
  const { answerMs, settleMs } = READ[view]
  const settled = Date.now() + settleMs
  const call = ctx.deps.threadStatus ?? callThreadStatus
  const ids = open.map(({ id }) => id)
  /** Worked out before the change that ACP has just read. */
  const old = ({ etag }: Thread, { coverageEtag }: ModuleThreadStatus) =>
    coverageEtag !== null && coverageEtag < etag
  try {
    await existingC2Service(ctx.deps)?.caughtUp(settled)
    let answers = await call(ids, answerMs)
    const behind = () =>
      open.some((thread) => {
        const answer = answers[thread.id] as ModuleThreadStatus
        return !answer.status || old(thread, answer)
      })
    while (behind() && Date.now() + SETTLE_EVERY_MS < settled) {
      await Bun.sleep(SETTLE_EVERY_MS)
      answers = await call(ids, answerMs)
    }
    return new Map(
      open.map((thread) => {
        const answer = answers[thread.id] as ModuleThreadStatus
        return [
          thread.id,
          old(thread, answer)
            ? { ...answer, availability: 'unavailable', coverageEtag: null, status: null }
            : answer,
        ]
      })
    )
  } catch (error) {
    writeLogLine({
      level: 'warn',
      component: 'acp-c2',
      event: 'c2.threadStatus.unavailable',
      data: { error: String(error) },
    })
    return new Map()
  }
}

const SEAT_WORDS: Record<SeatState, string> = {
  remote: 'Remote seat',
  parked: 'Parked',
  needs_input: 'Session needs input',
  no_runtime: 'No runtime',
  working: 'Working',
  idle: 'Seat idle',
}
const OBSERVED_WORDS = { ...SEAT_WORDS, needs_input: 'Waiting on you' }

function observedSeat({ observedSeat: seat }: ModuleThreadStatus) {
  return seat && { ...seat, state: OBSERVED_WORDS[seat.state] }
}

/** A list row's state; null while nothing is known about the thread's seat. */
function rowState(answer: ModuleThreadStatus, view: 'mobile' | 'desktop'): string | null {
  const { seat, status } = answer
  if (view === 'mobile' && status?.questions) return 'Waiting on you'
  if (!seat) return null
  if (seat.kind === 'none') {
    const observed = observedSeat(answer)
    return observed ? `Vesta tracking · ${observed.state}` : 'No seat'
  }
  // The Mac marks a seat for any attention, the phone only for a tool prompt.
  if (view === 'desktop' && seat.attention && seat.state !== 'remote' && seat.state !== 'parked')
    return 'Waiting on you'
  return SEAT_WORDS[seat.state]
}

/** An open thread's seat fields on a list row. `own` is its seat record, for when the module is away. */
export function openRowFields(
  answer: ModuleThreadStatus | undefined,
  own: string | null,
  view: 'mobile' | 'desktop'
) {
  const observed = answer && observedSeat(answer)
  return {
    state: answer ? rowState(answer, view) : null,
    ...(observed && { observedSeat: observed }),
    seatKind: answer?.seat?.kind ?? (own ? 'own' : 'none'),
    canOpen: answer?.seat ? answer.seat.kind !== 'none' && answer.seat.canOpen : Boolean(own),
    seats: answer?.seat
      ? answer.seats
      : own
        ? [{ scopeRef: own, runtimeStatus: null, lastActivityAt: null }]
        : [],
  }
}

const TASK_ORDER = { busy: 0, idle: 1, inactive: 2 }

/** The phone list's summary of an open thread. */
export function rowSummary(answer: ModuleThreadStatus | undefined) {
  if (!answer?.status) return { summaryAvailability: 'unavailable' as const }
  const { kind, openTaskCount, workingTaskCount, rows } = answer.status
  const order = (row: TaskRow) => TASK_ORDER[row.seatStatus ?? 'inactive']
  return {
    summaryAvailability: answer.availability,
    summary: {
      statusKind: kind,
      openTaskCount,
      workingTaskCount,
      tasks: [...rows]
        .sort((a, b) => order(a) - order(b))
        .slice(0, 3)
        .map(({ taskId, title, state, seatStatus }) => ({ taskId, title, state, seatStatus })),
    },
  }
}

/** An open thread's working seat in the workspace. */
export function workspaceSeat(answer: ModuleThreadStatus | undefined, own: string | null) {
  const seat = answer?.seat
  if (!seat) return own ? { scopeRef: own, state: 'unavailable', canOpen: true } : null
  if (seat.kind === 'none') return null
  const { scopeRef, state, canOpen } = seat
  return { scopeRef, state: answer.status?.questions ? 'waiting' : state, canOpen }
}

const TIMELINE_WORDS = {
  thought: 'Thought added',
  note: 'Note added',
  task_filed: 'Task filed',
  task_done: 'Task completed',
} satisfies Record<TimelineRowKey['kind'], string>

export type LastRow = Pick<TimelineRowKey, 'kind' | 'at' | 'ownerId'> | undefined

/** What the workspace shows beside an open thread; no `status` while the module can't say. */
export function workspaceStatus(answer: ModuleThreadStatus | undefined, last: LastRow) {
  const observed = answer && observedSeat(answer)
  return {
    ...(answer?.status && { status: statusDto(answer.status, last) }),
    readyToComplete: answer?.readyToComplete ?? null,
    ...(observed && { observedSeat: observed }),
  }
}

function statusDto(
  { kind, heading, rows }: Pick<ModuleStatus, 'kind' | 'heading' | 'rows'>,
  last: LastRow
) {
  return {
    kind,
    heading,
    ...(kind === 'quiet' &&
      last && { last: { label: `${TIMELINE_WORDS[last.kind]} · ${last.ownerId}`, at: last.at } }),
    rows,
  }
}

/**
 * A completed thread's tasks that are still open. The module answers for open threads only,
 * so these rows name the claimant's seat without saying what it is doing.
 */
export function completedStatus(
  tasks: readonly (Pick<Thread, 'id' | 'title' | 'state' | 'updatedAt' | 'claimedScope'> & {
    project?: string | null
  })[],
  last: LastRow
) {
  const rows = tasks.map((task) => ({
    taskId: task.id,
    project: task.project || null,
    title: task.title,
    state: task.state,
    seatScopeRef: task.claimedScope || null,
    seatStatus: null,
    changedAt: normalizeAt(task.updatedAt),
  }))
  return rows.length
    ? statusDto(
        {
          kind: 'waiting',
          heading: `Waiting · ${rows.length} task${rows.length === 1 ? '' : 's'}`,
          rows,
        },
        last
      )
    : statusDto({ kind: 'quiet', heading: 'Nothing in flight', rows }, last)
}
