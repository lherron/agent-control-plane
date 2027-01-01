/**
 * Everything Lance does to a thread is carried out by the kernel's threads module. ACP hands
 * it a request, follows it to its answer, and keeps the shapes its own routes have always had.
 */
import { writeLogLine } from 'acp-core'

import {
  type KernelCaller,
  KernelUnreachable,
  SeatRestartRefusal,
  effectUnknown,
  kernelCall,
} from '../kernel-client.js'
import type { ThreadSession } from './thread-projection.js'
import {
  type Thread,
  ThreadOwnerError,
  ThreadRequestError,
  knownRefusal,
  reason,
} from './thread-records.js'

/** The module took nothing of this request, so nothing was done. */
export class ThreadsUnavailable extends Error {
  constructor() {
    super('thread_service_unavailable')
  }
}
/** The request may be done, or may still be carried out. The same request id settles it. */
export class ThreadOutcomeUnknown extends Error {
  constructor() {
    super('thread_outcome_unknown')
  }
}

type Operation = 'create' | 'open' | 'close' | 'reopen' | 'rebind' | 'edit' | 'deliver'
type Args = { requestId: string; thread?: string } & Record<string, unknown>
type Job =
  | { status: 'running' | 'unknown' }
  | {
      status: 'finished'
      result?: object
      error?: { kind: 'request' | 'owner' | 'unknown'; reason: string; status: number }
    }

/** A call the kernel hasn't answered by now is treated as lost, and repeated. */
const CALL_MS = 10_000
/** The module's refusals of the call itself. Asking again changes none of them. */
const REFUSED = new Set(['request_id_conflict', 'invalid_input', 'forbidden', 'unknown_caller'])
/** No module here serves the call. */
const UNSERVED = new Set(['unavailable', 'unknown_operation'])

/** Ask, and keep asking until the module has the answer or the time is up. */
async function follow(op: Operation, args: Args, deadline: number, caller?: KernelCaller) {
  const began = Date.now()
  // Whether the module may have saved the request, and whether it said it is at work on it.
  let taken = false
  let working = false
  for (;;) {
    const left = deadline - Date.now()
    if (left <= 0) throw taken ? new ThreadOutcomeUnknown() : new ThreadsUnavailable()
    try {
      const job = (await kernelCall(
        working ? 'threads.result' : `threads.${op}`,
        working ? { requestId: args.requestId } : args,
        Math.min(left, CALL_MS),
        caller
      )) as Job
      if (job.status === 'finished') return job
      taken = true
      working = job.status === 'running'
    } catch (error) {
      const code = error instanceof SeatRestartRefusal ? error.code : undefined
      if (code && REFUSED.has(code))
        throw new ThreadRequestError(code, code === 'request_id_conflict' ? 409 : 400)
      const unserved = error instanceof KernelUnreachable || (code && UNSERVED.has(code))
      if (unserved && !taken) throw new ThreadsUnavailable()
      // A module that isn't running saved nothing. After any other failure it may have.
      if (!unserved && (code !== 'program_unavailable' || effectUnknown(error))) taken = true
    }
    await Bun.sleep(Math.min(Date.now() - began < 1_000 ? 100 : 500, left))
  }
}

export async function threadRequest<T>(
  op: Operation,
  args: Args,
  deadline: number,
  caller?: KernelCaller
): Promise<T> {
  const began = Date.now()
  let outcome: unknown
  try {
    const { result, error } = await follow(op, args, deadline, caller)
    if (error?.kind === 'request') throw new ThreadRequestError(error.reason, error.status)
    if (error?.kind === 'owner') throw new ThreadOwnerError(error.reason)
    if (!result) throw new ThreadOutcomeUnknown()
    outcome = 'outcome' in result ? result.outcome : 'done'
    return result as T
  } catch (error) {
    outcome =
      error instanceof ThreadRequestError
        ? error.message
        : knownRefusal(error)
          ? reason(error)
          : (error as Error).message
    throw error
  } finally {
    writeLogLine(
      {
        level: 'info',
        component: 'acp-c2',
        event: 'thread.request',
        data: {
          operation: op,
          requestId: args.requestId,
          threadId: args.thread,
          outcome,
          ms: Date.now() - began,
        },
      },
      'stdout'
    )
  }
}

