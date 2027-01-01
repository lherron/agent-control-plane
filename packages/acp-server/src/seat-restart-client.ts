import { createConnection } from 'node:net'

import type { ActionRequest } from './c2/card-request.js'
import type { ModuleThread, ModuleView } from './c2/card-wire.js'
import {
  KernelProtocolError,
  KernelRequestTimeout,
  KernelUnreachable,
  SeatRestartRefusal,
  SeatRestartUnanswered,
  effectUnknown,
  kernelCall,
  kernelSocket,
} from './kernel-client.js'

export {
  KernelProtocolError,
  KernelRequestTimeout,
  SeatRestartRefusal,
  SeatRestartUnanswered,
  effectUnknown,
}

type Launch =
  | { status: 'started'; runtimeId: string }
  | { status: 'failed'; code?: string; message: string }

type FirstTurn =
  | { delivered: true; runId: string; submissionId: string }
  | { delivered: false; reason: string }

type ActiveSession = { hostSessionId: string; generation: number; sessionRef: string }

export type SeatRestartResult =
  | (ActiveSession & {
      outcome: 'restarted' | 'created' | 'launched'
      priorHostSessionId?: string
      launch: Launch
      scopeRef: string
      replayed?: boolean
      firstTurn?: FirstTurn
      summonDirectives?: { harness?: string; model?: string; reasoning_effort?: string }
    })
  | { outcome: 'unknown'; active?: ActiveSession | null }
  | { outcome: 'armed' }
  | { outcome: 'pending' }

export type SeatRestartCall = (
  op: 'seat-restart.cold' | 'seat-restart.recap' | 'seat-restart.force',
  args: Record<string, unknown>
) => Promise<SeatRestartResult>

/** `seat-restart.handoff` is a literal, unkeyed prompt: the module answers with
 * the seat-input receipt, and an unanswered call may already have queued it. */
export type SeatHandoffCall = (args: Record<string, unknown>) => Promise<Record<string, unknown>>

export const callSeatHandoff: SeatHandoffCall = (args) =>
  kernelCall('seat-restart.handoff', args) as Promise<Record<string, unknown>>

export function callReapedSessionRecap(args: {
  seat: string
  expectedHostSessionId: string
  expectedGeneration: number
  requestId: string
  retryStart?: true
}): Promise<unknown> {
  return kernelCall('seat-restart.recap-reaped', args)
}

/**
 * Resume an earlier session in place of the live one, or with `reconcile` only read the receipt.
 * The module answers `unknown` after 5 s. It serves one call at a time, so this call may first wait its turn.
 */
export const callSessionResume = (args: Record<string, unknown>): Promise<unknown> =>
  kernelCall('seat-restart.resume', args)

export const callSeatRestart: SeatRestartCall = (op, args) =>
  kernelCall(op, args) as Promise<SeatRestartResult>

/** Match the kernel route command's progress protocol. Only the first call starts a pick. */
export async function* routeAnswers(args: Record<string, unknown>, signal: AbortSignal) {
  const deadline = Date.now() + 35000
  const first = (await kernelCall('route.pick', args, 35000)) as Record<string, unknown>
  yield first
  if (first['final'] !== false) return
  while (!signal.aborted) {
    await new Promise((resolve) => setTimeout(resolve, 150))
    if (signal.aborted) return
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new KernelRequestTimeout('route pick timed out')
    const result = (await kernelCall('route.result', { pick: first['pick'] }, remaining)) as Record<
      string,
      unknown
    >
    if (result['final'] === true) {
      yield result
      return
    }
  }
}

export function callScheduleStatus(): Promise<unknown> {
  return kernelCall('schedule.status', {}, 3_000)
}

type QuotaResult = { accounts: unknown[]; notChecked: unknown[] }

/** `cached` reads only what the kernel already holds. A kernel without it refuses
 * the call; never retry without it, since a normal read can contact the labs. */
export async function callQuota(
  args: { maxAge?: number } | { cached: true }
): Promise<QuotaResult> {
  const result = (await kernelCall('quota.get', args, 10_000)) as QuotaResult | null
  if (!Array.isArray(result?.accounts) || !Array.isArray(result.notChecked)) {
    throw new KernelProtocolError('invalid quota.get result')
  }
  return result
}

