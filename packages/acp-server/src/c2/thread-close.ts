/** Closing a thread: commit the outcome, then retire its seats and tell those who should know. */
import { createHash } from 'node:crypto'
import type { WorkClient } from '@wrkq/client'
import { writeLogLine } from 'acp-core'
import { mapLimit } from './map-limit.js'
import { resolveThreadVestaScope, seatRecord, vestaCompanionRecord } from './thread-bindings.js'
import { mailThreadSeat } from './thread-bookmarks.js'
import { type ThreadContext, type ThreadsDeps, threadContext } from './thread-context.js'
import { openExchangeProposals, readExchanges, vestaScope } from './thread-exchanges.js'
import { THREAD_FIXTURE_LABEL } from './thread-extensions.js'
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

type CleanupReceipt = {
  status: 'pending' | 'finished'
  threadId: string
  requestId: string
  expectEtag: number
  outcome: string
  committedEtag: number
  completedAt: Thread['completedAt']
  beforeMs: number
  scope: string | null
  workspace: boolean
  response: Awaited<ReturnType<typeof buildCloseResponse>>
}

type CleanupJob = { key: string; receipt: CleanupReceipt }

function readCleanupReceipt(saved: string | null | undefined): CleanupReceipt | undefined {
  return saved ? (JSON.parse(saved) as CleanupReceipt) : undefined
}

const cleanupPrefix = 'close-cleanup:'
const pendingCleanup = { status: 'pending', ok: false, reason: 'pending' } as const
const runningCleanup = new WeakMap<object, Map<string, Promise<void>>>()
const elapsed = (startedAt: number) => Math.round(performance.now() - startedAt)

function closeLog(event: string, data: Record<string, unknown>, level: 'info' | 'warn' = 'info') {
  writeLogLine({ level, component: 'acp-c2', event, data })
}

function isCurrentClose(
  current: Thread,
  closed: { etag: number; completedAt?: string | undefined }
) {
  return (
    current.state === 'completed' &&
    current.completedAt === closed.completedAt &&
    current.etag === closed.etag
  )
}

function predatesClose(seat: ThreadSeat, beforeMs: number) {
  const createdAt = Date.parse((seat.runtimeId ? seat.runtimeCreatedAt : seat.createdAt) ?? '')
  return Number.isFinite(createdAt) && createdAt < beforeMs
}

async function sendClosureNote(
  work: WorkClient,
  id: string,
  scope: string,
  text: string,
  key: string,
  note = false
) {
  try {
    await mailThreadSeat(work, id, scope, text, key, note)
  } catch (error) {
    // A retry can collide with a note older than the recent log, or in the campaign room.
    const log = await work.wrkq.room.logView({ room: id, task: id })
    if (log.items.some((item) => item.idempotencyKey === key)) return
    const campaign = log.room.links.find((link) => link.relation === 'coalesced_into')
    if (campaign) {
      const linked = await work.wrkq.room.logView({ room: campaign.key, task: id })
      if (linked.items.some((item) => item.idempotencyKey === key)) return
    }
    throw error
  }
}

