/** Closing a thread: commit the outcome, then retire its seats and tell those who should know. */
import type { WorkClient } from '@wrkq/client'
import { mapLimit } from './hrc-adapter.js'
import { seatRecord, threadVestaScope, vestaCompanionRecord } from './thread-bindings.js'
import { mailThreadSeat } from './thread-bookmarks.js'
import type { ThreadContext } from './thread-context.js'
import { openExchangeProposals, readExchanges, vestaScope } from './thread-exchanges.js'
import {
  type ThreadSeat,
  archiveThreadSeat,
  sameThreadRuntime,
  threadSeats,
  writeThreadWork,
} from './thread-hrc.js'
import { deferVestaWake, pendingVestaWake, wakeVestaForClose } from './thread-open.js'
import { readThreadView } from './thread-reads.js'
import {
  LANCE,
  TERMINAL,
  type Thread,
  missingThreadRecord,
  ownerConflict,
  readThread,
  reason,
} from './thread-records.js'
import { scopeProject } from './thread-seat-start.js'
import { sequenceThread } from './thread-sequence.js'

/** Seats on the thread before the close: its own seat, else the bookmarks. */
async function observeCloseSeats(ctx: ThreadContext, work: WorkClient, thread: Thread) {
  const scope = await seatRecord(work, thread.id)
  const seats = await threadSeats(ctx.host(), scope ?? undefined, !scope)
  return scope
    ? seats
    : seats.filter(
        (seat) => seat.work?.kind === 'workstream' && seat.work.workstreamId === thread.id
      )
}

async function captureCloseSeats(fresh: boolean, observe: () => Promise<ThreadSeat[]>) {
  if (!fresh) return { seats: null, error: null }
  try {
    return { seats: await observe(), error: null }
  } catch (error) {
    return { seats: [], error: reason(error) }
  }
}

/** Cleanup touches only the runtime seen before the close, or, on replay, one older than it. */
function closeSeatMatches(observed: ThreadSeat[] | null, current: ThreadSeat, committed: Thread) {
  if (observed) {
    return observed.some(
      (seat) => sameThreadRuntime(seat, current) && seat.workEtag === current.workEtag
    )
  }
  if (!current.runtimeId) return true
  const createdAt = Date.parse(current.runtimeCreatedAt ?? '')
  const completedAt = Date.parse(committed.completedAt ?? '')
  return Number.isFinite(createdAt) && createdAt < completedAt
}

async function archiveClosedSeat(
  ctx: ThreadContext,
  scope: string,
  committed: Thread,
  observed: ThreadSeat[] | null,
  currentClose: () => Promise<boolean>,
  currentBinding: () => Promise<string | null>
) {
  const [seat] = await threadSeats(ctx.host(), scope)
  if (!seat) return
  if (
    !(await currentClose()) ||
    (await currentBinding()) !== scope ||
    !closeSeatMatches(observed, seat, committed)
  )
    throw new Error('close_cleanup_runtime_changed')
  await archiveThreadSeat(ctx.host(), seat, `Thread ${committed.id} closed`)
}

async function archiveClosedCompanion(
  ctx: ThreadContext,
  work: WorkClient,
  committed: Thread,
  primary: string | null | undefined,
  observed: ThreadSeat[] | null,
  currentClose: () => Promise<boolean>
) {
  if (primary === threadVestaScope(committed.id)) return
  const binding = () => vestaCompanionRecord(work, committed.id)
  const companion = await binding()
  if (companion) await archiveClosedSeat(ctx, companion, committed, observed, currentClose, binding)
}

