import { type ActionKind, WIRE_VERSION } from '@praesidium/c2-core'

import type { C2WireBody } from './waiting-snapshot.js'

const C2_ACTION_KINDS = [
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
const SNAPSHOT_FRESH_MS = 5_000
/** Cold start only: how long a GET waits for the first snapshot before home_unavailable. */
const COLD_SNAPSHOT_WAIT_MS = 10_000

type Observation = {
  body: C2WireBody
  asOf: string
  node: string
  asksReadTimes: ReadonlyMap<string, number>
  memberOwnersComplete?: boolean
}
type Snapshot = Observation & { revision: string; okAt: number }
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

/** Keep one last-good snapshot and wake polls when a refresh changes its revision. */
export function createSnapshotCache(
  observe: () => Promise<Observation>,
  onDirty: (kick: () => void) => () => void,
  pollMs: number,
  log: (event: string, data: Record<string, unknown>) => void
) {
  const coalesceMs = Math.min(pollMs, 2_000)
  // The warm snapshot (T-12227). The poll timer refreshes it in the background;
  // a phone GET reads it and never waits on an HRC observation once it exists.
  let last: Snapshot | undefined
  /** The last background refresh failed: serve `last` as stale until one succeeds. */
  let unreachable = false
  const waiters = new Set<() => void>()
  let refreshing: Promise<Snapshot> | null = null

  async function readSnapshot(): Promise<Snapshot> {
    const observation = await observe()
    const revision = Bun.hash(JSON.stringify(observation.body)).toString(36)
    const snapshot = { ...observation, revision, okAt: Date.now() }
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
  const offDirty = onDirty(kick)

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

  function full(snapshot: Snapshot, reachable: boolean, timing: C2SnapshotTiming): SnapshotResult {
    const ageMs = reachable ? 0 : Date.now() - snapshot.okAt
    return {
      status: 200,
      body: {
        ok: true,
        wire: WIRE_VERSION,
        revision: snapshot.revision,
        asOf: snapshot.asOf,
        home: { node: snapshot.node, reachable, ageMs, stale: !reachable },
        ...snapshot.body,
        capabilities: { actions: [...C2_ACTION_KINDS], artifacts: true, longPoll: true },
      },
      source: snapshot,
      reachable,
      timing: { ...timing, outcome: 'full' },
    }
  }

  let poll: ReturnType<typeof setInterval> | undefined
  return {
    refreshInBackground,
    start() {
      poll = setInterval(refreshInBackground, pollMs)
      void refresh().catch((error) => log('c2.observe.failed', { error: String(error) }))
    },
    stop() {
      clearInterval(poll)
      stopped = true
      offDirty()
      if (trailing !== null) clearTimeout(trailing)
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
