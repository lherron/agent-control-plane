/**
 * The always-on C2 controller host in ACP (T-12207; C2 rev 4 D2, D9).
 *
 * One c2-core `Controller` per ACP instance with `classify: true`, ticking on
 * every HRC observation change and at least every 30 s. ACP adds only
 * transport: the snapshot cache and its opaque revision, the bounded long
 * poll, the last-good stale snapshot, artifact resolution, and mapping c2-core
 * cards to the wire through `toWire` / `wireCard` with ACP-minted artifact ids.
 * Card policy, receipts and outcomes are c2-core's.
 */
import {
  type ActionKind,
  type ActionRequest,
  type ActionResponse,
  Controller,
  type Input,
  PRODUCTION_VESTA,
  type Refusal,
  type StartedSeat,
  type ThreadCards,
  WIRE_VERSION,
  compareItems,
  online,
  project,
  projectMemberCards,
  projectThreadCards,
  sessionRefOf,
  toWire,
  validateRequest,
  wireEntry,
  wireItem,
  wireResponse,
} from '@praesidium/c2-core'
import { writeLogLine } from 'acp-core'

import type { AcpHrcClient, ResolvedAcpServerDeps } from '../deps.js'
import {
  expireInputOnGenerationBump,
  reconcileQueuedInputContexts,
} from '../input-admission/expire-queued-input.js'
import { mintArtifactId, serveArtifact } from './artifacts.js'
import { READY_ROW_ID, canonicalCardOrigin, isAskRecord } from './card-origins.js'
import { type AcpC2Config, C2_DEFAULTS, defaultArtifactRoots } from './config.js'
import { type C2HrcHost, createC2HrcHost, splitSessionRef } from './hrc-adapter.js'
import { hasDedicatedThreadBinding, seatRecord } from './thread-bindings.js'
import {
  type DetailGraphHints,
  type SnapshotPeerDiscovery,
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
import { type Thread, missingThreadRecord } from './thread-records.js'
import { encodeWorkspaceCursor, workspaceCursor } from './thread-workspace.js'
import { createThreads } from './threads.js'
import type { C2WireBody } from './waiting-snapshot.js'

export const C2_CONTROLLER_PRINCIPAL = 'system:c2-controller'
export const C2_PHONE_PRINCIPAL = 'agent:lance'
export const C2_ACTION_KINDS = [
  'answer',
  'compose',
  'jump',
  'delegate',
  'rotate',
  'elucidate',
  'release',
  'delete',
  'snooze',
] as const satisfies readonly ActionKind[]
// The advertised `capabilities.actions` must name every kind c2-core accepts: the
// phone gates Send on it, and a kind missing here silently disables that action
// (card contract §12.3). This fails typecheck at the pin bump instead of in the field.
type MissingActionKinds = Exclude<ActionKind, (typeof C2_ACTION_KINDS)[number]>
const allActionKindsAdvertised: [MissingActionKinds] extends [never] ? true : never = true
void allActionKindsAdvertised
export const LONG_POLL_MAX_MS = 25_000
/** A GET older than this kicks a background refresh (never waited on). */
export const SNAPSHOT_FRESH_MS = 5_000
/** Cold start only: how long a GET waits for the first snapshot before home_unavailable. */
export const COLD_SNAPSHOT_WAIT_MS = 10_000
const SNAPSHOT_PEER_HEALTH_WAIT_MS = 3_000

type WireThreadCards = Omit<ThreadCards, 'entries'> & { entries: ReturnType<typeof wireEntry>[] }
type MemberCardsBatch = {
  wire: 2
  status: ThreadCards['status']
  revision: string
  entries: ReturnType<typeof wireEntry>[]
  feed: MarkedFeedItem[]
}
type MarkedFeedItem = ReturnType<typeof wireItem> & { ordinaryThreadAsk?: { threadId: string } }

type Snapshot = {
  body: C2WireBody
  revision: string
  asOf: string
  okAt: number
  node: string
  asksReadTimes: ReadonlyMap<string, number>
  memberOwnersComplete?: boolean
}
type FullSnapshot = C2WireBody & {
  ok: true
  wire: number
  revision: string
  asOf: string
  home: { node: string; reachable: boolean; ageMs: number; stale: boolean }
  capabilities: { actions: ActionKind[]; artifacts: boolean; longPoll: boolean }
}
type SnapshotResult =
  | { status: 503; body: { ok: false; code: string }; timing: C2SnapshotTiming }
  | {
      status: 200
      body: FullSnapshot | { ok: true; unchanged: true; revision: string }
      source: Snapshot
      reachable: boolean
      timing: C2SnapshotTiming
    }
export type C2HttpResult = { status: number; body: unknown }

/**
 * How one snapshot GET was answered, as fields on its `http.request` line (Foundry's
 * request-timing contract, R-00916; no payload, no credentials). `read`: `cold` waited
 * for the first read on a cold cache (wins over poll), `poll` parked on a matching
 * `after`, else `warm`. `waitMs` is the cold wait plus the poll wait, so serve time is
 * durationMs - waitMs. `pollsOpen` counts other parked long polls when this one
 * arrived. `mode` says whether the request named a revision (`after`).
 */
export type C2SnapshotTiming = {
  read: 'warm' | 'cold' | 'poll'
  waitMs: number
  pollsOpen: number
  outcome: 'full' | 'unchanged' | 'unavailable'
  mode: 'immediate' | 'revision'
}

export type C2Service = {
  snapshot(query: {
    after?: string | undefined
    waitMs?: number | undefined
  }): Promise<SnapshotResult>
  act(raw: unknown): Promise<C2HttpResult>
  threadCards(
    threads: readonly Thread[],
    view?: 'detail' | 'drawer'
  ): Promise<Map<string, WireThreadCards>>
  memberCards(cursor: string | null): Promise<C2HttpResult>
  reconcile(requestId: string, sessionRef: string): Promise<C2HttpResult>
  artifact(id: string): Promise<Response>
  stop(): void
}

function regularFeedItem(
  item: ReturnType<typeof wireItem>,
  input: ThreadCardsInput
): MarkedFeedItem {
  if (item.rowId !== READY_ROW_ID || item.kind !== 'row') return item
  const ref = item.seat.sessionRef
  if (item.task && input.readyOrigins.has(readyOriginKey(ref, item.task))) return item
  const { actions: _actions, ...row } = item
  const proof = input.originRows?.find(
    (entry) => entry.sessionRef === ref && entry.rowId === item.rowId
  )
  const record = input.annotations.find(
    (annotation) => isAskRecord(annotation) && sessionRefOf(annotation) === ref
  )
  const threadId =
    proof?.threadIds.find((id) => id === item.task) ?? proof?.threadIds.slice().sort()[0]
  const marker =
    item.answerable && proof?.deliverable && record?.updatedAt === item.recordUpdatedAt && threadId
      ? { ordinaryThreadAsk: { threadId } }
      : {}
  return { ...row, answerable: false, waiting: row.waiting && Boolean(proof), ...marker }
}

function memberCardsBatch(input: ThreadCardsInput): MemberCardsBatch {
  const now = new Date().toISOString()
  const ordinary = project(input, now)
  const members = projectMemberCards(input, now)
  const protectedReady = (ref: string, rowId: string | undefined, task: string | undefined) =>
    rowId === READY_ROW_ID &&
    task !== undefined &&
    input.readyOrigins.has(readyOriginKey(ref, task))
  const entries = new Map(
    members.entries.map((entry) => [
      entry.key.sessionRef,
      wireEntry(
        {
          ...entry,
          rows: entry.rows.filter((row) => !protectedReady(entry.key.sessionRef, row.id, row.task)),
        },
        mintArtifactId
      ),
    ])
  )
  const feed = new Map<string, MarkedFeedItem>()
  const key = (item: MarkedFeedItem) => JSON.stringify([item.seat.sessionRef, item.itemId])
  for (const raw of members.feed) {
    if (!protectedReady(raw.seat.sessionRef, raw.rowId, raw.task)) {
      const item = regularFeedItem(wireItem(raw, mintArtifactId), input)
      feed.set(key(item), item)
    }
  }
  const scoped = new Map<string, ThreadCards>()
  for (const raw of ordinary.feed) {
    const item = regularFeedItem(wireItem(raw, mintArtifactId), input)
    const id = item.ordinaryThreadAsk?.threadId
    if (!id) continue
    let cards = scoped.get(id)
    if (!cards) {
      cards = projectThreadCards(input, id, now)
      scoped.set(id, cards)
    }
    const entry = cards.entries.find(
      (entry) =>
        entry.key.sessionRef === item.seat.sessionRef &&
        entry.expectUpdatedAt === item.recordUpdatedAt &&
        entry.rows.some((row) => row.id === item.rowId)
    )
    if (!entry) continue
    feed.set(key(item), item)
    const prior = entries.get(entry.key.sessionRef)
    if (!prior) entries.set(entry.key.sessionRef, wireEntry(entry, mintArtifactId))
  }
  const body = {
    wire: 2 as const,
    status: input.ownerReadComplete
      ? ('ready' as const)
      : entries.size || feed.size
        ? ('partial' as const)
        : ('unavailable' as const),
    entries: [...entries.values()].filter((entry) => entry.rows.length),
    feed: [...feed.values()].sort(
      (a, b) => compareItems(a, b) || a.seat.sessionRef.localeCompare(b.seat.sessionRef)
    ),
  }
  return { ...body, revision: Bun.hash(JSON.stringify(body)).toString(36) }
}

function memberCardsPager() {
  const revisions = new Map<string, { batch: MemberCardsBatch; expires: number }>()
  const originLimit = 50
  return async (
    cursor: string | null,
    input: () => Promise<ThreadCardsInput>
  ): Promise<C2HttpResult> => {
    const now = Date.now()
    for (const [revision, data] of revisions) if (data.expires <= now) revisions.delete(revision)
    let batch: MemberCardsBatch
    let offset = 0
    if (cursor) {
      let revision: string
      try {
        const position = workspaceCursor('member-cards', 'loopback', cursor, (data) => {
          if (!data || typeof data !== 'object' || !('revision' in data) || !('offset' in data))
            return null
          const { revision, offset } = data
          return typeof revision === 'string' &&
            typeof offset === 'number' &&
            Number.isSafeInteger(offset) &&
            offset >= originLimit &&
            offset % originLimit === 0
            ? { revision, offset }
            : null
        })
        if (!position) throw new Error('missing_cursor')
        ;({ revision, offset } = position)
      } catch {
        return { status: 400, body: { ok: false, code: 'invalid_cursor' } }
      }
      const retained = revisions.get(revision)
      if (!retained) return { status: 409, body: { ok: false, code: 'revision_expired' } }
      batch = retained.batch
    } else {
      try {
        batch = memberCardsBatch(await input())
      } catch {
        batch = { wire: 2, status: 'unavailable', revision: 'unavailable', entries: [], feed: [] }
      }
    }
    const refs = [
      ...new Set([
        ...batch.entries.map((entry) => entry.key.sessionRef),
        ...batch.feed.map((item) => item.seat.sessionRef),
      ]),
    ].sort()
    if (offset && offset >= refs.length)
      return { status: 400, body: { ok: false, code: 'invalid_cursor' } }
    const page = new Set(refs.slice(offset, offset + originLimit))
    const nextCursor =
      refs.length > offset + originLimit
        ? encodeWorkspaceCursor('member-cards', 'loopback', {
            revision: batch.revision,
            offset: offset + originLimit,
          })
        : null
    if (nextCursor && !cursor) {
      revisions.delete(batch.revision)
      if (revisions.size >= 8) {
        const oldest = revisions.keys().next().value
        if (oldest !== undefined) revisions.delete(oldest)
      }
      revisions.set(batch.revision, { batch, expires: now + 60_000 })
    }
    return {
      status: 200,
      body: {
        ...batch,
        entries: batch.entries.filter((entry) => page.has(entry.key.sessionRef)),
        feed: batch.feed.filter((item) => page.has(item.seat.sessionRef)),
        nextCursor,
      },
    }
  }
}

function log(event: string, data: Record<string, unknown>): void {
  writeLogLine({ level: 'info', component: 'acp-c2', event, data })
}

/**
 * Whether the seat has an HRC seat handoff created at/after `sinceIso`. HRC is the only handoff store. A
 * handoff is the seat's own (full `scopeRef`), so a sibling seat of the agent in the project does not
 * count. Undefined when the client cannot list seat handoffs; a failed read throws, which reads
 * `handoff=unknown`.
 */
export function hrcHandoffSince(hrcClient: Pick<AcpHrcClient, 'listSeatHandoffs'>) {
  const list = hrcClient.listSeatHandoffs?.bind(hrcClient)
  if (list === undefined) return undefined
  return async (scopeRef: string, sinceIso: string): Promise<boolean | null> => {
    const since = Date.parse(sinceIso)
    if (Number.isNaN(since)) return null
    const { handoffs } = await list({ scopeRef, all: true })
    return handoffs.some((h) => h.scopeRef === scopeRef && Date.parse(h.createdAt) >= since)
  }
}

export function createC2Service(
  config: AcpC2Config,
  hrcClient: AcpHrcClient,
  openThreadSeat?:
    | ((scopeRef: string, requestId: string) => Promise<StartedSeat | Refusal>)
    | undefined,
  queueDeps?: Parameters<typeof expireInputOnGenerationBump>[0] &
    Pick<ResolvedAcpServerDeps, 'workClientForPrincipal'>
): C2Service {
  const pollMs = config.pollMs ?? C2_DEFAULTS.pollMs
  const coalesceMs = Math.min(pollMs, 2_000)
  const roots = config.artifactRoots ?? defaultArtifactRoots()
  const workClient = queueDeps?.workClientForPrincipal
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
    ...(queueDeps !== undefined
      ? {
          onFollowReady: (signal) => reconcileQueuedInputContexts(queueDeps, hrcClient, signal),
          onLifecycleEvent: (event) => expireInputOnGenerationBump(queueDeps, event),
        }
      : {}),
    log: (line) => log('c2.host', { line }),
  })
  const canJoin = workClient !== undefined && hrcClient.readMemberContinuities !== undefined
  const detailGraphHints: DetailGraphHints = new Map()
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
    view?: 'detail' | 'drawer',
    globalRead?: 'shared' | SnapshotPeerDiscovery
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
        view === 'detail' ? detailGraphHints : undefined,
        globalRead && {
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
  const memberPage = memberCardsPager()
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

  async function preflightHostedAnswer(request: ActionRequest): Promise<C2HttpResult | undefined> {
    if (!canJoin || request.kind !== 'answer' || request.threadId) return undefined
    const ref = canonicalCardOrigin(request.key.sessionRef)
    const { scopeRef, laneRef } = splitSessionRef(ref)
    const checkCompletion = laneRef === 'main' && dedicatedThreadId(scopeRef) !== undefined
    const checkReady = request.answers?.some((answer) => answer.id === READY_ROW_ID)
    if (!checkCompletion && !checkReady) return undefined

    const refusal = (reason?: string): C2HttpResult => ({
      status: reason ? 503 : 200,
      body: wireResponse(
        {
          ok: false,
          outcome: reason ? 'not_submitted' : 'card_not_open',
          requestId: request.requestId,
          replayed: false,
          ...(reason && { reason }),
        },
        mintArtifactId
      ),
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

  // The warm snapshot (T-12227). The poll timer refreshes it in the background;
  // a phone GET reads it and never waits on an HRC observation once it exists.
  let last: Snapshot | undefined
  /** The last background refresh failed: serve `last` as stale until one succeeds. */
  let unreachable = false
  const waiters = new Set<() => void>()
  let refreshing: Promise<Snapshot> | null = null

  async function readSnapshot(): Promise<Snapshot> {
    probeSkippedPeers()
    // The three controller-facing reads join the same host observation before yielding.
    const [input, asksReadTimes, node] = await Promise.all([
      canJoin ? joinedInput(undefined, undefined, undefined, snapshotPeerObservation()) : undefined,
      host.asksReadTimes(),
      host.node(),
    ])
    const view = input ? project(input, new Date().toISOString()) : await controller.read()
    const ordinary = toWire(view, mintArtifactId)
    const body = input
      ? { ...ordinary, feed: ordinary.feed.map((item) => regularFeedItem(item, input)) }
      : ordinary
    const revision = Bun.hash(JSON.stringify(body)).toString(36)
    const snapshot: Snapshot = {
      body,
      revision,
      asOf: view.asOf,
      okAt: Date.now(),
      node,
      asksReadTimes,
      ...(input && { memberOwnersComplete: input.ownerReadComplete }),
    }
    const changed = last?.revision !== revision
    last = snapshot
    unreachable = false
    if (changed) {
      for (const wake of waiters) wake()
    }
    return snapshot
  }

  function refresh(): Promise<Snapshot> {
    if (refreshing === null) {
      refreshing = readSnapshot()
        .catch((error: unknown) => {
          unreachable = true
          throw error
        })
        .finally(() => {
          refreshing = null
        })
    }
    return refreshing
  }

  function refreshInBackground(): void {
    void refresh().catch(() => undefined)
  }

  // T-12421 (b): an HRC event for a watched seat starts a read now, at most one
  // per coalesceMs (leading edge); events inside the window get one trailing read,
  // as do events that land while a read is in flight. The poll timer stays.
  let stopped = false
  let lastKickAt = Number.NEGATIVE_INFINITY
  let trailing: ReturnType<typeof setTimeout> | null = null
  let afterInFlight = false
  function kick(): void {
    if (trailing !== null || stopped) return
    const wait = lastKickAt + coalesceMs - Date.now()
    if (wait > 0) {
      trailing = setTimeout(() => {
        trailing = null
        kick()
      }, wait)
      return
    }
    if (refreshing !== null) {
      // The in-flight read took its dirty set before this event: read once more after it.
      if (!afterInFlight) {
        afterInFlight = true
        void refreshing
          .catch(() => undefined)
          .then(() => {
            afterInFlight = false
            kick()
          })
      }
      return
    }
    lastKickAt = Date.now()
    refreshInBackground()
  }
  const offDirty = host.onDirty(kick)

  /** The cached snapshot, or on a cold start the first read within its bound. */
  async function current(): Promise<{ snapshot: Snapshot; reachable: boolean } | undefined> {
    if (last !== undefined) {
      if (Date.now() - last.okAt > SNAPSHOT_FRESH_MS) refreshInBackground()
      return { snapshot: last, reachable: !unreachable }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const bound = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), COLD_SNAPSHOT_WAIT_MS)
    })
    try {
      const first = await Promise.race([refresh(), bound])
      if (first !== undefined) return { snapshot: first, reachable: true }
      log('c2.home_unavailable', { error: `no snapshot within ${COLD_SNAPSHOT_WAIT_MS}ms` })
    } catch (error) {
      log('c2.home_unavailable', { error: String(error) })
    } finally {
      clearTimeout(timer)
    }
    return undefined
  }

  function full(snapshot: Snapshot, reachable: boolean): FullSnapshot {
    const ageMs = reachable ? 0 : Date.now() - snapshot.okAt
    return {
      ok: true as const,
      wire: WIRE_VERSION,
      revision: snapshot.revision,
      asOf: snapshot.asOf,
      home: { node: snapshot.node, reachable, ageMs, stale: !reachable },
      ...snapshot.body,
      capabilities: { actions: [...C2_ACTION_KINDS], artifacts: true, longPoll: true },
    }
  }

  function toWireResponse(response: ActionResponse) {
    return wireResponse(response, mintArtifactId)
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

  const stopController = controller.start()
  const poll = setInterval(refreshInBackground, pollMs)
  void refresh().catch((error) => log('c2.observe.failed', { error: String(error) }))

  return {
    async snapshot({ after, waitMs }) {
      const cold = last === undefined
      const startedAt = performance.now()
      const timing: C2SnapshotTiming = {
        read: cold ? 'cold' : 'warm',
        waitMs: 0,
        pollsOpen: waiters.size,
        outcome: 'unavailable',
        mode: after === undefined ? 'immediate' : 'revision',
      }
      const read = await current()
      if (cold) timing.waitMs = Math.round(performance.now() - startedAt)
      if (read === undefined)
        return { status: 503, body: { ok: false, code: 'home_unavailable' }, timing }
      const { snapshot, reachable } = read
      if (after === undefined || snapshot.revision !== after)
        return {
          status: 200,
          body: full(snapshot, reachable),
          source: snapshot,
          reachable,
          timing: { ...timing, outcome: 'full' },
        }

      const wait = Math.min(waitMs ?? LONG_POLL_MAX_MS, LONG_POLL_MAX_MS)
      if (wait > 0) {
        const pollStartedAt = performance.now()
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer)
            waiters.delete(done)
            resolve()
          }
          const timer = setTimeout(done, wait)
          waiters.add(done)
        })
        if (!cold) timing.read = 'poll'
        timing.waitMs += Math.round(performance.now() - pollStartedAt)
      }
      const latest = last ?? snapshot
      if (latest.revision === after)
        return {
          status: 200,
          body: { ok: true, unchanged: true, revision: after },
          source: latest,
          reachable: !unreachable,
          timing: { ...timing, outcome: 'unchanged' },
        }
      // Waiters wake only from a successful read, so a changed `last` is current.
      return {
        status: 200,
        body: full(latest, true),
        source: latest,
        reachable: true,
        timing: { ...timing, outcome: 'full' },
      }
    },

    async threadCards(threads, view = 'drawer') {
      const open = threads.filter((thread) => thread.state === 'open')
      const input = open.length ? await joinedInput(open, undefined, view) : undefined
      const now = new Date().toISOString()
      return new Map(
        threads.map((thread) => {
          const scoped =
            input && thread.state === 'open'
              ? projectThreadCards(input, thread.id, now)
              : { wire: 2 as const, status: 'ready' as const, entries: [] }
          return [
            thread.id,
            { ...scoped, entries: scoped.entries.map((entry) => wireEntry(entry, mintArtifactId)) },
          ]
        })
      )
    },

    async memberCards(cursor) {
      return memberPage(cursor, sharedInput)
    },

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
      refreshInBackground()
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

    async artifact(id) {
      try {
        return serveArtifact(id, await controller.read(), roots)
      } catch (error) {
        log('c2.artifact.failed', { error: String(error) })
        return Response.json({ ok: false, code: 'home_unavailable' }, { status: 503 })
      }
    },

    stop() {
      clearInterval(poll)
      stopped = true
      offDirty()
      if (trailing !== null) clearTimeout(trailing)
      stopController()
      host.close()
      for (const wake of waiters) wake()
    },
  }
}

