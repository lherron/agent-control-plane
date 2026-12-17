import { callCardView, watchCardRows } from '../seat-restart-client.js'
import { type C2WireBody, type ModuleView, outgoingBody } from './card-wire.js'
import { coalesce } from './coalesce.js'

export const LONG_POLL_MAX_MS = 25_000
/** A GET older than this kicks a background refresh (never waited on). */
const SNAPSHOT_FRESH_MS = 5_000
/** Cold start only: how long a GET waits for the first snapshot before home_unavailable. */
const COLD_SNAPSHOT_WAIT_MS = 10_000
/** The module projects a commit moments after ACP sees it: how often and how long to ask again. */
const BEHIND_RETRY_MS = 100
const BEHIND_LIMIT_MS = 1_000

type Snapshot = { view: ModuleView; body: C2WireBody; revision: string; okAt: number }
type FullSnapshot = C2WireBody & {
  ok: true
  wire: number
  revision: string
  asOf: string
  home: { node: string; reachable: boolean; ageMs: number; stale: boolean }
  capabilities: { actions: string[]; artifacts: boolean; longPoll: boolean }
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
/**
 * How one snapshot GET was answered, as fields on its `http.request` line (Foundry's
 * request-timing contract, R-00916; no payload, no credentials). `read`: `cold` waited
 * for the first read on a cold cache (wins over poll), `poll` parked on a matching
 * `after`, else `warm`. `waitMs` is the cold wait plus the poll wait, so serve time is
 * durationMs - waitMs. `pollsOpen` counts other parked long polls when this one
 * arrived. `mode` says whether the request named a revision (`after`).
 */
type C2SnapshotTiming = {
  read: 'warm' | 'cold' | 'poll'
  waitMs: number
  pollsOpen: number
  outcome: 'full' | 'unchanged' | 'unavailable'
  mode: 'immediate' | 'revision'
}

type SnapshotQuery = { after?: string | undefined; waitMs?: number | undefined }

/** Keep the module's last good view and wake polls when a refresh changes its cards. */
export function createSnapshotCache(
  pollMs: number,
  log: (event: string, data: Record<string, unknown>) => void
) {
  const coalesceMs = Math.min(pollMs, 2_000)
  // The warm snapshot (T-12227). Background refreshes replace it; a phone GET reads it
  // and never waits on the kernel once it exists.
  let last: Snapshot | undefined
  /** The last background refresh failed: serve `last` as stale until one succeeds. */
  let unreachable = false
  const waiters = new Set<() => void>()
  let refreshing: Promise<Snapshot> | null = null
  let nextRead: ReturnType<typeof setTimeout> | undefined
  let stopped = false

  async function currentView(): Promise<ModuleView> {
    const seen = rows.revision()
    const giveUpAt = Date.now() + BEHIND_LIMIT_MS
    for (;;) {
      const view = await callCardView()
      const due = view.nextChangeAt !== null && Date.parse(view.nextChangeAt) <= Date.now()
      if ((view.revision >= seen && !due) || Date.now() >= giveUpAt) return view
      await Bun.sleep(BEHIND_RETRY_MS)
    }
  }

  async function readSnapshot(): Promise<Snapshot> {
    const view = await currentView()
    const body = outgoingBody(view)
    // Card content alone: the document revision, asOf and nextChangeAt move without it.
    const revision = Bun.hash(JSON.stringify(body)).toString(36)
    const snapshot = { view, body, revision, okAt: Date.now() }
    const changed = last?.revision !== revision
    last = snapshot
    unreachable = false
    if (changed) {
      for (const wake of waiters) wake()
    }
    return snapshot
  }

  /** A hold, quiet or snooze ends with no new record, and a failed read has nothing to wake it. */
  function scheduleNext(): void {
    clearTimeout(nextRead)
    if (stopped) return
    const at = unreachable ? Date.now() : Date.parse(last?.view.nextChangeAt ?? '')
    if (Number.isNaN(at)) return
    // A little late, since a read at the very moment can still get the view before it.
    nextRead = setTimeout(reads.kick, Math.min(Math.max(0, at - Date.now()) + 20, pollMs))
  }

  function refresh(): Promise<Snapshot> {
    if (refreshing === null) {
      refreshing = readSnapshot()
        .catch((error: unknown) => {
          if (!unreachable) log('c2.view.failed', { error: String(error) })
          unreachable = true
          throw error
        })
        .finally(() => {
          refreshing = null
          scheduleNext()
        })
    }
    return refreshing
  }

  const refreshed = () => refresh().catch(() => undefined)
  // T-12421 (b): a committed row starts a read now, at most one per coalesceMs, with one
  // trailing read for commits inside the window or during a read. The poll timer stays.
  const reads = coalesce(refreshed, coalesceMs)
  const rows = watchCardRows(reads.kick)

  let catchingUp: Promise<void> | undefined
  /**
   * After an action: keep reading until the document holds everything HRC had recorded when
   * the action ended, so the card leaves as soon as the module knows.
   */
  function refreshAfter(ledgerHead: Promise<number>): void {
    const pending = (async () => {
      const giveUpAt = Date.now() + BEHIND_LIMIT_MS
      const head = await ledgerHead.catch(() => 0)
      for (;;) {
        const caughtUp = !last || rows.hrcSeq(last.view.home.node) >= head
        // A read already in flight may predate the action.
        await refreshing?.catch(() => undefined)
        await refreshed()
        if (caughtUp || stopped || Date.now() >= giveUpAt) return
        await Bun.sleep(BEHIND_RETRY_MS)
      }
    })().finally(() => {
      if (catchingUp === pending) catchingUp = undefined
    })
    catchingUp = pending
  }

  /** The cached snapshot, or on a cold start the first read within its bound. */
  async function current(): Promise<{ snapshot: Snapshot; reachable: boolean } | undefined> {
    if (last !== undefined) {
      if (Date.now() - last.okAt > SNAPSHOT_FRESH_MS) void refreshed()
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

  function full(snapshot: Snapshot, reachable: boolean, timing: C2SnapshotTiming): SnapshotResult {
    const { view, body, revision, okAt } = snapshot
    return {
      status: 200,
      body: {
        ok: true,
        wire: view.wire,
        revision,
        asOf: view.asOf,
        home: {
          node: view.home.node,
          reachable,
          ageMs: reachable ? 0 : Date.now() - okAt,
          stale: !reachable || view.home.state !== 'live',
        },
        ...body,
        capabilities: { actions: [...view.capabilities.actions], artifacts: true, longPoll: true },
      },
      source: snapshot,
      reachable,
      timing: { ...timing, outcome: 'full' },
    }
  }

  let poll: ReturnType<typeof setInterval> | undefined
  return {
    refreshAfter,
    /** Resolves once the last action has reached the document, or at the deadline;
     * false when none was on its way. */
    async caughtUp(deadline: number): Promise<boolean> {
      if (!catchingUp) return false
      let timer: ReturnType<typeof setTimeout> | undefined
      const bound = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, deadline - Date.now()))
      })
      await Promise.race([catchingUp, bound])
      clearTimeout(timer)
      return true
    },
    lastView: () => last?.view,
    start() {
      poll = setInterval(refreshed, pollMs)
      void refreshed()
    },
    stop() {
      stopped = true
      clearInterval(poll)
      clearTimeout(nextRead)
      rows.stop()
      reads.stop()
      for (const wake of waiters) wake()
    },
    async snapshot({ after, waitMs }: SnapshotQuery): Promise<SnapshotResult> {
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
        return full(snapshot, reachable, timing)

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
      return full(latest, true, timing)
    },
  }
}
