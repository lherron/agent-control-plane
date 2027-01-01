/**
 * Hosts one classifying c2-core controller per ACP instance (T-12207).
 * Wires HRC observation, WRKQ card ownership, and the C2 action and artifact
 * endpoints into the server lifecycle. Card policy, receipts, and outcomes
 * belong to c2-core.
 */
import { createHash } from 'node:crypto'
import {
  type ActionRequest,
  type ActionResponse,
  Controller,
  type Input,
  PRODUCTION_VESTA,
  type Refusal,
  type StartedSeat,
  online,
  validateRequest,
  wireResponse,
} from '@praesidium/c2-core'
import { writeLogLine } from 'acp-core'

import type { AcpHrcClient, ResolvedAcpServerDeps } from '../deps.js'

import { mintArtifactId } from './artifacts.js'
import { READY_ROW_ID, canonicalCardOrigin, splitSessionRef } from './card-origins.js'
import {
  type C2HttpResult,
  C2_PHONE_PRINCIPAL,
  type CardActions,
  existingC2Service,
  registerCards,
} from './cards.js'
import { coalesce } from './coalesce.js'
import { type AcpC2Config, C2_DEFAULTS } from './config.js'
import { type C2HrcHost, createC2HrcHost } from './hrc-adapter.js'
import { hasDedicatedThreadBinding, seatRecord } from './thread-bindings.js'
import {
  type ThreadCardsInput,
  checkThreadCardAdmission,
  joinThreadCards,
  ordinaryCardPredicate,
  readCardReceipt,
  readThreadCardGraphs,
  readyOriginKey,
  unavailableCardsInput,
} from './thread-card-owners.js'
import { dedicatedThreadId, threadSeats } from './thread-hrc.js'
import { missingThreadRecord } from './thread-records.js'
import { createThreads } from './threads.js'

const C2_CONTROLLER_PRINCIPAL = 'system:c2-controller'

function log(event: string, data: Record<string, unknown>): void {
  writeLogLine({ level: 'info', component: 'acp-c2', event, data })
}

/**
 * Whether the seat has an HRC seat handoff created at/after `sinceIso`. HRC is the only handoff store. A
 * handoff is the seat's own (full `scopeRef`), so a sibling seat of the agent in the project does not
 * count. Undefined when the client cannot list seat handoffs; a failed read throws, which reads
 * `handoff=unknown`.
 */
function hrcHandoffSince(hrcClient: Pick<AcpHrcClient, 'listSeatHandoffs'>) {
  const list = hrcClient.listSeatHandoffs?.bind(hrcClient)
  if (list === undefined) return undefined
  return async (scopeRef: string, sinceIso: string): Promise<boolean | null> => {
    const since = Date.parse(sinceIso)
    if (Number.isNaN(since)) return null
    const { handoffs } = await list({ scopeRef, all: true })
    return handoffs.some((h) => h.scopeRef === scopeRef && Date.parse(h.createdAt) >= since)
  }
}

function toWireResponse(response: ActionResponse) {
  return wireResponse(response, mintArtifactId)
}