export async function callWorkstreamSeats(
  id: string
): Promise<{ seats: unknown[]; feed: unknown[]; reason: string | null }> {
  try {
    const snapshot = (await kernelCall('workstream.seats', { id }, 3_000)) as {
      result?: unknown
      feed?: unknown
    } | null
    if (!Array.isArray(snapshot?.result) || !Array.isArray(snapshot.feed)) {
      throw new KernelProtocolError('invalid workstream.seats snapshot')
    }
    return { seats: snapshot.result, feed: snapshot.feed, reason: null }
  } catch (error) {
    if (error instanceof SeatRestartRefusal) {
      return { seats: [], feed: error.feed, reason: error.code }
    }
    return {
      seats: [],
      feed: [],
      reason: error instanceof KernelProtocolError ? 'kernel_protocol' : 'kernel_unreachable',
    }
  }
}

const CARD_READ_MS = 5_000

/** The kernel's c2 module answers from memory; it refuses until it has read Vesta's scope. */
export async function callCardView(): Promise<ModuleView> {
  const view = (await kernelCall('c2.view', {}, CARD_READ_MS)) as ModuleView | null
  if (view?.wire !== 2 || !Array.isArray(view.entries) || !Array.isArray(view.feed)) {
    throw new KernelProtocolError('invalid c2.view result')
  }
  return view
}

export async function callCardThreads(
  ids: readonly string[],
  timeoutMs = CARD_READ_MS
): Promise<Record<string, ModuleThread>> {
  const threads = (await kernelCall('c2.threads', { ids }, timeoutMs)) as Record<
    string,
    ModuleThread
  > | null
  if (!threads || ids.some((id) => !Array.isArray(threads[id]?.entries))) {
    throw new KernelProtocolError('invalid c2.threads result')
  }
  return threads
}

export type SeatState = 'remote' | 'parked' | 'needs_input' | 'no_runtime' | 'working' | 'idle'

/** One open thread in the answer of `c2.threadStatus`. */
export type ModuleThreadStatus = {
  availability: 'complete' | 'partial' | 'unavailable'
  /** The thread's etag that `status` was worked out from. */
  coverageEtag: number | null
  status: {
    kind: 'needs_you' | 'working' | 'waiting' | 'quiet'
    heading: string
    questions: number
    openTaskCount: number
    workingTaskCount: number
    rows: {
      taskId: string
      project: string | null
      title: string
      state: string
      seatScopeRef: string | null
      seatStatus: 'busy' | 'idle' | 'inactive' | null
      changedAt: string
      waitingFor?: string
    }[]
  } | null
  /** Null until the module has read which seat is the thread's. */
  seat:
    | { kind: 'none' }
    | {
        kind: 'own' | 'bookmark'
        scopeRef: string
        state: SeatState
        attention: string | null
        canOpen: boolean
      }
    | null
  seats: { scopeRef: string; runtimeStatus: string | null; lastActivityAt: string | null }[]
  observedSeat: {
    scopeRef: string
    laneRef: 'main'
    state: 'parked' | 'needs_input' | 'working' | 'idle'
    session: Record<string, unknown>
  } | null
  readyToComplete: { rowId: string; draftOutcome: string } | null
}

export async function callThreadStatus(
  ids: readonly string[],
  timeoutMs: number
): Promise<Record<string, ModuleThreadStatus>> {
  const threads = (await kernelCall('c2.threadStatus', { ids }, timeoutMs)) as Record<
    string,
    ModuleThreadStatus
  > | null
  if (!threads || ids.some((id) => !Array.isArray(threads[id]?.seats))) {
    throw new KernelProtocolError('invalid c2.threadStatus result')
  }
  return threads
}

/** Where an app's feedback or design comments go, or the reason they can't. */
export type ThreadTarget = { projectTitle: string } & (
  | { refusal: string }
  | {
      refusal?: undefined
      threadId: string
      threadUuid: string
      title: string
      commentsTask?: string
      commentsTaskUuid?: string
      /** Why a design thread that can be opened takes no comments. */
      commentsRefusal?: string
    }
)

