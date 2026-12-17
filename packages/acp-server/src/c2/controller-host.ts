/**
 * Hosts one classifying c2-core controller per ACP instance (T-12207).
 * Wires HRC observation, WRKQ card ownership, and the C2 action and artifact
 * endpoints into the server lifecycle. Card policy, receipts, and outcomes
 * belong to c2-core.
 */
import {
  type ActionRequest,
  type ActionResponse,
  Controller,
  type Input,
  PRODUCTION_VESTA,
  type Refusal,
  type StartedSeat,
  detailPathOf,
  online,
  project,
  projectThreadCards,
  validateRequest,
} from '@praesidium/c2-core'
import { writeLogLine } from 'acp-core'

import type { AcpHrcClient, ResolvedAcpServerDeps } from '../deps.js'

import { READY_ROW_ID, canonicalCardOrigin, splitSessionRef } from './card-origins.js'
import {
  type C2HttpResult,
  C2_PHONE_PRINCIPAL,
  type CardSource,
  existingC2Service,
  registerCards,
  snapshotBody,
  toWireResponse,
} from './cards.js'
import { type AcpC2Config, C2_DEFAULTS } from './config.js'
import { type C2HrcHost, createC2HrcHost } from './hrc-adapter.js'
import { createMemberCardsPager } from './member-cards.js'
import { hasDedicatedThreadBinding, seatRecord } from './thread-bindings.js'
import {
  type SnapshotPeerDiscovery,
  type ThreadCardView,
  type ThreadCardsInput,
  cardsDisplayDeadline,
  checkThreadCardAdmission,
  joinThreadCards,
  ordinaryCardPredicate,
  readCardReceipt,
  readThreadCardGraphs,
  readyOriginKey,
  unavailableCardsInput,
  withinOwnerRead,
} from './thread-card-owners.js'
import { dedicatedThreadId, threadSeats } from './thread-hrc.js'
import { type Thread, type ThreadExtensionLookup, missingThreadRecord } from './thread-records.js'
import { createQuestionCounter } from './thread-status.js'
import { createThreads } from './threads.js'

const C2_CONTROLLER_PRINCIPAL = 'system:c2-controller'

const SNAPSHOT_PEER_HEALTH_WAIT_MS = 3_000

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