function createCardActions(
  config: AcpC2Config,
  hrcClient: AcpHrcClient,
  openThreadSeat?:
    | ((scopeRef: string, requestId: string) => Promise<StartedSeat | Refusal>)
    | undefined,
  deps?: Pick<ResolvedAcpServerDeps, 'workClientForPrincipal'>
): CardActions {
  const pollMs = config.pollMs ?? C2_DEFAULTS.pollMs

  const workClient = deps?.workClientForPrincipal
  const host: C2HrcHost = createC2HrcHost({
    client: hrcClient,
    openThreadSeat,
    vestaSeat: config.vestaSeat,
    principal: C2_CONTROLLER_PRINCIPAL,
    node: config.node,
    ownsUnscoped: config.vestaSeat === PRODUCTION_VESTA,
    literalInputTimeoutMs: config.literalInputTimeoutMs ?? C2_DEFAULTS.literalInputTimeoutMs,
    ...(workClient && {
      completedThreads: {
        refreshMs: pollMs,
        async read(scopeRef, id) {
          const work = await workClient(C2_PHONE_PRINCIPAL)
          try {
            const thread = await work.wrkq.task.show({ task: id })
            return (
              thread.kind === 'workstream' &&
              thread.id === id &&
              thread.state === 'completed' &&
              (await hasDedicatedThreadBinding(work, id, scopeRef))
            )
          } catch (error) {
            if (missingThreadRecord(error)) return false
            throw error
          }
        },
      },
    }),
    handoffSince: hrcHandoffSince(hrcClient),
    log: (line) => log('c2.host', { line }),
  })
  const canJoin = workClient !== undefined && hrcClient.readMemberContinuities !== undefined

  let globalGraphs: ReturnType<typeof readThreadCardGraphs> | undefined
  // Concurrent joins read the same graph under the same WRKQ principal.
  function sharedGraphs(work: Parameters<typeof readThreadCardGraphs>[0]) {
    globalGraphs ??= readThreadCardGraphs(work).finally(() => {
      globalGraphs = undefined
    })
    return globalGraphs
  }

  async function ordinaryInput(): Promise<Input> {
    const [seats, annotations] = await Promise.all([host.seats(), host.annotations()])
    return {
      seats,
      annotations,
      vestaSeat: config.vestaSeat,
      ...(config.node ? { node: config.node } : {}),
    }
  }
  async function joinedInput(
    captureOrdinary?: (input: Input) => void,
    readGraphs?: typeof sharedGraphs
  ): Promise<ThreadCardsInput> {
    const observed = ordinaryInput().catch((error: unknown) => {
      log('c2.ordinary.unavailable', { error: String(error) })
      return undefined
    })
    const ordinary = observed.then((input) => {
      const resolved = input ?? { seats: [], annotations: [], vestaSeat: config.vestaSeat }
      captureOrdinary?.(resolved)
      return resolved
    })
    if (!canJoin) return unavailableCardsInput(await ordinary)
    // Discovery and ordinary observations run independently until joining their candidates.
    try {
      const [work, node] = await Promise.all([
        workClient(C2_PHONE_PRINCIPAL),
        hrcClient.getStatus({ includeSessions: false }).then(({ node }) => node.nodeId),
      ])
      const joined = await joinThreadCards(hrcClient, work, ordinary, node, {
        graphs: readGraphs?.(work),
      })
      if (await observed) return joined
      return {
        ...joined,
        ownerReadComplete: false,
        threadCoverage: Object.fromEntries(
          Object.entries(joined.threadCoverage ?? {}).map(([id, coverage]) => [
            id,
            coverage === 'ready' ? 'partial' : coverage,
          ])
        ),
      }
    } catch (error) {
      log('c2.members.unavailable', { error: String(error) })
      return unavailableCardsInput(await ordinary)
    }
  }
  let joining: Promise<ThreadCardsInput> | undefined
  let joiningOrdinary: ReturnType<typeof ordinaryCardPredicate> | undefined
  function sharedInput(): Promise<ThreadCardsInput> {
    joining ??= joinedInput((ordinary) => {
      joiningOrdinary = ordinaryCardPredicate(ordinary)
    }, sharedGraphs).finally(() => {
      joining = undefined
      joiningOrdinary = undefined
    })
    return joining
  }

  async function preflightHostedAnswer(request: ActionRequest): Promise<C2HttpResult | undefined> {
    if (!canJoin || request.kind !== 'answer' || request.threadId) return undefined
    const ref = canonicalCardOrigin(request.key.sessionRef)
    const { scopeRef, laneRef } = splitSessionRef(ref)
    const checkCompletion = laneRef === 'main' && dedicatedThreadId(scopeRef) !== undefined
    const checkReady = request.answers?.some((answer) => answer.id === READY_ROW_ID)
    if (!checkCompletion && !checkReady) return undefined

    const refusal = (reason?: string): C2HttpResult => ({
      status: reason ? 503 : 200,
      body: toWireResponse({
        ok: false,
        outcome: reason ? 'not_submitted' : 'card_not_open',
        requestId: request.requestId,
        replayed: false,
        ...(reason && { reason }),
      }),
    })
    const saved = await readCardReceipt(hrcClient, ref, request.requestId)
    if (saved) return 'code' in saved ? refusal(saved.code) : undefined

    if (checkCompletion) {
      try {
        // A joined observation can still be in flight with a pre-close ordinary input.
        // Check that input or the ordinary HRC observation without awaiting the join.
        const inFlight = joiningOrdinary
        const ordinary = inFlight?.(ref) || ordinaryCardPredicate(await ordinaryInput())(ref)
        if (ordinary && (await host.refreshThreadSeat(scopeRef))) return refusal()
      } catch (error) {
        log('c2.thread.preflight_unavailable', { scopeRef, error: String(error) })
        return refusal('thread_owner_unavailable')
      }
    }

    if (checkReady) {
      const input = await joinedInput()
      if (
        !Object.keys(input.threadCoverage ?? {}).some((id) =>
          input.readyOrigins.has(readyOriginKey(ref, id))
        )
      )
        return refusal()
    }
    return undefined
  }

  const cardsHost: C2HrcHost = canJoin
    ? {
        ...host,
        canonicalOrigin: canonicalCardOrigin,
        readCardsInput: sharedInput,
        readOriginReceipt: ({ sessionRef, requestId }) =>
          readCardReceipt(hrcClient, sessionRef, requestId),
        async checkAnswerAdmission(query) {
          const [work, ordinary, node] = await Promise.all([
            workClient(C2_PHONE_PRINCIPAL),
            ordinaryInput(),
            host.node(),
          ])
          return checkThreadCardAdmission(hrcClient, work, ordinary, node, query)
        },
        async openAnswerOrigin({ sessionRef, requestId }) {
          const { scopeRef, laneRef } = splitSessionRef(sessionRef)
          const id = dedicatedThreadId(scopeRef)
          if (laneRef !== 'main' || !id || !openThreadSeat) return null
          const work = await workClient(C2_PHONE_PRINCIPAL)
          if ((await seatRecord(work, id)) !== scopeRef) return null
          return openThreadSeat(scopeRef, requestId)
        },
      }
    : host
  const controller = new Controller(cardsHost, {
    vestaSeat: config.vestaSeat,
    principal: C2_CONTROLLER_PRINCIPAL,
    actor: C2_PHONE_PRINCIPAL,
    classify: true,
    ...(config.node !== undefined ? { node: config.node } : {}),
    ...(config.settleMs !== undefined ? { settleMs: config.settleMs } : {}),
    ...(config.reviewAfterMs !== undefined ? { reviewAfterMs: config.reviewAfterMs } : {}),
    ...(config.graceMs !== undefined ? { graceMs: config.graceMs } : {}),
  })

  /**
   * The acted line (card contract §6), as c2-core words it (`response.acted`): after a
   * delivered answer or compose, one best-effort line to the live configured Vesta
   * seat through the fenced literal input. Never retried or queued; skipped when
   * Vesta is offline; its failure never changes the action's outcome.
   */
  async function sendActedLine(requestId: string, line: string): Promise<void> {
    try {
      const view = await controller.read()
      const vesta = view.seatRows.find((row) => row.scopeRef === config.vestaSeat)
      if (vesta === undefined || !online(vesta)) {
        log('c2.acted.skipped', { requestId, vestaOnline: false })
        return
      }
      const sent = await host.send(
        {
          sessionRef: vesta.sessionRef,
          hostSessionId: vesta.hostSessionId,
          generation: vesta.generation,
        },
        line,
        C2_CONTROLLER_PRINCIPAL
      )
      log('c2.acted', {
        requestId,
        ok: !('code' in sent),
        ...('code' in sent ? { code: sent.code } : {}),
      })
    } catch (error) {
      log('c2.acted.failed', { requestId, error: String(error) })
    }
  }

  const stopController = controller.start()
  // The controller acts on changes that a read finds, so an HRC event for a watched seat
  // starts one. The controller's own timer is the fallback.
  const reads = coalesce(
    () =>
      host.seats().catch((error: unknown) => log('c2.observe.failed', { error: String(error) })),
    Math.min(pollMs, 2_000)
  )
  const offDirty = host.onDirty(reads.kick)

  return {
    async act(raw) {
      const invalid = validateRequest(raw)
      if (invalid !== null)
        return { status: 400, body: { ok: false, code: 'invalid_request', reason: invalid } }
      const request = raw as ActionRequest
      const { scopeRef } = splitSessionRef(request.key.sessionRef)
      if ((!canJoin || request.kind !== 'answer') && workClient && dedicatedThreadId(scopeRef)) {
        try {
          await host.refreshThreadSeat(scopeRef)
        } catch (error) {
          log('c2.thread.preflight_unavailable', { scopeRef, error: String(error) })
          return {
            status: 503,
            body: toWireResponse({
              ok: false,
              outcome: 'not_submitted',
              requestId: request.requestId,
              replayed: false,
              reason: 'thread_owner_unavailable',
            }),
          }
        }
      }
      // Preflight reads the acted seat and Vesta fresh, never from the dirty-driven cache.
      host.freshen([scopeRef, config.vestaSeat])
      let response: ActionResponse
      try {
        const refused = await preflightHostedAnswer(request)
        if (refused) return refused
        response = await controller.act(request)
      } catch (error) {
        // An exception escaping act may follow a delivery: indeterminate, never resent.
        log('c2.act.failed', { requestId: request.requestId, error: String(error) })
        response = {
          ok: false,
          outcome: 'unknown_outcome',
          requestId: request.requestId,
          replayed: false,
          reason: 'controller_error',
        }
      }
      log('c2.act', { requestId: request.requestId, kind: request.kind, outcome: response.outcome })
      // c2-core decides the line and when one is due; ACP sends it once, never for a replay.
      if (!response.replayed && response.acted !== undefined)
        void sendActedLine(request.requestId, response.acted)

      return {
        status: response.outcome === 'not_submitted' ? 503 : 200,
        body: toWireResponse(response),
      }
    },

    async reconcile(requestId, sessionRef) {
      try {
        return {
          status: 200,
          body: toWireResponse(await controller.reconcile(requestId, sessionRef)),
        }
      } catch (error) {
        log('c2.reconcile.failed', { requestId, error: String(error) })
        return { status: 503, body: { ok: false, code: 'home_unavailable' } }
      }
    },

    async ledgerHead() {
      return (await hrcClient.tailEvents({ limit: 1 })).headHrcSeq
    },

    stop() {
      offDirty()
      reads.stop()
      stopController()
      host.close()
    },
  }
}

