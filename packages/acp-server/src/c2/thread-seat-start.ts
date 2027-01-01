/** A thread's own seat on HRC: first-prompt admission, continuation resume, and its live session. */
import { sessionRef } from '../handlers/mobile-session-projection.js'
import { seatHomeNode } from '../seat-home.js'
import { type SeatBinding, readSeatRecord, requireFixtureMark } from './thread-bindings.js'
import type { ThreadContext } from './thread-context.js'
import {
  type ThreadRuntimeIdentity,
  startResumedThreadSeat,
  submitThreadPrompt,
  threadSeats,
  writeThreadWork,
} from './thread-hrc.js'
import { threadNoteImagePrompt } from './thread-note-images.js'
import type { ThreadSession } from './thread-projection.js'
import {
  TERMINAL,
  THREAD_NOTE_IMAGE_LABEL,
  type Thread,
  knownRefusal,
  readThread,
  reason,
} from './thread-records.js'

/** Durable facts an open records as the seat is admitted, before the outcome is known. */
export type OpenEvidence = {
  initial: (key: string, initialId: string | undefined) => void
  rejected: (reason: string) => void
  runtime: (identity: ThreadRuntimeIdentity) => void
}

/** The project a seat scope names; a thread's own seat always carries one. */
export function scopeProject(scope: string): string {
  return scope.split(':')[3] ?? 'c2'
}
function threadLine(id: string, project: string): string {
  return `This seat is Lance's thread ${id}. Read it with prae workstream get ${id}. Once you know what it is about, retitle it with prae workstream update. When Lance rules something here that binds the project, mail mable@${project}:primary yourself, reply-required, at the time.`
}
function vestaThreadPrompt(thread: Thread, project: string): string {
  return [
    `This seat is Lance's thread ${thread.id}. Read it with prae workstream get ${thread.id}.`,
    thread.covers
      ? `The execution home is ${project}. Read the thread for its project coverage.`
      : 'C2 is the execution home. Use the thread and its owner task links to determine which projects the work covers. Leave coverage unset until the work calls for it.',
    '',
    thread.title,
    ...(thread.description ? ['', thread.description] : []),
  ].join('\n')
}
function companionPrompt(thread: Thread): string {
  return [
    `You are Lance's everything seat for ${thread.id}: his single point of contact for this thread, acting with his authority for any of its work. Read it with prae workstream get ${thread.id}.`,
    `Another seat may hold its working binding: prae ext get ${thread.id} acp thread seat --json. If one does, direct that seat. If there is no such record, the thread has no working seat. Decide in Lance's name, and bring him results and what still needs him.`,
    thread.title,
    thread.description,
  ]
    .filter(Boolean)
    .join('\n\n')
}