function createC2Service(
  config: AcpC2Config,
  hrcClient: AcpHrcClient,
  openThreadSeat?:
    | ((scopeRef: string, requestId: string) => Promise<StartedSeat | Refusal>)
    | undefined,
  deps?: Pick<ResolvedAcpServerDeps, 'workClientForPrincipal'>
): CardSource {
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
  const skippedPeers = new Set<string>()
  function snapshotPeerObservation(): SnapshotPeerDiscovery {
    // Keep the exclusions fixed for this observation even if a probe finishes midway.
    const skipped = new Set(skippedPeers)
    return {
      skipped,
      onTimeout(node) {
        skipped.add(node)
        skippedPeers.add(node)
        log('c2.snapshot.peer_timed_out', { node })
      },
    }
  }
  let probingPeers = false
  let lastPeerProbeAt = Number.NEGATIVE_INFINITY
  function probeSkippedPeers(): void {
    if (!skippedPeers.size || probingPeers || performance.now() - lastPeerProbeAt < pollMs) return
    const skippedAtStart = new Set(skippedPeers)
    probingPeers = true
    lastPeerProbeAt = performance.now()
    void withinOwnerRead(
      hrcClient.getStatus({ includeSessions: false, includePeerHealth: true }),
      Date.now() + SNAPSHOT_PEER_HEALTH_WAIT_MS
    )
      .then(({ peerHealth }) => {
        for (const peer of peerHealth ?? []) {
          if (peer.state === 'healthy' && skippedAtStart.has(peer.nodeId)) {
            skippedPeers.delete(peer.nodeId)
            log('c2.snapshot.peer_recovered', { node: peer.nodeId })
          }
        }
      })
      .catch((error: unknown) => log('c2.snapshot.peer_probe_failed', { error: String(error) }))
      .finally(() => {
        probingPeers = false
      })
  }

  let globalGraphs: ReturnType<typeof readThreadCardGraphs> | undefined
  // The controller and snapshot can join the same graph under the same WRKQ principal.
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
    threads?: readonly Thread[],
    captureOrdinary?: (input: Input) => void,
    view?: ThreadCardView,
    globalRead?: 'shared' | SnapshotPeerDiscovery,
    extensions?: ThreadExtensionLookup
  ): Promise<ThreadCardsInput> {
    const deadline = view ? cardsDisplayDeadline(view) : undefined
    const read = <T>(pending: Promise<T>) =>
      deadline === undefined ? pending : withinOwnerRead(pending, deadline)
    const observed = read(ordinaryInput()).catch((error: unknown) => {
      log('c2.ordinary.unavailable', { error: String(error) })
      return undefined
    })
    const ordinary = observed.then((input) => {
      const resolved = input ?? { seats: [], annotations: [], vestaSeat: config.vestaSeat }
      captureOrdinary?.(resolved)
      return resolved
    })
    if (!canJoin)
      return unavailableCardsInput(
        await ordinary,
        threads?.map((thread) => thread.id)
      )
    // Discovery and ordinary observations run independently until joining their candidates.
    try {
      const [work, node] = await read(
        Promise.all([
          workClient(C2_PHONE_PRINCIPAL),
          view
            ? host.node()
            : hrcClient.getStatus({ includeSessions: false }).then(({ node }) => node.nodeId),
        ])
      )
      const joined = await joinThreadCards(
        hrcClient,
        work,
        ordinary,
        node,
        threads,
        undefined,
        deadline,
        extensions
          ? { readGraphs: () => readThreadCardGraphs(work, threads, extensions) }
          : globalRead && {
              readGraphs: () => sharedGraphs(work),
              ...(globalRead !== 'shared' && { snapshotPeers: globalRead }),
            }
      )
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
      return unavailableCardsInput(
        await ordinary,
        threads?.map((thread) => thread.id)
      )
    }
  }
  let joining: Promise<ThreadCardsInput> | undefined
  let joiningOrdinary: ReturnType<typeof ordinaryCardPredicate> | undefined
  function sharedInput(): Promise<ThreadCardsInput> {
    joining ??= joinedInput(
      undefined,
      (ordinary) => {
        joiningOrdinary = ordinaryCardPredicate(ordinary)
      },
      undefined,
      'shared'
    ).finally(() => {
      joining = undefined
      joiningOrdinary = undefined
    })
    return joining
  }

  const memberCards = createMemberCardsPager(sharedInput)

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

  async function observeSnapshot() {
    probeSkippedPeers()
    // The three controller-facing reads join the same host observation before yielding.
    const [input, asksReadTimes, node] = await Promise.all([
      canJoin ? joinedInput(undefined, undefined, undefined, snapshotPeerObservation()) : undefined,
      host.asksReadTimes(),
      host.node(),
    ])
    const view = input ? project(input, new Date().toISOString()) : await controller.read()
    const body = snapshotBody(view, input)
    return {
      body,
      asOf: view.asOf,
      node,
      asksReadTimes,
      ...(input && { memberOwnersComplete: input.ownerReadComplete }),
    }
  }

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

  const countQuestions = createQuestionCounter()
  let cardRead = 0
  const stopController = controller.start()

  return {
    observe: observeSnapshot,
    onDirty: host.onDirty,

    async threadCards(threads, view, extensions) {
      const read = ++cardRead
      const open = threads.filter((thread) => thread.state === 'open')
      const input = open.length
        ? await joinedInput(open, undefined, view ?? 'drawer', undefined, extensions)
        : undefined
      const now = new Date().toISOString()
      return new Map(
        threads.map((thread) => {
          const scoped =
            input && thread.state === 'open'
              ? projectThreadCards(input, thread.id, now)
              : { wire: 2 as const, status: 'ready' as const, entries: [] }
          const questions = countQuestions(
            thread.id,
            read,
            scoped,
            input?.readyThreads.has(thread.id)
          )
          return [thread.id, { cards: scoped, questions }]
        })
      )
    },

    memberCards,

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

    async detailPath(sessionRef, rowId) {
      return detailPathOf(await controller.read(), sessionRef, rowId)
    },
    stop() {
      stopController()
      host.close()
    },
  }
}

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
          const result = await threads.open(id, requestId)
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
    const service = createC2Service(deps.c2, hrcClient, openThreadSeat, deps)
    registerCards(deps.c2, service, log)
  }
}