const TARGET = { everyMs: 25, limitMs: 15_000 }

/** The module reads wrkq afresh for each target, so the call is repeated until it is finished. */
export async function callThreadTarget(
  project: string,
  use: 'feedback' | 'design'
): Promise<ThreadTarget> {
  const deadline = Date.now() + TARGET.limitMs
  for (;;) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new KernelRequestTimeout('c2.threadTarget did not finish')
    const answer = (await kernelCall('c2.threadTarget', { project, use }, remaining)) as
      | (ThreadTarget & { status: 'running' | 'finished' })
      | null
    if (answer?.status === 'finished') {
      if (!answer.refusal && !('threadId' in answer))
        throw new KernelProtocolError('invalid c2.threadTarget result')
      return answer
    }
    if (answer?.status !== 'running')
      throw new KernelProtocolError('invalid c2.threadTarget result')
    await new Promise((resolve) => setTimeout(resolve, TARGET.everyMs))
  }
}

/** The runtime ACP opened for a stopped thread seat. The module sends to no other. */
export type OpenedSeat = { hostSessionId: string; generation: number; runtimeId: string }

/** What a finished check, act or receipt read says. Only a check has the last two fields. */
export type CardResult = {
  ok: boolean
  outcome: string
  requestId: string
  replayed: boolean
  reason?: string
  /** HRC's receipt for the one message that was sent. */
  receipt?: Record<string, unknown>
  ledger?: { hrcSeq: number }
  open?: { node: string; sessionRef: string; hostSessionId: string; generation: number }
  /** The runtime the message started, for a seat that had none. */
  started?: { hostSessionId: string; runtimeId: string }
  allowed?: boolean
  openSeatFirst?: boolean
}

/** `unknown`: the module is not running this and holds no result, as after its restart. */
export type CardJob =
  | { status: 'running' }
  | { status: 'unknown' }
  | { status: 'finished'; result: CardResult }

async function cardJob(op: string, args: Record<string, unknown>, ms: number): Promise<CardJob> {
  const job = (await kernelCall(op, args, ms)) as CardJob | null
  const valid =
    job?.status === 'running' ||
    job?.status === 'unknown' ||
    (job?.status === 'finished' && typeof job.result?.outcome === 'string')
  if (!valid) throw new KernelProtocolError(`invalid ${op} result`)
  return job
}

/** The c2 module answers each of these at once and works on; `callCardResult` follows it. */
export const callCardCheck = (request: ActionRequest, ms: number) =>
  cardJob('c2.check', { request }, ms)

export const callCardAct = (request: ActionRequest, opened: OpenedSeat | undefined, ms: number) =>
  cardJob('c2.act', { request, ...(opened && { opened }) }, ms)

export const callCardReceipt = (requestId: string, sessionRef: string, ms: number) =>
  cardJob('c2.receipt', { requestId, sessionRef }, ms)

export const callCardResult = (
  phase: 'check' | 'act' | 'receipt',
  requestId: string,
  sessionRef: string,
  ms: number
) => cardJob('c2.result', { phase, requestId, sessionRef }, ms)

export type CardScope = {
  vestaSeat: string
  present: boolean
  allow: string[]
  updatedAt: string | null
}

/** The seats whose cards Lance sees; `allow` replaces the whole list. */
export async function callCardScope(allow?: readonly string[]): Promise<CardScope> {
  const scope = (await kernelCall('c2.scope', allow ? { allow } : {})) as CardScope | null
  if (!Array.isArray(scope?.allow)) throw new KernelProtocolError('invalid c2.scope result')
  return scope
}

/** True when the kernel never took the call, or has no module that serves it. */
export function notServed(error: unknown): boolean {
  return (
    error instanceof KernelUnreachable ||
    (error instanceof SeatRestartRefusal && error.code === 'unknown_operation')
  )
}

/** The rows the c2 module projects, with no more of each than ACP needs to see a change. */
const CARD_ROWS = {
  seat: ['scopeRef'],
  'seat.ext': ['scopeRef'],
  workstream: ['id'],
  feed: ['name', 'cursor'],
}
const WATCH_RETRY_MS = { first: 250, most: 5_000 }