/** Admit the seat's first prompt once, then put the seat's work on the thread. */
export async function startThreadSeat(
  ctx: ThreadContext,
  thread: Thread,
  scope: string,
  requestId: string,
  {
    ensure = true,
    mobileInitial = false,
    coverageFromOwner = false,
    companion = false,
    evidence,
    firstPrompt,
  }: {
    ensure?: boolean
    mobileInitial?: boolean
    coverageFromOwner?: boolean
    companion?: boolean
    evidence?: OpenEvidence
    firstPrompt?: string
  } = {}
) {
  const outcomes: Record<string, unknown> & {
    receipt?: Awaited<ReturnType<typeof submitThreadPrompt>>
  } = {
    created: true,
    threadId: thread.id,
    seatScopeRef: scope,
  }
  const initialId = companion ? `vesta:${thread.id}` : thread.id
  const initialKey =
    firstPrompt !== undefined
      ? requestId
      : companion
        ? `c2-thread-vesta-initial-${thread.id}`
        : mobileInitial
          ? `c2-thread-initial-${thread.id}`
          : requestId
  const recordInitialStart = mobileInitial && firstPrompt === undefined
  const journal = recordInitialStart ? ctx.deps.interfaceStore?.c2ThreadRequests : undefined
  try {
    if (recordInitialStart && !journal) throw new Error('thread_initial_start_journal_unavailable')
    const reserved = journal?.initialStart(initialId)
    const runs =
      journal && reserved !== 'admitted'
        ? await ctx.host().listRuns({ scopeRef: scope, laneRef: 'main', generation: 1 })
        : []
    const observed = runs.some((run) => run.dispatchIdempotencyKey === initialKey)
    if (observed && journal) {
      journal.reserveInitialStart(initialId)
      journal.admitInitialStart(initialId)
      evidence?.initial(initialKey, initialId)
    } else if (reserved === 'pending') {
      return {
        ...outcomes,
        ok: false,
        outcome: 'unknown_outcome',
        reason: 'initial_admission_unconfirmed',
      }
    } else if (reserved !== 'admitted') {
      const text =
        firstPrompt ??
        (companion
          ? companionPrompt(thread)
          : coverageFromOwner
            ? vestaThreadPrompt(thread, scopeProject(scope))
            : `${threadLine(thread.id, scopeProject(scope))}\n\n${thread.description}`)
      // The owner-coverage binding identifies a dedicated Vesta from mobile create.
      const imagePrompt = thread.labels.includes(THREAD_NOTE_IMAGE_LABEL)
        ? await threadNoteImagePrompt(await ctx.client(), thread)
        : ''
      const preferredMode = coverageFromOwner ? 'interactive' : 'headless'
      const receipt = await submitThreadPrompt(
        ctx.host(),
        scope,
        initialKey,
        text + imagePrompt,
        ensure,
        preferredMode,
        journal || evidence
          ? () => {
              if (journal && !journal.reserveInitialStart(initialId)) return false
              evidence?.initial(initialKey, journal ? initialId : undefined)
              return true
            }
          : undefined
      )
      if (!receipt)
        return {
          ...outcomes,
          ok: false,
          outcome: 'unknown_outcome',
          reason: 'initial_admission_unconfirmed',
        }
      if (receipt.admission === 'rejected') {
        // Retire this footer attempt before allowing another initial admission
        // to use the W-scoped dispatch key.
        evidence?.rejected(receipt.reason ?? 'start_failed')
        journal?.rejectInitialStart(initialId)
        return {
          ...outcomes,
          ok: false,
          outcome: 'start_failed',
          reason: receipt.reason,
          receipt,
        }
      }
      if (
        receipt.admission !== 'admitted' &&
        !('status' in receipt && (receipt.status === 'accepted' || receipt.status === 'started'))
      )
        return { ...outcomes, ok: false, outcome: 'unknown_outcome', receipt }
      journal?.admitInitialStart(initialId)
      outcomes['receipt'] = receipt
    }
    outcomes['started'] = true
  } catch (error) {
    return {
      ...outcomes,
      ok: false,
      outcome: knownRefusal(error) ? 'start_failed' : 'unknown_outcome',
      reason: reason(error),
    }
  }
  if (companion) return { ...outcomes, ok: true, outcome: 'created' }
  try {
    await writeThreadWork(ctx.host(), scope, { kind: 'workstream', workstreamId: thread.id }, 1)
  } catch (error) {
    outcomes['work_refused'] = { reason: reason(error) }
  }
  return {
    ...outcomes,
    ok: !outcomes['work_refused'],
    outcome: outcomes['work_refused'] ? 'work_refused' : 'created',
    ...(mobileInitial && outcomes['work_refused'] ? { reason: 'seat_work_write_failed' } : {}),
  }
}

/** Open the thread's own seat: refuses without one or once the thread is closed. */
export async function openOwnSeat(ctx: ThreadContext, id: string, requestId: string) {
  const work = await ctx.client()
  const thread = await readThread(work, id)
  await requireFixtureMark(work, thread)
  const binding = await readSeatRecord(work, id)
  if (!binding) return { ok: false, outcome: 'seat_refused', reason: 'no_own_seat' }
  if (TERMINAL.has(thread.state))
    return { ok: false, outcome: 'seat_refused', reason: 'thread_closed' }
  return openBoundSeat(ctx, thread, binding, requestId)
}

