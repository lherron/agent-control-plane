/**
 * C2 observation over the local HRC socket. One bounded lifecycle follower
 * invalidates exact seats. Bootstrap and stream recovery discover continuities
 * and c2 rows once; unchanged seats never trigger age-based HRC reads.
 * Action freshen and literal-input fences remain authoritative fresh reads.
 */
import { HrcDomainError, type HrcLifecycleEvent } from 'hrc-core'

import type { AnnotationRow, Attention, C2Host, SeatRow } from '@praesidium/c2-core'
import { scopePredicate } from '@praesidium/c2-core'

import type { AcpHrcClient } from '../deps.js'
import {
  type C2HrcCommandClient,
  type C2HrcCommandOptions,
  createC2HrcCommands,
} from './hrc-commands.js'
import { createRuntimeEnds } from './hrc-runtime-ends.js'
import { mapLimit } from './map-limit.js'
import { dedicatedThreadId } from './thread-hrc.js'

type C2HrcClient = C2HrcCommandClient &
  Pick<
    AcpHrcClient,
    | 'getStatus'
    | 'listRuntimes'
    | 'listSessionAnnotations'
    | 'listSessions'
    | 'readSessionAnnotationPresence'
    | 'tailEvents'
    | 'watchBoundedEvents'
  >

type C2HrcHostOptions = C2HrcCommandOptions & {
  client: C2HrcClient
  vestaSeat: string
  node?: string | undefined
  /**
   * Also observe every seat holding c2 rows, outside the scope, so the owner's
   * lifecycle ends narrowed-out cards (D5). Only the production-Vesta instance
   * owns those; any other instance (a fixture) sees just its Vesta and scope.
   */
  ownsUnscoped: boolean
  completedThreads?: {
    refreshMs: number
    read(scopeRef: string, id: string): Promise<boolean>
  }
  /** Handoff lookup (T-12233 §4); absent means the rotated wake reads `handoff=unknown`. */
  handoffSince?: ((scopeRef: string, sinceIso: string) => Promise<boolean | null>) | undefined
  onFollowReady?(signal: AbortSignal): Promise<void>
  onLifecycleEvent?(event: HrcLifecycleEvent): void
  log(line: string): void
}

export type C2HrcHost = C2Host & {
  /** Provenance from the same shared observation as seats() and annotations(). */
  asksReadTimes(): Promise<ReadonlyMap<string, number>>
  /** This node's id: configured, else HRC's declared `status.node.nodeId`. */
  node(): Promise<string>
  /** The next read re-reads these seats from HRC and joins no earlier observation. */
  freshen(scopeRefs: readonly string[]): void
  refreshThreadSeat(scopeRef: string): Promise<boolean | undefined>
  /**
   * Called when an HRC event marks a watched seat dirty, so the caller can
   * start a read now rather than on its next poll (T-12421 amendment b).
   */
  onDirty(cb: () => void): () => void
  /** Stop the event follower. */
  close(): void
}

const SCAN_CONCURRENCY = 8
const TASK_SEAT = /:task:T-/
const FOLLOW_BACKOFF_MIN_MS = 500
const FOLLOW_BACKOFF_MAX_MS = 30_000

type Observation = {
  seats: SeatRow[]
  annotations: AnnotationRow[]
  asksReadTimes: ReadonlyMap<string, number>
}

/** One seat's last read: its live row (absent when unobservable or unknown) and its rows. */
type SeatRows = { rows: AnnotationRow[]; readAt?: number }
type SeatObservation = SeatRows & { seat?: SeatRow }
type MembershipUpdate = { event: HrcLifecycleEvent; status: 'archived' | 'active' }

function isAsks(row: AnnotationRow): boolean {
  return row.subject === 'seat' && row.ns === 'hrc' && row.kind === 'asks'
}

function toAttention(a: SessionAttentionWire | null | undefined): Attention | null {
  if (a === null || a === undefined) return null
  return {
    source: a.source,
    state: a.state,
    kind: a.kind,
    at: a.at,
    excerpt: a.excerpt ?? null,
    // The turn's whole final message (T-12644); absent from an older HRC.
    ...(typeof a.text === 'string' ? { text: a.text } : {}),
  }
}

type SessionAttentionWire = {
  source: string
  state: string
  kind: string
  at: string
  excerpt?: string | null | undefined
  text?: string | undefined
}

