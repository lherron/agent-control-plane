/** Reopening a completed thread and resuming its own seat's saved continuation, journaled for replay. */
import { createHash } from 'node:crypto'
import type { WorkClient } from '@wrkq/client'
import { sessionRef } from '../handlers/mobile-session-projection.js'
import { requireFixtureMark, seatRecord } from './thread-bindings.js'
import type { ThreadContext } from './thread-context.js'
import { type ThreadSeat, startResumedThreadSeat, threadSeats } from './thread-hrc.js'
import type { ThreadSession } from './thread-projection.js'
import { readThreadView } from './thread-reads.js'
import {
  LANCE,
  type Thread,
  knownRefusal,
  ownerConflict,
  readThread,
  reason,
} from './thread-records.js'
import { liveSession } from './thread-seat-start.js'
import { sequenceThread } from './thread-sequence.js'

type ReopenResult = { state: 'open' } & (
  | { seat: 'none' | 'no_continuation' | 'already_running' }
  | { seat: 'resumed'; session: ThreadSession }
  | { seat: 'refused' | 'unconfirmed'; reason: string }
)
type ResumeReservation = {
  scope: string
  priorHost: string
  priorGeneration: number
  successorHost?: string
  result?: ReopenResult
}
type ReopenJournal = ResumeReservation | { result: ReopenResult }

export async function reopenThread(
  ctx: ThreadContext,
  selector: string,
  body: { requestId: string; expectEtag: number }
) {
  const work = await ctx.client()
  const { id } = await readThread(work, selector)
  const key = createHash('sha256').update(`c2-thread-reopen:${id}:${body.requestId}`).digest('hex')
  return sequenceThread(ctx.hrc ?? work, id, async () => {
    const before = await readThread(work, id)
    const fresh = before.etag === body.expectEtag
    const conflict = async () =>
      ({ ok: false, outcome: 'conflict', current: await readThreadView(ctx, id) }) as const
    if (fresh && before.state !== 'completed') return conflict()
    let committed: Thread
    try {
      committed = await work.wrkq.task.update({
        task: id,
        actor: LANCE,
        expectEtag: body.expectEtag,
        idempotencyKey: `c2-reopen:${key}`,
        patch: { state: 'open' },
      })
    } catch (error) {
      if (ownerConflict(error)) return conflict()
      throw error
    }
    return resumeReopened(ctx, work, committed, `reopen:${key}`, fresh).catch(
      (error: unknown): ReopenResult => ({
        state: 'open',
        seat: knownRefusal(error) ? 'refused' : 'unconfirmed',
        reason: knownRefusal(error) ? reason(error) : 'resume_unconfirmed',
      })
    )
  })
}

/**
 * Only a fresh reopen may resume, once, through a journal reservation; a replay
 * reconciles that reservation by reading and never resumes again.
 */
async function resumeReopened(
  ctx: ThreadContext,
  work: WorkClient,
  committed: Thread,
  key: string,
  fresh: boolean
): Promise<ReopenResult> {
  const state = 'open' as const
  const unconfirmed = { state, seat: 'unconfirmed', reason: 'resume_unconfirmed' } as const
  const journal = ctx.deps.interfaceStore?.c2ThreadRequests
  const reserved = journal?.get(key)?.session_json
  const existing = reserved ? (JSON.parse(reserved) as ReopenJournal) : undefined
  if (existing?.result && existing.result.seat !== 'resumed') return existing.result
  const binding = await seatRecord(work, committed.id)
  if (!binding) return existing ? unconfirmed : { state, seat: 'none' }
  if (!journal) return { state, seat: 'refused', reason: 'reopen_journal_unavailable' }
  await requireFixtureMark(work, committed)
  const stillCurrent = async () => {
    const row = await readThread(work, committed.id)
    return (
      row.state === 'open' &&
      row.etag === committed.etag &&
      (await seatRecord(work, committed.id)) === binding
    )
  }
  const matchingSuccessor = (seat: ThreadSeat | undefined, reservation: ResumeReservation) =>
    seat?.scopeRef === reservation.scope &&
    seat.laneRef === 'main' &&
    seat.priorHostSessionId === reservation.priorHost &&
    seat.generation === reservation.priorGeneration + 1 &&
    (!reservation.successorHost || seat.hostSessionId === reservation.successorHost)
  const save = (reservation: ResumeReservation, result?: ReopenResult) =>
    journal.finish(
      key,
      Date.now(),
      JSON.stringify({ ...reservation, ...(result ? { result } : {}) })
    )
  const reconcile = async (reservation: ResumeReservation): Promise<ReopenResult> => {
    if (reservation.scope !== binding || !(await stillCurrent())) return unconfirmed
    const [seat] = await threadSeats(ctx.host(), binding)
    if (!seat || !matchingSuccessor(seat, reservation)) return unconfirmed
    const session = await liveSession(ctx, binding)
    if (
      !session ||
      session.hostSessionId !== seat.hostSessionId ||
      session.generation !== seat.generation
    )
      return unconfirmed
    return { state, seat: 'resumed', session }
  }
  if (existing) return 'scope' in existing ? reconcile(existing) : unconfirmed
  if (!fresh || !(await stillCurrent())) return unconfirmed
  const reserve = (record: ReopenJournal) =>
    journal.reserve(key, committed.id, Date.now(), JSON.stringify(record))
  const remember = (result: ReopenResult) => (reserve({ result }) ? result : unconfirmed)
  const [prior] = await threadSeats(ctx.host(), binding)
  if (prior?.runtimeId) return remember({ state, seat: 'already_running' })
  if (!prior?.continuation) return remember({ state, seat: 'no_continuation' })
  const resume = ctx.host().resumeContinuation?.bind(ctx.host())
  if (!resume) return { state, seat: 'refused', reason: 'resume_unavailable' }
  const reservation: ResumeReservation = {
    scope: binding,
    priorHost: prior.hostSessionId,
    priorGeneration: prior.generation,
  }
  if (!reserve(reservation)) return unconfirmed
  try {
    const [current] = await threadSeats(ctx.host(), binding)
    if (
      current?.hostSessionId !== reservation.priorHost ||
      current.generation !== reservation.priorGeneration ||
      !(await stillCurrent())
    ) {
      const result = { state, seat: 'refused', reason: 'reopen_target_changed' } as const
      save(reservation, result)
      return result
    }
    if (current.runtimeId) {
      const result = { state, seat: 'already_running' } as const
      save(reservation, result)
      return result
    }
    const successor = await resume({
      sessionRef: sessionRef(binding, 'main'),
      priorHostSessionId: reservation.priorHost,
    })
    if (!matchingSuccessor(successor.session, reservation)) return unconfirmed
    reservation.successorHost = successor.hostSessionId
    save(reservation)
    if (!(await stillCurrent())) return unconfirmed
    await startResumedThreadSeat(ctx.host(), binding, successor.hostSessionId, false)
    const result = await reconcile(reservation)
    if (result.seat === 'resumed') save(reservation, result)
    return result
  } catch (error) {
    if (!knownRefusal(error)) return reconcile(reservation).catch(() => unconfirmed)
    const code = reason(error)
    const result: ReopenResult =
      code === 'no_resumable_continuation'
        ? { state, seat: 'no_continuation' }
        : code === 'resume_runtime_live'
          ? { state, seat: 'already_running' }
          : { state, seat: 'refused', reason: code }
    save(reservation, result)
    return result
  }
}