/**
 * The key a seat is opened under. HRC answers a repeated key with its first run, and the
 * answer is sent under the requestId, so an open under that id would swallow it.
 */
const openKey = (requestId: string) =>
  createHash('sha256').update(`card-open:${requestId}`).digest('hex')

/** One always-on service per instance config; created on server construction. */
export function ensureC2Service(deps: {
  c2?: AcpC2Config | undefined
  hrcClient?: AcpHrcClient | undefined
  agentInspectionAuthority?: ResolvedAcpServerDeps['agentInspectionAuthority'] | undefined
  adminStore?: ResolvedAcpServerDeps['adminStore'] | undefined
  workClientForPrincipal?: ResolvedAcpServerDeps['workClientForPrincipal'] | undefined
}): void {
  if (deps.c2 === undefined || deps.hrcClient === undefined) return
  if (!existingC2Service(deps)) {
    const { hrcClient, adminStore, workClientForPrincipal, agentInspectionAuthority } = deps
    const threads =
      adminStore && workClientForPrincipal
        ? createThreads({ adminStore, hrcClient, workClientForPrincipal, agentInspectionAuthority })
        : undefined
    const openThreadSeat = threads
      ? async (scopeRef: string, requestId: string): Promise<StartedSeat | Refusal> => {
          const id = scopeRef.split(':').at(-1) ?? ''
          const thread = await threads.read(id)
          if (thread.seatScopeRef !== scopeRef)
            return {
              code: 'start_failed',
              detail: { stage: 'declaration', reason: 'seat_not_owned' },
            }
          const result = await threads.open(id, openKey(requestId))
          if (!result.ok) {
            if (result.outcome === 'unknown_outcome')
              throw new Error(String('reason' in result ? result.reason : result.outcome))
            return {
              code: 'start_failed',
              detail: {
                stage: 'declaration',
                reason: 'reason' in result ? result.reason : result.outcome,
              },
            }
          }
          const seat = (await threadSeats(hrcClient, scopeRef))[0]
          if (!seat?.runtimeId) throw new Error('thread_start_unconfirmed')
          return {
            sessionRef: `${scopeRef}/lane:main`,
            hostSessionId: seat.hostSessionId,
            runtimeId: seat.runtimeId,
            generation: seat.generation,
            replayed: result.outcome === 'already_running',
          }
        }
      : undefined
    const service = createCardActions(deps.c2, hrcClient, openThreadSeat, deps)
    registerCards(deps.c2, service, log)
  }
}
