import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { ModuleThread, ModuleView } from './c2/card-wire.js'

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

export class SeatRestartRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail: Record<string, unknown> = {},
    readonly feed: unknown[] = []
  ) {
    super(message)
  }
}

export class SeatRestartUnanswered extends Error {}

class KernelProtocolError extends SeatRestartUnanswered {}
class KernelRequestTimeout extends SeatRestartUnanswered {}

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

/** True when a failed call may still have committed its write. */
export function effectUnknown(error: unknown): boolean {
  return (
    error instanceof SeatRestartUnanswered ||
    (error instanceof SeatRestartRefusal &&
      (error.code === 'call_timeout' || error.detail['effect'] === 'unknown'))
  )
}

type KernelReply =
  | { ok: true; result: unknown }
  | {
      ok: false
      error: { code: string; message: string; details?: Record<string, unknown> }
      feed?: unknown
    }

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

export const WORKSTREAM_ROSTER_IDS_LIMIT = 128
export const WORKSTREAM_ROSTER_SCOPES_LIMIT = 512

/** Read workstream ties and exact claimed seat facts from one committed projection. */
export async function callThreadListSeats(workstreamIds: string[], scopeRefs: string[]) {
  const snapshot = (await kernelCall(
    'workstream.seats.batch',
    { workstreamIds, scopeRefs },
    500
  )) as {
    result?: { workstreams?: unknown; seats?: unknown; bootstrapping?: boolean }
    feed?: unknown
  } | null
  if (
    !Array.isArray(snapshot?.result?.workstreams) ||
    !Array.isArray(snapshot.result.seats) ||
    !Array.isArray(snapshot.feed) ||
    snapshot.result.bootstrapping !== false
  ) {
    throw new KernelProtocolError('invalid or unavailable workstream roster projection')
  }
  return { workstreams: snapshot.result.workstreams, seats: snapshot.result.seats }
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

function kernelSocket(): string {
  return (
    process.env['PRAESIDIUM_KERNEL_SOCKET'] ??
    join(homedir(), 'praesidium/var/run/praesidium/kernel.sock')
  )
}

function kernelCall(
  op: string,
  args: Record<string, unknown>,
  timeoutMs = 40_000,
  operator = true
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(kernelSocket())
    const timeout = setTimeout(() => {
      reject(new KernelRequestTimeout('kernel request timed out'))
      socket.destroy()
    }, timeoutMs)
    let sent = false
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('connect', () => {
      sent = true
      const request = {
        id: 1,
        op,
        args: operator ? { ...args, caller: { principalRef: 'agent:lance', via: 'acp' } } : args,
      }
      socket.write(`${JSON.stringify(request)}\n`)
    })
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline === -1) return
      try {
        const reply = JSON.parse(buffer.slice(0, newline)) as KernelReply
        if (reply.ok === true) {
          resolve(reply.result)
        } else if (reply.ok === false) {
          const { code, message, details } = reply.error
          if (typeof code !== 'string' || typeof message !== 'string') {
            throw new TypeError('invalid kernel refusal')
          }
          const feed = Array.isArray(reply.feed) ? reply.feed : undefined
          reject(new SeatRestartRefusal(code, message, details, feed))
        } else {
          throw new TypeError('invalid kernel reply')
        }
      } catch {
        reject(new KernelProtocolError('invalid kernel reply'))
      } finally {
        socket.destroy()
      }
    })
    socket.on('error', (error) => {
      reject(sent ? new SeatRestartUnanswered(error.message) : new Error(error.message))
    })
    socket.on('close', () => {
      clearTimeout(timeout)
      reject(new SeatRestartUnanswered('kernel connection closed before answering'))
    })
  })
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