type KernelRow = { payload?: { name?: unknown; cursor?: { hrcSeq?: unknown } | null } }
type RowLine = {
  ok?: boolean
  result?: { fence: { revision: number }; rows?: KernelRow[] }
  diff?: { fence: { revision: number }; upsert?: KernelRow[] }
}

/**
 * Follow the document rows that cards are made from. `onChange` runs once for every commit
 * that touched them, for every lost connection, and for every reconnection, whose first
 * line covers whatever was missed.
 */
export function watchCardRows(onChange: () => void) {
  const revisions = new Map<string, number>()
  const hrcSeqs = new Map<string, number>()
  const sockets = new Set<ReturnType<typeof createConnection>>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  let stopped = false
  const newest = () => Math.max(0, ...revisions.values())

  function follow(type: keyof typeof CARD_ROWS, retryMs: number): void {
    let retry = retryMs
    let buffer = ''
    const socket = createConnection(kernelSocket())
    sockets.add(socket)
    socket.setEncoding('utf8')
    socket.on('connect', () => {
      const args = { graph: 'praesidium', type, fields: CARD_ROWS[type] }
      socket.write(`${JSON.stringify({ id: 1, op: 'query.subscribe', args })}\n`)
    })
    socket.on('data', (chunk: string) => {
      const lines = (buffer + chunk).split('\n')
      buffer = lines.pop() ?? ''
      let changed = false
      try {
        for (const line of lines) {
          const { result, diff } = JSON.parse(line) as RowLine
          const commit = result ?? diff
          // A refusal or a lag notice: subscribe again for a complete set.
          if (!commit) return void socket.destroy()
          retry = WATCH_RETRY_MS.first
          // One commit arrives once for each type it touched.
          changed ||= result !== undefined || commit.fence.revision > newest()
          revisions.set(type, commit.fence.revision)
          for (const { payload } of result?.rows ?? diff?.upsert ?? []) {
            const seq = payload?.cursor?.hrcSeq
            if (typeof payload?.name === 'string' && typeof seq === 'number')
              hrcSeqs.set(payload.name, seq)
          }
        }
      } catch {
        return void socket.destroy()
      }
      if (changed) onChange()
    })
    // 'close' follows every error.
    socket.on('error', () => undefined)
    socket.on('close', () => {
      sockets.delete(socket)
      revisions.delete(type)
      if (stopped) return
      const timer = setTimeout(() => {
        timers.delete(timer)
        follow(type, Math.min(retry * 2, WATCH_RETRY_MS.most))
      }, retry)
      timers.add(timer)
      onChange()
    })
  }
  for (const type of Object.keys(CARD_ROWS) as (keyof typeof CARD_ROWS)[])
    follow(type, WATCH_RETRY_MS.first)

  return {
    /** The newest commit seen on the open subscriptions. */
    revision: newest,
    /** How far the document has read this node's HRC ledger. */
    hrcSeq: (node: string) => hrcSeqs.get(`hrc@${node}`) ?? 0,
    stop() {
      stopped = true
      for (const timer of timers) clearTimeout(timer)
      for (const socket of sockets) socket.destroy()
    },
  }
}

export async function requestSeatRestart(
  call: SeatRestartCall,
  operation: Parameters<SeatRestartCall>[0],
  args: Record<string, unknown>,
  reconcile: Record<string, unknown>
): Promise<SeatRestartResult> {
  try {
    const result = await call(operation, args)
    if (result.outcome !== 'pending') return result
  } catch (error) {
    if (!effectUnknown(error)) throw error
  }

  try {
    const result = await call(operation, reconcile)
    return result.outcome === 'pending' ? { outcome: 'unknown' } : result
  } catch (error) {
    // Only an owner decision can settle a write that may already have committed.
    if (
      error instanceof SeatRestartRefusal &&
      error.code !== 'call_timeout' &&
      error.detail['effect'] === undefined
    )
      throw error
    return { outcome: 'unknown' }
  }
}