export function createC2HrcHost(options: C2HrcHostOptions): C2HrcHost {
  const { client, vestaSeat, log } = options
  const listeners = new Set<() => void>()
  const dirtyListeners = new Set<() => void>()
  /** Vesta and every target of the last completed pass. */
  let watchedSeats = new Set<string>()
  let resolvedNode: string | undefined = options.node
  let continuityHosts = new Map<string, string>()
  let archivedSeats = new Set<string>()
  const membershipUpdates: MembershipUpdate[] = []
  let rowSeats = new Set<string>()
  let resyncRevision = 1
  let syncedRevision = 0
  let sweeping: Promise<void> | null = null
  let observing: { promise: Promise<Observation>; epoch: number } | null = null
  let fingerprint: string | undefined
  /** Last observation of each watched seat (Vesta included). */
  const cache = new Map<string, SeatObservation>()
  const threadVisibility = new Map<
    string,
    { completed?: boolean; checkedAt: number; pending?: Promise<boolean> | undefined }
  >()
  /** Seats an event (or a write) touched since they were last read. */
  const dirty = new Set<string>()
  /** The next read re-reads every watched seat. */
  let allDirty = true
  /** Bumped by every write and `freshen`; an observation started under an older epoch is not joined. */
  let epoch = 0
  /** Last fully consumed row and its ledger fence. */
  let lastSeq: number | undefined
  let incarnation: string | undefined
  let hasConnected = false
  let following = false
  let nodeRead: Promise<string> | undefined
  let closed = false
  const followAbort = new AbortController()
  const runtimeEnds = createRuntimeEnds(client, log)

  async function observeThreadSeat(scopeRef: string, fresh = false): Promise<boolean | undefined> {
    const owner = options.completedThreads
    if (!owner) return
    const id = dedicatedThreadId(scopeRef)
    if (!id) return
    const last = threadVisibility.get(scopeRef) ?? { checkedAt: Number.NEGATIVE_INFINITY }
    if (!fresh && (last.pending || Date.now() - last.checkedAt < owner.refreshMs))
      return last.pending ?? last.completed
    // Preflight waits for an in-flight background read, then observes the owner again.
    const pending = (last.pending?.catch(() => undefined) ?? Promise.resolve()).then(async () => {
      last.checkedAt = Date.now()
      const completed = await owner.read(scopeRef, id)
      last.completed = completed
      return completed
    })
    last.pending = pending
    threadVisibility.set(scopeRef, last)
    try {
      return await pending
    } finally {
      if (last.pending === pending) last.pending = undefined
    }
  }

  async function node(): Promise<string> {
    if (resolvedNode !== undefined) return resolvedNode
    if (nodeRead !== undefined) return nodeRead
    const read = (async () => {
      const status = await client.getStatus({ includeSessions: false })
      const declared = (status as { node?: { nodeId?: unknown } }).node?.nodeId
      if (typeof declared !== 'string' || declared.trim() === '') {
        throw new Error('HRC status declares no node id')
      }
      return declared.trim()
    })()
    nodeRead = read
    try {
      const value = await read
      if (nodeRead === read) resolvedNode = value
      return value
    } finally {
      if (nodeRead === read) nodeRead = undefined
    }
  }

  /** c2's rows plus the seat's `hrc.asks` record (card contract rev 4 §3). */
  async function seatRows(scopeRef: string): Promise<SeatRows | undefined> {
    try {
      const { annotations } = await client.listSessionAnnotations({ scopeRef, laneRef: 'main' })
      return {
        readAt: Date.now(),
        rows: annotations.filter((row) => row.ns === 'c2' || isAsks(row)),
      }
    } catch (error) {
      if (error instanceof HrcDomainError && error.code === 'unknown_host_session') return undefined
      throw error
    }
  }

  /** `<seat> <read>` → HRC code already logged as unobservable; cleared by a good read. */
  const unobservable = new Map<string, string>()

  function recordUnobservable(
    scopeRef: string,
    what: 'attention' | 'annotations',
    code: string
  ): void {
    const key = `${scopeRef} ${what}`
    if (unobservable.get(key) === code) return
    unobservable.set(key, code)
    log(`c2.seat.unobservable ${scopeRef} ${what} ${code}: skipped until it reads again`)
  }

  /**
   * One read of a seat this node may not be able to observe (HRC answers e.g.
   * `session_home_pending` for a scope it retired, or
   * `session_home_unreachable`). A refusal skips that read for this pass and
   * is never fatal to the sweep, the tick or the snapshot. Without the live
   * row, c2-core sees the seat as unknown (never moved) and refuses actions
   * `not_submitted` / `seat_unknown`; without the rows, that seat's cards drop
   * out of the view. Only an HRC refusal qualifies: an unreachable socket still
   * fails the whole read. Vesta is never read through here.
   */
  async function readSeat<T>(
    scopeRef: string,
    what: 'attention' | 'annotations',
    read: () => Promise<T>
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    const key = `${scopeRef} ${what}`
    try {
      const value = await read()
      unobservable.delete(key)
      return { ok: true, value }
    } catch (error) {
      if (!(error instanceof HrcDomainError)) throw error
      recordUnobservable(scopeRef, what, error.code)
      return { ok: false }
    }
  }

  async function sweep(): Promise<void> {
    membershipUpdates.length = 0
    const hosts = new Map<string, string>()
    const archived = new Set<string>()
    if (options.ownsUnscoped) {
      const found = new Set<string>()
      const issues = new Map<string, string>()
      let cursor: string | undefined
      let complete = true
      do {
        const page = await client.readSessionAnnotationPresence({
          ns: 'c2',
          laneRef: 'main',
          includeMembership: true,
          ...(cursor !== undefined ? { cursor } : {}),
        })
        if (!Array.isArray(page.membership)) {
          throw new Error('HRC annotation presence page omitted requested membership')
        }
        for (const { scopeRef, nonArchivedHostSessionId, hasArchivedLane } of page.membership) {
          if (TASK_SEAT.test(scopeRef)) continue
          if (hasArchivedLane) archived.add(scopeRef)
          if (nonArchivedHostSessionId !== undefined) hosts.set(scopeRef, nonArchivedHostSessionId)
        }
        for (const { scopeRef, laneRef } of page.items) if (laneRef === 'main') found.add(scopeRef)
        for (const { scopeRef, code } of page.issues) issues.set(scopeRef, code)
        complete &&= page.complete
        cursor = page.nextCursor
      } while (cursor !== undefined)
      for (const scopeRef of found) {
        if (!hosts.has(scopeRef) || archived.has(scopeRef)) found.delete(scopeRef)
        else unobservable.delete(`${scopeRef} annotations`)
      }
      for (const [scopeRef, code] of issues) {
        if (code !== 'unknown_host_session' && hosts.has(scopeRef) && !found.has(scopeRef)) {
          recordUnobservable(scopeRef, 'annotations', code)
        }
      }
      if (complete) {
        for (const scopeRef of hosts.keys()) unobservable.delete(`${scopeRef} annotations`)
      } else {
        log(`c2.annotation_discovery.partial issues=${issues.size}`)
      }
      // Events arriving during discovery are retained for the subsequent read.
      for (const scopeRef of dirty) if (rowSeats.has(scopeRef)) found.add(scopeRef)
      rowSeats = found
    } else {
      const sessions = await client.listSessions({ latestGeneration: true })
      for (const session of sessions) {
        if (TASK_SEAT.test(session.scopeRef)) continue
        if (session.status === 'archived') archived.add(session.scopeRef)
        else hosts.set(session.scopeRef, session.hostSessionId)
      }
    }
    continuityHosts = hosts
    archivedSeats = archived
    for (const update of membershipUpdates) applyMembership(update)
    membershipUpdates.length = 0
  }

  async function ensureSwept(): Promise<void> {
    if (syncedRevision === resyncRevision) return
    if (sweeping === null) {
      const revision = resyncRevision
      sweeping = sweep()
        .then(() => {
          syncedRevision = revision
        })
        .finally(() => {
          sweeping = null
        })
    }
    await sweeping
  }

  async function observeSeat(
    scopeRef: string,
    at: string,
    listedRows?: SeatRows
  ): Promise<SeatObservation> {
    const readAttention = () =>
      client.getSessionAttention({ scopeRef, laneRef: 'main' }).catch((error: unknown) => {
        if (error instanceof HrcDomainError && error.code === 'unknown_host_session')
          return undefined
        throw error
      })
    let attention: Awaited<ReturnType<typeof readAttention>>
    let listing: SeatRows | undefined
    if (scopeRef === vestaSeat) {
      ;[attention, listing] = await Promise.all([
        readAttention(),
        listedRows === undefined ? seatRows(scopeRef) : Promise.resolve(listedRows),
      ])
    } else {
      const [live, listed] = await Promise.all([
        readSeat(scopeRef, 'attention', readAttention),
        readSeat(scopeRef, 'annotations', () => seatRows(scopeRef)),
      ])
      attention = live.ok ? live.value : undefined
      listing = listed.ok ? listed.value : { rows: [] }
    }
    if (options.ownsUnscoped && !archivedSeats.has(scopeRef) && listing !== undefined) {
      if (listing.rows.some((row) => row.ns === 'c2')) rowSeats.add(scopeRef)
      else rowSeats.delete(scopeRef)
    }
    if (attention === undefined) return listing ?? { rows: [] }
    const seat: SeatRow = {
      scopeRef: attention.scopeRef,
      sessionRef: `${attention.scopeRef}/lane:${attention.laneRef || 'main'}`,
      hostSessionId: attention.hostSessionId,
      generation: attention.generation,
      status: attention.runtimeLive ? 'active' : 'inactive',
      // c2-core's `online` needs a runtime marker; HRC's attention route says
      // only whether one is live, which is the one liveness rule (T-12212).
      runtimeId: attention.runtimeLive ? `live:${attention.hostSessionId}` : null,
      attention: toAttention(attention.attention),
      node: at,
    }
    return { ...(listing ?? { rows: [] }), seat }
  }

  function freshen(scopeRefs: readonly string[]): void {
    for (const scopeRef of scopeRefs) dirty.add(scopeRef)
    epoch += 1
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms)
      ;(timer as { unref?: () => void }).unref?.()
      followAbort.signal.addEventListener('abort', () => resolve(), { once: true })
    })
  }

  function wake(): void {
    for (const listener of dirtyListeners) {
      try {
        listener()
      } catch (error) {
        log(`c2: dirty listener failed: ${String(error)}`)
      }
    }
  }

  function resync(): void {
    resyncRevision += 1
    allDirty = true
    epoch += 1
    resolvedNode = options.node
    nodeRead = undefined
    // A new stream may be a new HRC process with the same ledger incarnation.
    runtimeEnds.forgetUnconfirmed()
    wake()
  }

  function applyMembership({ event, status }: MembershipUpdate): void {
    if (status === 'archived') {
      const current =
        continuityHosts.get(event.scopeRef) ?? cache.get(event.scopeRef)?.seat?.hostSessionId
      if (current === undefined || current === event.hostSessionId) {
        continuityHosts.delete(event.scopeRef)
        rowSeats.delete(event.scopeRef)
        archivedSeats.add(event.scopeRef)
        cache.delete(event.scopeRef)
      }
    } else {
      // A successor can carry seat rows across the presence cursor's scan boundary.
      if (
        options.ownsUnscoped &&
        (sweeping !== null || continuityHosts.get(event.scopeRef) !== event.hostSessionId)
      ) {
        rowSeats.add(event.scopeRef)
      }
      continuityHosts.set(event.scopeRef, event.hostSessionId)
      archivedSeats.delete(event.scopeRef)
    }
  }

  function invalidate(event: HrcLifecycleEvent): void {
    lastSeq = event.hrcSeq
    dirty.add(event.scopeRef)
    const payload = event.payload as { ns?: unknown; status?: unknown } | null
    if (
      options.ownsUnscoped &&
      !archivedSeats.has(event.scopeRef) &&
      event.eventKind.startsWith('session.annotation.') &&
      payload?.ns === 'c2'
    )
      rowSeats.add(event.scopeRef)
    if (
      event.eventKind.startsWith('session.') &&
      !event.eventKind.startsWith('session.annotation.') &&
      !TASK_SEAT.test(event.scopeRef)
    ) {
      let status: MembershipUpdate['status'] | undefined
      if (event.eventKind === 'session.archived' || payload?.status === 'archived') {
        status = 'archived'
      } else if (
        ['session.created', 'session.born', 'session.rotated', 'session.started'].includes(
          event.eventKind
        ) ||
        payload?.status === 'active'
      ) {
        status = 'active'
      }
      if (status !== undefined) {
        const update = { event, status }
        if (sweeping !== null) membershipUpdates.push(update)
        applyMembership(update)
      }
    }
    runtimeEnds.onEvent(event)
    if (
      watchedSeats.has(event.scopeRef) ||
      rowSeats.has(event.scopeRef) ||
      event.eventKind.startsWith('session.')
    )
      wake()
  }

  async function follow(initialSeed: ReturnType<C2HrcClient['tailEvents']>): Promise<void> {
    let seed = initialSeed
    let backoff = FOLLOW_BACKOFF_MIN_MS
    while (!closed) {
      try {
        const tail = await seed
        if (incarnation !== tail.ledgerIncarnationId) {
          if (incarnation !== undefined) runtimeEnds.clear()
          incarnation = tail.ledgerIncarnationId
          lastSeq = tail.headHrcSeq
        }
        const afterSeq = lastSeq ?? tail.headHrcSeq
        for await (const record of client.watchBoundedEvents({
          ledgerIncarnationId: incarnation,
          afterSeq,
          signal: followAbort.signal,
        })) {
          if (record.type === 'ready') {
            following = true
            if (hasConnected) resync()
            hasConnected = true
            log(`c2.follow.connected fromSeq=${afterSeq + 1}`)
            backoff = FOLLOW_BACKOFF_MIN_MS
            await options.onFollowReady?.(followAbort.signal)
          } else if (record.type === 'gap' || record.type === 'ledger_replaced') {
            // Reopen from a current, incarnation-fenced head and resync once at ready.
            if (record.type === 'ledger_replaced') {
              incarnation = undefined
              runtimeEnds.clear()
            }
            lastSeq = undefined
            break
          } else if (record.type === 'home_unreachable') {
            break
          } else {
            invalidate(record.event)
            options.onLifecycleEvent?.(record.event)
          }
        }
        if (closed) return
        throw new Error('event stream ended')
      } catch (error) {
        if (closed) return
        following = false
        wake()
        log(`c2.follow.down ${String(error)}: retaining last observation until reconnect`)
        await sleep(backoff)
        if (closed) return
        backoff = Math.min(backoff * 2, FOLLOW_BACKOFF_MAX_MS)
        seed = client.tailEvents({ limit: 1 })
      }
    }
  }
  let seed: ReturnType<C2HrcClient['tailEvents']> | undefined

  async function observe(): Promise<Observation> {
    if (seed === undefined) {
      seed = client.tailEvents({ limit: 1 })
      void follow(seed)
    }
    // Establish the replay cursor before discovery, so concurrent writes are not lost.
    await seed.catch((error) => {
      if (!hasConnected) throw error
    })
    await ensureSwept()
    const at = await node()
    const full = allDirty
    // Take this pass's dirty set; an event landing during the read marks the next pass.
    const taken = new Set(dirty)
    dirty.clear()
    if (full) allDirty = false
    const due = (scopeRef: string) => full || taken.has(scopeRef) || !cache.has(scopeRef)
    try {
      const readVesta = due(vestaSeat)
      const vestaRows = readVesta
        ? ((await seatRows(vestaSeat)) ?? { rows: [] })
        : cache.get(vestaSeat)
      const scopeRow = vestaRows?.rows.find(
        (row) =>
          row.ns === 'c2' && row.subject === 'seat' && row.kind === 'config' && row.id === 'scope'
      )
      const allow =
        scopeRow !== undefined && Array.isArray((scopeRow.body as { allow?: unknown }).allow)
          ? ((scopeRow.body as { allow: unknown[] }).allow.filter(
              (s) => typeof s === 'string'
            ) as string[])
          : []
      const allowed = scopePredicate(allow)
      const targets = new Set<string>(
        [...rowSeats, ...[...continuityHosts.keys()].filter(allowed)].filter(
          (scopeRef) => !archivedSeats.has(scopeRef)
        )
      )
      targets.delete(vestaSeat)
      const watched = [vestaSeat, ...targets]
      const reads = watched.filter((scopeRef) =>
        scopeRef === vestaSeat ? readVesta : due(scopeRef)
      )
      const threadScopes = options.completedThreads
        ? watched.filter((scopeRef) => dedicatedThreadId(scopeRef))
        : []
      const seatReads = mapLimit(reads, SCAN_CONCURRENCY, (scopeRef) =>
        observeSeat(scopeRef, at, scopeRef === vestaSeat ? vestaRows : undefined)
      )
      const results = threadScopes.length
        ? (
            await Promise.all([
              seatReads,
              mapLimit(threadScopes, SCAN_CONCURRENCY, async (scopeRef) => {
                try {
                  await observeThreadSeat(scopeRef)
                } catch (error) {
                  log(`c2.thread.owner_unavailable ${scopeRef}: ${String(error)}`)
                }
              }),
            ])
          )[0]
        : await seatReads
      reads.forEach((scopeRef, i) =>
        cache.set(scopeRef, {
          ...(results[i] as SeatObservation),
        })
      )
      const kept = new Set(watched)
      for (const scopeRef of cache.keys()) if (!kept.has(scopeRef)) cache.delete(scopeRef)
      for (const [scopeRef, visibility] of threadVisibility)
        if (!kept.has(scopeRef) && !visibility.pending) threadVisibility.delete(scopeRef)
      watchedSeats = kept

      const seats: SeatRow[] = []
      const annotations: AnnotationRow[] = []
      const asksReadTimes = new Map<string, number>()
      for (const scopeRef of watched) {
        const result = cache.get(scopeRef)
        if (result === undefined) continue
        const completed = threadVisibility.get(scopeRef)?.completed === true
        if (result.seat !== undefined) {
          if (!completed) seats.push(result.seat)
          runtimeEnds.recordHost(
            result.seat.sessionRef,
            result.seat.generation,
            result.seat.hostSessionId
          )
        }
        for (const row of result.rows) {
          if (completed && isAsks(row)) continue
          annotations.push(row)
          if (result.readAt !== undefined && isAsks(row) && row.id === 'open') {
            asksReadTimes.set(
              row.sessionRef ?? `${row.scopeRef}/lane:${row.laneRef ?? 'main'}`,
              result.readAt
            )
          }
          if (
            row.subject === 'generation' &&
            typeof row.generation === 'number' &&
            row.hostSessionId
          )
            runtimeEnds.recordHost(
              `${row.scopeRef}/lane:${row.laneRef ?? 'main'}`,
              row.generation,
              row.hostSessionId
            )
        }
      }
      const next = JSON.stringify([seats, annotations])
      if (fingerprint !== undefined && next !== fingerprint) {
        for (const listener of listeners) {
          try {
            listener()
          } catch (error) {
            log(`c2: change listener failed: ${String(error)}`)
          }
        }
      }
      fingerprint = next
      return { seats, annotations, asksReadTimes }
    } catch (error) {
      // Nothing from a failed pass is kept: what it was to read stays due.
      if (full) allDirty = true
      for (const scopeRef of taken) dirty.add(scopeRef)
      throw error
    }
  }

  function shared(): Promise<Observation> {
    if (observing !== null && observing.epoch === epoch) return observing.promise
    // A write or freshen since the in-flight pass started: run a new pass after it.
    const prior = observing?.promise
    const run = prior === undefined ? observe() : prior.then(observe, observe)
    const entry = {
      epoch,
      promise: run.finally(() => {
        if (observing === entry) observing = null
      }),
    }
    observing = entry
    return entry.promise
  }

  return {
    node() {
      if (hasConnected && !following)
        return Promise.reject(new Error('HRC event follower disconnected'))
      return node()
    },
    freshen,
    refreshThreadSeat(scopeRef) {
      return observeThreadSeat(scopeRef, true)
    },
    close() {
      closed = true
      followAbort.abort()
    },
    runtimeEnd: runtimeEnds.runtimeEnd,
    ...(options.handoffSince !== undefined ? { handoffSince: options.handoffSince } : {}),
    async seats() {
      return (await shared()).seats
    },
    async annotations() {
      return (await shared()).annotations
    },
    async asksReadTimes() {
      return (await shared()).asksReadTimes
    },
    ...createC2HrcCommands(client, options, node, freshen),
    onDirty(cb: () => void) {
      dirtyListeners.add(cb)
      return () => {
        dirtyListeners.delete(cb)
      }
    },
    onChange(cb: () => void) {
      listeners.add(cb)
      return () => {
        listeners.delete(cb)
      }
    },
    now: () => new Date().toISOString(),
    log,
  }
}