async function cleanClosedThread(
  ctx: ThreadContext,
  receipt: CleanupReceipt,
  phases: Record<string, number>
) {
  const { threadId: id, requestId, committedEtag, completedAt, beforeMs, scope } = receipt
  const work = await ctx.client()
  const hrc = ctx.host()
  const stillClosed = async () => {
    const current = await readThread(work, id)
    return (
      isCurrentClose(current, { etag: committedEtag, completedAt }) &&
      (await seatRecord(work, id)) === scope
    )
  }
  const bindingStarted = performance.now()
  const current = await readThread(work, id)
  const eligible =
    isCurrentClose(current, { etag: committedEtag, completedAt }) &&
    (await seatRecord(work, id)) === scope
  phases['bindingReadMs'] = elapsed(bindingStarted)
  if (!eligible) return 'superseded'

  const vesta = /^W-\d+$/.test(id) ? await resolveThreadVestaScope(work, id) : undefined
  const discoverStarted = performance.now()
  const [seats, companion] = await Promise.all([
    scope === vesta ? [] : threadSeats(hrc, scope ?? undefined, !scope),
    vesta ? null : vestaCompanionRecord(work, id),
  ])
  phases['seatDiscoveryMs'] = elapsed(discoverStarted)

  async function archive(seat: ThreadSeat | undefined, binding: () => Promise<string | null>) {
    if (!seat?.runtimeId || !predatesClose(seat, beforeMs)) return
    const [latest] = await threadSeats(hrc, seat.scopeRef)
    if (
      latest &&
      sameThreadRuntime(seat, latest) &&
      (await stillClosed()) &&
      (await binding()) === seat.scopeRef
    )
      await archiveThreadSeat(hrc, latest, `Thread ${id} closed`)
  }

  const archiveStarted = performance.now()
  if (scope && scope !== vesta) await archive(seats[0], () => seatRecord(work, id))
  if (companion && companion !== scope) {
    const [seat] = await threadSeats(hrc, companion)
    await archive(seat, () => vestaCompanionRecord(work, id))
  }
  phases['archiveMs'] = elapsed(archiveStarted)

  const errors: unknown[] = []
  if (scope && (await stillClosed())) {
    const noteStarted = performance.now()
    await sendClosureNote(
      work,
      id,
      `mable@${scopeProject(scope)}:primary`,
      `Lance closed thread ${id}: ${current.title}. Outcome: ${current.outcome ?? ''}`,
      `${requestId}:close-note`,
      true
    )
    phases['notesMs'] = elapsed(noteStarted)
  } else if (!scope) {
    for (const seat of seats) {
      if (
        seat.scopeRef === vesta ||
        seat.work?.kind !== 'workstream' ||
        seat.work.workstreamId !== id ||
        seat.workEtag === undefined ||
        !predatesClose(seat, beforeMs)
      )
        continue
      try {
        const [latest] = await threadSeats(hrc, seat.scopeRef)
        if (
          !latest ||
          !sameThreadRuntime(seat, latest) ||
          !(await stillClosed()) ||
          (await hrc.getSessionWork?.(seat.scopeRef))?.workEtag !== seat.workEtag
        )
          continue
        const noteStarted = performance.now()
        await sendClosureNote(
          work,
          id,
          seat.scopeRef,
          `Lance closed thread ${id}.`,
          `${requestId}:closed:${seat.scopeRef}`
        )
        phases['notesMs'] = (phases['notesMs'] ?? 0) + elapsed(noteStarted)
        // The note can itself wake a parked seat. Its work fence still protects the bookmark.
        if (!(await stillClosed())) continue
        const bindingStarted = performance.now()
        await writeThreadWork(hrc, seat.scopeRef, { kind: 'none' }, seat.workEtag)
        phases['bindingWriteMs'] = (phases['bindingWriteMs'] ?? 0) + elapsed(bindingStarted)
      } catch (error) {
        errors.push(error)
      }
    }
  }
  if (errors.length) throw errors[0]
  return 'completed'
}

function scheduleCloseCleanup(ctx: ThreadContext, { key, receipt }: CleanupJob): Promise<void> {
  const journal = ctx.deps.interfaceStore?.c2ThreadRequests
  if (!journal) return Promise.resolve()
  let jobs = runningCleanup.get(journal)
  if (!jobs) {
    jobs = new Map()
    runningCleanup.set(journal, jobs)
  }
  const running = jobs.get(key)
  if (running) return running
  const { threadId, requestId } = receipt
  const job = new Promise<void>((resolve) => setImmediate(resolve))
    .then(async () => {
      const startedAt = performance.now()
      const phases = {
        bindingReadMs: 0,
        seatDiscoveryMs: 0,
        archiveMs: 0,
        notesMs: 0,
        bindingWriteMs: 0,
      }
      let outcome: 'completed' | 'superseded' | 'retry_pending' | undefined
      let failure: string | undefined
      try {
        const home = ctx.hrc ?? (await ctx.client())
        outcome = await sequenceThread(home, threadId, async () => {
          if (readCleanupReceipt(journal.get(key)?.session_json)?.status !== 'pending') return
          const result = await cleanClosedThread(ctx, receipt, phases)
          journal.finish(key, Date.now(), JSON.stringify({ ...receipt, status: 'finished' }))
          return result
        })
      } catch (error) {
        outcome = 'retry_pending'
        const code = reason(error)
        failure = /^[a-zA-Z0-9_]+$/.test(code) ? code : 'close_cleanup_unconfirmed'
      }
      if (!outcome) return
      closeLog(
        'thread.close.cleanup',
        {
          threadId,
          requestId,
          ...phases,
          totalMs: elapsed(startedAt),
          outcome,
          ...(failure && { reason: failure }),
        },
        failure ? 'warn' : 'info'
      )
    })
    .finally(() => jobs.delete(key))
  jobs.set(key, job)
  return job
}

