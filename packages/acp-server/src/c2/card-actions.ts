/**
 * Lance's card actions, carried out by the kernel's c2 module. ACP asks the module to check
 * each one, opens a stopped thread seat when told to, then has it act. Receipts, claims and
 * the one send are the module's.
 */
import { createHash } from 'node:crypto'
import {
  type ActionRequest,
  type ActionResponse,
  validateRequest,
  wireResponse,
} from '@praesidium/c2-core'
import { writeLogLine } from 'acp-core'

import type { AcpHrcClient, ResolvedAcpServerDeps } from '../deps.js'
import {
  type CardJob,
  type CardResult,
  type OpenedSeat,
  callCardAct,
  callCardCheck,
  callCardReceipt,
  callCardResult,
  notServed,
} from '../seat-restart-client.js'

import { mintArtifactId } from './artifacts.js'
import { canonicalCardOrigin, splitSessionRef } from './card-origins.js'
import { type C2HttpResult, type CardActions, existingC2Service, registerCards } from './cards.js'
import { dedicatedThreadId, threadSeats } from './thread-hrc.js'
import { createThreads } from './threads.js'

/**
 * The key a seat is opened under. HRC answers a repeated key with its first run, and the
 * module sends the answer under the requestId, so an open under that id would swallow it.
 */
const openKey = (requestId: string) =>
  createHash('sha256').update(`card-open:${requestId}`).digest('hex')

/** Check, open and act together. The phone then asks for the receipt. */
const ACTION_MS = 28_000
const ASK_AGAIN_MS = 100

type OpenThreadSeat = (
  scopeRef: string,
  idempotencyKey: string
) => Promise<OpenedSeat | { refused: string }>

const homeUnavailable: C2HttpResult = {
  status: 503,
  body: { ok: false, code: 'home_unavailable' },
}

function log(event: string, data: Record<string, unknown>): void {
  writeLogLine({ level: 'info', component: 'acp-c2', event, data })
}

/** What is left of an action's time; throws once it is gone. */
function remaining(deadline: number): number {
  const ms = deadline - Date.now()
  if (ms <= 0) throw new Error('card_action_timeout')
  return ms
}

/** Resolves with the promise, or rejects at the deadline. The work itself carries on. */
async function within<T>(promise: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('card_action_timeout')), remaining(deadline))
  })
  try {
    return await Promise.race([promise, late])
  } finally {
    clearTimeout(timer)
  }
}

/** Follow a started check, act or receipt read to its answer. */
async function finished(
  started: CardJob,
  phase: 'check' | 'act' | 'receipt',
  requestId: string,
  sessionRef: string,
  deadline: number
): Promise<CardResult> {
  let job = started
  while (job.status === 'running') {
    await Bun.sleep(ASK_AGAIN_MS)
    job = await callCardResult(phase, requestId, sessionRef, remaining(deadline))
  }
  if (job.status !== 'finished') throw new Error(`c2_${phase}_lost`)
  return job.result
}

function unknownOutcome(requestId: string, replayed: boolean): ActionResponse {
  return { ok: false, outcome: 'unknown_outcome', requestId, replayed }
}

/** Every field of an answer that may reach the phone (card contract §12.4, and `started`). */
const ANSWER_FIELDS = [
  'ok',
  'outcome',
  'requestId',
  'replayed',
  'reason',
  'receipt',
  'ledger',
  'open',
  'entry',
  'started',
] as const

function answer(result: ActionResponse, status: number): C2HttpResult {
  const fields = ANSWER_FIELDS.filter((field) => result[field] !== undefined)
  const response = Object.fromEntries(fields.map((field) => [field, result[field]]))
  return { status, body: wireResponse(response as ActionResponse, mintArtifactId) }
}