async function clearClosedBookmarks(
  ctx: ThreadContext,
  work: WorkClient,
  committed: Thread,
  requestId: string,
  observed: ThreadSeat[] | null,
  currentClose: () => Promise<boolean>,
  cleanupRefused: (error: unknown) => void,
  errors: string[],
  vestaScope: string | undefined
) {
  const id = committed.id
  try {
    for (const seat of await threadSeats(ctx.host(), undefined, true)) {
      if (seat.scopeRef === vestaScope) continue
      if (seat.work?.kind !== 'workstream' || seat.work.workstreamId !== id) continue
      try {
        if (!(await currentClose()) || !closeSeatMatches(observed, seat, committed))
          throw new Error('close_cleanup_runtime_changed')
        if ((await ctx.host().getSessionWork?.(seat.scopeRef))?.workEtag !== seat.workEtag)
          throw new Error('close_cleanup_binding_changed')
        await writeThreadWork(ctx.host(), seat.scopeRef, { kind: 'none' }, seat.workEtag)
      } catch (error) {
        cleanupRefused(error)
        continue
      }
      try {
        await mailThreadSeat(
          work,
          id,
          seat.scopeRef,
          `Lance closed thread ${id}.`,
          `${requestId}:closed:${seat.scopeRef}`
        )
      } catch (error) {
        errors.push(reason(error))
      }
    }
  } catch (error) {
    cleanupRefused(error)
  }
}

async function closeProposals(
  ctx: ThreadContext,
  work: WorkClient,
  committed: Thread,
  errors: string[]
) {
  try {
    const { exchanges } = await readExchanges(work, committed, vestaScope(ctx.deps.c2))
    return openExchangeProposals(exchanges)
  } catch {
    errors.push('proposals_unavailable')
    return []
  }
}

async function outstandingTasks(work: WorkClient, committed: Thread, errors: string[]) {
  const tasks = await mapLimit(committed.covers?.tasks ?? [], 5, async (taskId) => {
    try {
      const task = await work.wrkq.task.show({ task: taskId })
      return task.id === taskId && !TERMINAL.has(task.state)
        ? { id: task.id, title: task.title, state: task.state }
        : null
    } catch (error) {
      if (!missingThreadRecord(error)) errors.push('outstanding_tasks_unavailable')
      return null
    }
  })
  return tasks.filter((task) => task !== null)
}

type CloseBody = { requestId: string; expectEtag: number; outcome?: string | undefined }
type CloseResponse = Awaited<ReturnType<typeof prepareClose>>['response']

const pendingCloseResponses = new WeakMap<object, Map<string, CloseResponse>>()

/** `workspace` closes answer the workspace wire: cleanup, outstanding tasks and open proposals. */
export async function closeThread(
  ctx: ThreadContext,
  selector: string,
  body: CloseBody,
  {
    workspace = false,
    surface = 'desktop',
  }: {
    workspace?: boolean
    surface?: 'desktop' | 'mobile'
  } = {}
) {
  const work = await ctx.client()
  const { id } = await readThread(work, selector)
  const outcome = body.outcome?.trim() ? body.outcome : ''
  const home = ctx.hrc ?? work
  const key = JSON.stringify([id, body.requestId, body.expectEtag, outcome, workspace, surface])
  let responses = pendingCloseResponses.get(home)
  if (!responses) {
    responses = new Map()
    pendingCloseResponses.set(home, responses)
  }
  // The owner has committed this exact request. Its replay need not wait on the seat lock.
  const saved = responses.get(key)
  if (saved) return saved
  return sequenceThread(home, id, async () => {
    const saved = responses.get(key)
    if (saved) return saved
    const { response, wake } = await prepareClose(ctx, work, id, body, {
      outcome,
      workspace,
      surface,
    })
    if (wake) {
      responses.set(key, response)
      deferVestaWake({ threadId: id, requestId: body.requestId, operation: 'close' }, async () => {
        try {
          return await sequenceThread(home, id, wake)
        } finally {
          responses.delete(key)
        }
      })
    }
    return response
  })
}