/** Recover acknowledged closes whose background cleanup was interrupted. */
export function recoverThreadCloseCleanup(deps: ThreadsDeps) {
  const journal = deps.interfaceStore?.c2ThreadRequests
  if (!journal) return
  const ctx = threadContext(deps)
  for (const row of journal.pending(cleanupPrefix)) {
    void scheduleCloseCleanup(ctx, {
      key: row.request_id,
      receipt: JSON.parse(row.session_json) as CleanupReceipt,
    })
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

type CloseBody = {
  requestId: string
  expectEtag: number
  outcome?: string | undefined
  /** Wake Vesta for a fixture thread too; every other W-thread close wakes Vesta anyway. */
  wakeVesta?: boolean | undefined
}
type CloseResponse = Awaited<ReturnType<typeof prepareClose>>['response']

const pendingCloseResponses = new WeakMap<object, Map<string, CloseResponse>>()

/** Workspace closes also return the workspace projections and cleanup acknowledgment. */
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
  const startedAt = performance.now()
  const work = await ctx.client()
  const { id } = await readThread(work, selector)
  const outcome = body.outcome?.trim() ? body.outcome : ''
  const home = ctx.hrc ?? work
  const key = JSON.stringify([id, body.requestId, body.expectEtag, outcome, workspace, surface])
  const cleanupKey =
    cleanupPrefix +
    createHash('sha256')
      .update(JSON.stringify([id, body.requestId]))
      .digest('hex')
  const journal = ctx.deps.interfaceStore?.c2ThreadRequests
  const savedReceipt = () => readCleanupReceipt(journal?.get(cleanupKey)?.session_json)
  let responses = pendingCloseResponses.get(home)
  if (!responses) {
    responses = new Map()
    pendingCloseResponses.set(home, responses)
  }
  const responseCache = responses
  const phases = { wrkqCloseMs: 0, bindingReadMs: 0, workspaceMs: 0, wakeHandoffMs: 0 }
  let replay = false
  const close = async () => {
    const saved = responseCache.get(key)
    if (saved) {
      replay = true
      return saved
    }
    const receipt = savedReceipt()
    const { response, wake, cleanup } = await prepareClose(ctx, work, id, body, {
      outcome,
      workspace,
      surface,
      cleanupKey,
      receipt,
      phases,
    })
    if (wake || cleanup) {
      responseCache.set(key, response)
      const handoffStarted = performance.now()
      const cleaning = cleanup ? scheduleCloseCleanup(ctx, cleanup) : Promise.resolve()
      if (wake) {
        deferVestaWake(
          { threadId: id, requestId: body.requestId, operation: 'close' },
          async () => {
            try {
              return await sequenceThread(home, id, wake)
            } finally {
              await cleaning
              responseCache.delete(key)
            }
          }
        )
      } else {
        void cleaning.finally(() => responseCache.delete(key))
      }
      phases.wakeHandoffMs = elapsed(handoffStarted)
    }
    replay = replay || receipt !== undefined
    return response
  }
  // A journaled exact replay can read the owner result while recovery holds the seat sequence.
  const receipt = savedReceipt()
  const saved = responseCache.get(key)
  const exact = receipt?.expectEtag === body.expectEtag && receipt.outcome === outcome
  replay = saved !== undefined || exact
  const response = saved ?? (exact ? await close() : await sequenceThread(home, id, close))
  closeLog('thread.close.response', {
    threadId: id,
    requestId: body.requestId,
    surface,
    ...phases,
    totalMs: elapsed(startedAt),
    outcome: replay && response.outcome !== 'conflict' ? 'replayed' : response.outcome,
  })
  return response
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
    cleanupKey,
    receipt,
    phases,
  }: {
    outcome: string
    workspace: boolean
    surface: 'desktop' | 'mobile'
    cleanupKey: string
    receipt: CleanupReceipt | undefined
    phases: { wrkqCloseMs: number; bindingReadMs: number; workspaceMs: number }
  }
) {
  const conflict = async () => ({
    response: { ok: false, outcome: 'conflict', current: await readThreadView(ctx, id) } as const,
    wake: undefined,
    cleanup: undefined,
  })
  const effects = (committed: Thread, response: CleanupReceipt['response']) => {
    const currentClose = async () => isCurrentClose(await readThread(work, id), committed)
    // The exact Vesta seat documents the closure before the idle sweep retires it.
    const wake = response.vestaWake
      ? () => wakeVestaForClose(ctx, work, committed, body.requestId, surface, currentClose)
      : undefined
    const cleanup = receipt?.status === 'pending' ? { key: cleanupKey, receipt } : undefined
    return { response, cleanup, wake }
  }
  if (
    receipt?.expectEtag === body.expectEtag &&
    receipt.outcome === outcome &&
    receipt.workspace === workspace
  )
    return effects(receipt.response.thread, receipt.response)

  const thread = await readThread(work, id)
  if (
    !receipt &&
    workspace &&
    thread.state !== 'open' &&
    (thread.state !== 'completed' || thread.etag === body.expectEtag)
  )
    return conflict()

  const journal = ctx.deps.interfaceStore?.c2ThreadRequests
  if (!journal) throw new Error('close_cleanup_journal_unavailable')
  const bindingStarted = performance.now()
  const scope = receipt ? receipt.scope : await seatRecord(work, id)
  phases.bindingReadMs = elapsed(bindingStarted)
  const fresh = thread.state === 'open' && thread.etag === body.expectEtag
  const beforeMs = Date.now()
  const closeStarted = performance.now()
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
    if (ownerConflict(error)) return conflict()
    throw error
  } finally {
    phases.wrkqCloseMs = elapsed(closeStarted)
  }

  const workspaceStarted = performance.now()
  const wakesVesta =
    /^W-\d+$/.test(id) &&
    (body.wakeVesta === true || !committed.labels.includes(THREAD_FIXTURE_LABEL))
  const response = await buildCloseResponse(ctx, work, committed, scope, workspace, wakesVesta)
  phases.workspaceMs = elapsed(workspaceStarted)
  if (!receipt) {
    receipt = {
      status: 'pending',
      threadId: id,
      requestId: body.requestId,
      expectEtag: body.expectEtag,
      outcome,
      committedEtag: committed.etag,
      completedAt: committed.completedAt,
      beforeMs: fresh ? beforeMs : Date.parse(committed.completedAt ?? ''),
      scope,
      workspace,
      response,
    }
    journal.reserve(cleanupKey, id, Date.now(), JSON.stringify(receipt))
  }
  return effects(committed, response)
}

async function buildCloseResponse(
  ctx: ThreadContext,
  work: WorkClient,
  committed: Thread,
  scope: string | null,
  workspace: boolean,
  wakesVesta: boolean
) {
  const errors: string[] = []
  const [outstanding, openProposals] = workspace
    ? await Promise.all([
        outstandingTasks(work, committed, errors),
        closeProposals(ctx, work, committed, errors),
      ])
    : [[], []]
  return {
    ok: errors.length === 0,
    closed: true,
    outcome: errors.length ? 'seat_refused' : 'closed',
    reasons: errors,
    thread: { ...committed, note: committed.description, seatScopeRef: scope },
    ...(wakesVesta && { vestaWake: pendingVestaWake }),
    ...(workspace ? { cleanup: pendingCleanup, outstandingTasks: outstanding, openProposals } : {}),
  }
}