export function createCardActions(
  hrcClient: Pick<AcpHrcClient, 'tailEvents'>,
  openThreadSeat: OpenThreadSeat | undefined
): CardActions {
  /** Requests in ACP's hands, which the module may not have heard of yet. */
  const running = new Set<string>()

  async function carryOut(request: ActionRequest): Promise<CardResult> {
    const { requestId } = request
    const { sessionRef } = request.key
    const deadline = Date.now() + ACTION_MS
    const check = await finished(
      await callCardCheck(request, remaining(deadline)),
      'check',
      requestId,
      sessionRef,
      deadline
    )
    // A refusal, or the recorded result of a request the module has seen before.
    if (!check.allowed) return check

    let opened: OpenedSeat | undefined
    if (check.openSeatFirst) {
      if (!openThreadSeat) throw new Error('thread_service_unavailable')
      const open = await within(
        openThreadSeat(splitSessionRef(sessionRef).scopeRef, openKey(requestId)),
        deadline
      )
      if ('refused' in open) {
        log('c2.open.refused', { requestId, reason: open.refused })
        return {
          ok: false,
          outcome: 'not_submitted',
          requestId,
          replayed: false,
          reason: 'start_failed',
        }
      }
      opened = open
    }
    const act = await callCardAct(request, opened, remaining(deadline))
    return finished(act, 'act', requestId, sessionRef, deadline)
  }

  return {
    async act(raw) {
      const invalid = validateRequest(raw)
      if (invalid !== null)
        return { status: 400, body: { ok: false, code: 'invalid_request', reason: invalid } }
      const { key, ...rest } = raw as ActionRequest
      // The module finds its results by the exact text of this name.
      const sessionRef = canonicalCardOrigin(key.sessionRef)
      const request: ActionRequest = { ...rest, key: { ...key, sessionRef } }
      const { requestId, kind } = request
      running.add(requestId)
      try {
        const result = await carryOut(request)
        log('c2.act', { requestId, kind, outcome: result.outcome })
        return answer(result, result.outcome === 'not_submitted' ? 503 : 200)
      } catch (error) {
        // Neither answer says that nothing was sent, so the phone reads the receipt first.
        const unserved = notServed(error)
        log('c2.act.failed', { requestId, kind, unserved, error: String(error) })
        return unserved ? homeUnavailable : answer(unknownOutcome(requestId, false), 200)
      } finally {
        running.delete(requestId)
      }
    },

    async reconcile(requestId, origin) {
      const sessionRef = canonicalCardOrigin(origin)
      if (running.has(requestId)) return answer(unknownOutcome(requestId, true), 200)
      const deadline = Date.now() + ACTION_MS
      try {
        const act = await callCardResult('act', requestId, sessionRef, remaining(deadline))
        if (act.status === 'running') return answer(unknownOutcome(requestId, true), 200)
        if (act.status === 'finished' && act.result.outcome !== 'unknown_outcome')
          return answer({ ...act.result, replayed: true }, 200)
        const started = await callCardReceipt(requestId, sessionRef, remaining(deadline))
        return answer(await finished(started, 'receipt', requestId, sessionRef, deadline), 200)
      } catch (error) {
        log('c2.reconcile.failed', { requestId, error: String(error) })
        return homeUnavailable
      }
    },

    async ledgerHead() {
      return (await hrcClient.tailEvents({ limit: 1 })).headHrcSeq
    },
  }
}

/** Opens a thread's own seat through its thread, under the lock every other open takes. */
function threadSeatOpener(
  hrcClient: AcpHrcClient,
  threads: ReturnType<typeof createThreads>
): OpenThreadSeat {
  return async (scopeRef, idempotencyKey) => {
    const id = dedicatedThreadId(scopeRef)
    if (!id || (await threads.read(id)).seatScopeRef !== scopeRef)
      return { refused: 'seat_not_owned' }
    const result = await threads.open(id, idempotencyKey)
    if (!result.ok) {
      const reason = String('reason' in result ? result.reason : result.outcome)
      if (result.outcome === 'unknown_outcome') throw new Error(reason)
      return { refused: reason }
    }
    const seat = (await threadSeats(hrcClient, scopeRef))[0]
    if (!seat?.runtimeId) throw new Error('thread_start_unconfirmed')
    const { hostSessionId, generation, runtimeId } = seat
    return { hostSessionId, generation, runtimeId }
  }
}

/** One service per instance config; created on server construction. */
export function ensureC2Service(
  deps: Pick<
    ResolvedAcpServerDeps,
    'c2' | 'hrcClient' | 'agentInspectionAuthority' | 'adminStore' | 'workClientForPrincipal'
  >
): void {
  const { c2, hrcClient, adminStore, workClientForPrincipal, agentInspectionAuthority } = deps
  if (c2 === undefined || hrcClient === undefined || existingC2Service(deps)) return
  const threads =
    adminStore && workClientForPrincipal
      ? createThreads({ adminStore, hrcClient, workClientForPrincipal, agentInspectionAuthority })
      : undefined
  registerCards(
    c2,
    createCardActions(hrcClient, threads && threadSeatOpener(hrcClient, threads)),
    log
  )
}