type Receipt = { admission: string; runId?: string; runtimeId?: string; status?: string }
type Refused<O extends string> = { ok: false; outcome: O; reason: string; seatScopeRef?: string }
type ThreadView = Thread & { note: string; seatScopeRef: string | null }
type Conflict = { ok: false; outcome: 'conflict'; current: ThreadView }

/** What became of a new thread, or of a seat's first prompt. */
export type Created = {
  ok: boolean
  outcome: string
  created?: true
  threadId?: string
  seatScopeRef?: string
  receipt?: Receipt
  started?: true
  reason?: string
  work_refused?: { reason: string }
  thread?: Thread
}
type Opened =
  | (Created & { ok: true; seatScopeRef: string; session: ThreadSession })
  | (Created & { ok: false; session?: ThreadSession })
type Navigable = { threadId: string } & (
  | {
      ok: true
      outcome: 'already_running' | 'resumed' | 'started'
      seatScopeRef: string
      session: ThreadSession
      replayed?: true
    }
  | Refused<'seat_refused' | 'start_failed' | 'unknown_outcome'>
)

/** Open the thread's own seat. */
export function openThread(thread: string, requestId: string, deadline: number) {
  return threadRequest<Opened>('open', { requestId, thread, which: 'own' }, deadline)
}

/** Open the seat Lance goes to from the phone: the thread's own or a running bookmark, or Vesta's. */
export async function openNavigable(
  thread: string,
  requestId: string,
  which: 'navigable' | 'vesta',
  deadline: number
): Promise<Navigable> {
  try {
    return await threadRequest<Navigable>('open', { requestId, thread, which }, deadline)
  } catch (error) {
    if (!(error instanceof ThreadOutcomeUnknown)) throw error
    return {
      ok: false,
      outcome: 'unknown_outcome',
      reason: 'open_outcome_unconfirmed',
      threadId: thread,
    }
  }
}

export function closeThread(
  thread: string,
  { requestId, expectEtag, outcome, wakeVesta }: CloseBody,
  { workspace = false, surface = 'desktop' }: { workspace?: boolean; surface?: Surface },
  deadline: number
) {
  return threadRequest<{ ok: boolean; outcome: 'closed' | 'seat_refused' } | Conflict>(
    'close',
    { requestId, thread, expectEtag, outcome, wakeVesta, workspace, surface },
    deadline
  )
}
type Surface = 'desktop' | 'mobile'
type CloseBody = {
  requestId: string
  expectEtag: number
  outcome?: string | undefined
  /** Wake Vesta for a fixture thread too; every other W-thread close wakes Vesta anyway. */
  wakeVesta?: boolean | undefined
}

export function reopenThread(
  thread: string,
  { requestId, expectEtag }: { requestId: string; expectEtag: number },
  deadline: number
) {
  return threadRequest<{ state: 'open'; seat: string } | Conflict>(
    'reopen',
    { requestId, thread, expectEtag },
    deadline
  )
}

/** Any caller ACP admits may move a seat, so the module hears who it was. */
export function rebindThreadSeat(
  thread: string,
  { requestId, seat, expectEtag }: { requestId: string; seat?: string | null; expectEtag: number },
  deadline: number,
  caller?: KernelCaller
) {
  if (!seat) throw new ThreadRequestError('seat_must_be_dedicated_scope_for_thread')
  return threadRequest<{ ok: boolean; outcome: string }>(
    'rebind',
    { requestId, thread, seat, expectEtag },
    deadline,
    caller
  )
}

export function editThread(
  thread: string,
  {
    requestId,
    expectEtag,
    title,
    note,
    seat,
  }: {
    requestId: string
    expectEtag: number
    title?: string
    note?: string
    /** null takes the bookmark off; the module reads that as an empty name. */
    seat?: string | null
  },
  deadline: number
) {
  return threadRequest<
    { ok: boolean; outcome: 'updated' | 'seat_refused'; thread: Thread; reason?: string } | Conflict
  >(
    'edit',
    { requestId, thread, expectEtag, title, note, seat: seat === null ? '' : seat },
    deadline
  )
}