/** Running stays; never-ran starts with the first prompt; ran-before resumes its continuation. */
export async function openBoundSeat(
  ctx: ThreadContext,
  thread: Thread,
  binding: SeatBinding,
  requestId: string,
  { evidence, firstPrompt }: { evidence?: OpenEvidence; firstPrompt?: string } = {}
) {
  const { scope, mobileInitial, coverageFromOwner, companion } = binding
  const seat = (await threadSeats(ctx.host(), scope))[0]
  if (seat?.status === 'active' && seat.runtimeId && seat.runtimeStatus) {
    evidence?.runtime(seat)
    return { ok: true, outcome: 'already_running', seatScopeRef: scope }
  }
  const history = await ctx.host().listRuntimes({ all: true, scope })
  const everRan =
    history.some((r) => r.scopeRef === scope && r.laneRef === 'main') || Boolean(seat?.continuation)
  if (!everRan)
    return startThreadSeat(ctx, thread, scope, requestId, {
      ensure: !seat,
      mobileInitial,
      coverageFromOwner,
      ...(companion && { companion }),
      ...(evidence && { evidence }),
      ...(firstPrompt !== undefined && { firstPrompt }),
    })
  try {
    if (!ctx.host().resumeContinuation) throw new Error('resume_unavailable')
    // An active successor without a runtime is already resumed, including after a refused
    // start. An archived one has run, even when HRC no longer keeps its runtime record.
    const successor =
      seat?.status !== 'active' ||
      history.some((runtime) => runtime.hostSessionId === seat.hostSessionId)
        ? await ctx.host().resumeContinuation?.({ sessionRef: `${scope}/lane:main` })
        : seat
    if (!successor) throw new Error('resume_unavailable')
    try {
      const started = await startResumedThreadSeat(
        ctx.host(),
        scope,
        successor.hostSessionId,
        !evidence
      )
      if (evidence && started.hostSessionId !== successor.hostSessionId)
        throw new Error('resume_runtime_unconfirmed')
      evidence?.runtime({
        scopeRef: successor.scopeRef,
        laneRef: successor.laneRef,
        generation: successor.generation,
        hostSessionId: started.hostSessionId,
        runtimeId: started.runtimeId,
      })
    } catch (error) {
      return {
        ok: false,
        outcome: knownRefusal(error) ? 'start_failed' : 'unknown_outcome',
        reason: reason(error),
        seatScopeRef: scope,
      }
    }
    return { ok: true, outcome: 'resumed', seatScopeRef: scope }
  } catch (error) {
    return {
      ok: false,
      outcome: knownRefusal(error) ? 'seat_refused' : 'unknown_outcome',
      reason: reason(error),
      seatScopeRef: scope,
    }
  }
}

/** The seat's running session, or undefined when it has no runtime. */
export async function liveSession(
  ctx: ThreadContext,
  scopeRef: string
): Promise<ThreadSession | undefined> {
  const [seats, home, status] = await Promise.all([
    threadSeats(ctx.host(), scopeRef),
    seatHomeNode(ctx.host(), { scopeRef, laneRef: 'main' }),
    ctx.host().getStatus({ includeSessions: false }),
  ])
  const seat = seats[0]
  if (seat?.status !== 'active' || !seat.runtimeId) return undefined
  return {
    scopeRef: seat.scopeRef,
    laneRef: seat.laneRef,
    sessionRef: sessionRef(seat.scopeRef, seat.laneRef),
    hostSessionId: seat.hostSessionId,
    generation: seat.generation,
    runtimeId: seat.runtimeId,
    nodeId: home ?? status.node.nodeId,
  }
}