async function prepareClose(
  ctx: ThreadContext,
  work: WorkClient,
  id: string,
  body: CloseBody,
  {
    outcome,
    workspace,
    surface,
  }: { outcome: string; workspace: boolean; surface: 'desktop' | 'mobile' }
) {
  const vestaScope = /^W-\d+$/.test(id) ? threadVestaScope(id) : undefined
  const thread = await readThread(work, id)
  if (
    workspace &&
    thread.state !== 'open' &&
    (thread.state !== 'completed' || thread.etag === body.expectEtag)
  )
    return {
      response: { ok: false, outcome: 'conflict', current: await readThreadView(ctx, id) },
      wake: undefined,
    }
  const fresh = thread.state === 'open' && thread.etag === body.expectEtag
  const [observed, observedVesta] = await Promise.all([
    captureCloseSeats(fresh, () => observeCloseSeats(ctx, work, thread)),
    captureCloseSeats(fresh && !vestaScope, async () => {
      const scope = await vestaCompanionRecord(work, id)
      return scope ? threadSeats(ctx.host(), scope) : []
    }),
  ])
  let committed: Thread
  try {
    committed = await work.wrkq.task.update({
      task: id,
      actor: LANCE,
      expectEtag: body.expectEtag,
      idempotencyKey: body.requestId,
      patch: { state: 'completed', outcome },
    })
  } catch (error) {
    if (ownerConflict(error))
      return {
        response: { ok: false, outcome: 'conflict', current: await readThreadView(ctx, id) },
        wake: undefined,
      }
    throw error
  }
  const errors: string[] = []
  const cleanupErrors: string[] = []
  const currentClose = async () => {
    const current = await readThread(work, id)
    return (
      current.state === 'completed' &&
      current.completedAt === committed.completedAt &&
      current.etag === committed.etag
    )
  }
  const cleanupRefused = (error: unknown) => {
    const code = reason(error)
    cleanupErrors.push(code)
    errors.push(code)
  }
  if (observed.error) cleanupRefused(observed.error)
  if (observedVesta.error) cleanupRefused(observedVesta.error)
  let scope: string | null | undefined
  let cleanupEligible = true
  try {
    cleanupEligible = await currentClose()
  } catch (error) {
    cleanupRefused(error)
    cleanupEligible = false
  }
  if (cleanupEligible) {
    try {
      scope = await seatRecord(work, id)
    } catch (error) {
      cleanupRefused(error)
    }
  }
  if (!cleanupEligible) {
    if (!cleanupErrors.length) cleanupRefused('close_state_changed')
  } else if (scope) {
    try {
      if (scope !== vestaScope)
        await archiveClosedSeat(ctx, scope, committed, observed.seats, currentClose, () =>
          seatRecord(work, id)
        )
    } catch (error) {
      cleanupRefused(error)
    }
    try {
      await mailThreadSeat(
        work,
        id,
        `mable@${scopeProject(scope)}:primary`,
        `Lance closed thread ${id}: ${thread.title}. Outcome: ${committed.outcome ?? ''}`,
        `${body.requestId}:close-note`,
        true
      )
    } catch (error) {
      errors.push(reason(error))
    }
  } else if (scope === null) {
    await clearClosedBookmarks(
      ctx,
      work,
      committed,
      body.requestId,
      observed.seats,
      currentClose,
      cleanupRefused,
      errors,
      vestaScope
    )
  }
  if (cleanupEligible && !vestaScope) {
    try {
      await archiveClosedCompanion(ctx, work, committed, scope, observedVesta.seats, currentClose)
    } catch (error) {
      cleanupRefused(error)
    }
  }
  // The exact Vesta seat documents the closure before the idle sweep retires it.
  const wake = vestaScope
    ? () => wakeVestaForClose(ctx, work, committed, body.requestId, surface, currentClose)
    : undefined
  const threadResult = workspace
    ? { ...committed, note: committed.description, seatScopeRef: scope ?? null }
    : await readThreadView(ctx, id)
  const outstanding = workspace ? await outstandingTasks(work, committed, errors) : []
  const openProposals = workspace ? await closeProposals(ctx, work, committed, errors) : []
  const response = {
    ok: errors.length === 0,
    closed: true,
    outcome: errors.length ? 'seat_refused' : 'closed',
    reasons: errors,
    thread: threadResult,
    ...(wake && { vestaWake: pendingVestaWake }),
    ...(workspace
      ? {
          cleanup: {
            ok: cleanupErrors.length === 0,
            ...(cleanupErrors[0] ? { reason: cleanupErrors[0] } : {}),
          },
          outstandingTasks: outstanding,
          openProposals,
        }
      : {}),
  }
  return { response, wake }
}