const services = new WeakMap<AcpC2Config, C2Service>()

export function existingC2Service(deps: { c2?: AcpC2Config | undefined }) {
  return deps.c2 ? services.get(deps.c2) : undefined
}

/** One always-on service per instance config; created on server construction. */
export function ensureC2Service(
  deps: Parameters<typeof expireInputOnGenerationBump>[0] & {
    c2?: AcpC2Config | undefined
    hrcClient?: AcpHrcClient | undefined
    agentInspectionAuthority?: ResolvedAcpServerDeps['agentInspectionAuthority'] | undefined
    adminStore?: ResolvedAcpServerDeps['adminStore'] | undefined
    workClientForPrincipal?: ResolvedAcpServerDeps['workClientForPrincipal'] | undefined
  }
): C2Service | undefined {
  if (deps.c2 === undefined || deps.hrcClient === undefined) return undefined
  let service = services.get(deps.c2)
  if (service === undefined) {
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
    service = createC2Service(deps.c2, hrcClient, openThreadSeat, deps)
    services.set(deps.c2, service)
  }
  return service
}

export function stopC2Service(deps: { c2?: AcpC2Config | undefined }): void {
  if (deps.c2 === undefined) return
  services.get(deps.c2)?.stop()
  services.delete(deps.c2)
}

/** Production config: the default Vesta seat unless this instance names another. */
export function c2ConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AcpC2Config {
  const vestaSeat = env['ACP_C2_VESTA_SEAT']?.trim()
  const duration = (key: string, fallback: number) => {
    const value = Number(env[key])
    return Number.isFinite(value) && value > 0 ? value : fallback
  }
  return {
    vestaSeat: vestaSeat !== undefined && vestaSeat !== '' ? vestaSeat : PRODUCTION_VESTA,
    threadIdleMs: duration('ACP_C2_THREAD_IDLE_MS', 14_400_000),
    threadSweepMs: duration('ACP_C2_THREAD_SWEEP_MS', 600_000),
  }
}
