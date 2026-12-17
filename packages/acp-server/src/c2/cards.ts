import type { ActionRequest, ThreadCards } from '@praesidium/c2-core'

import { callCardThreads, callCardView } from '../seat-restart-client.js'
import { serveArtifact } from './artifacts.js'
import { canonicalCardOrigin } from './card-origins.js'
import {
  type ModuleEntry,
  type ModuleThread,
  type WireEntry,
  explanationPath,
  outgoingEntry,
} from './card-wire.js'
import { type AcpC2Config, C2_DEFAULTS, defaultArtifactRoots } from './config.js'
import { createMemberCardsPager, memberThreadIds } from './member-cards.js'
import { createSnapshotCache } from './snapshot-cache.js'
import type { Thread } from './thread-records.js'

export const C2_PHONE_PRINCIPAL = 'agent:lance'

export type C2HttpResult = { status: number; body: unknown }

/** The controller's half. Reading cards belongs to the kernel's c2 module. */
export interface CardActions {
  act(raw: unknown): Promise<C2HttpResult>
  reconcile(requestId: string, sessionRef: string): Promise<C2HttpResult>
  /** The newest entry in the HRC ledger, where every action is recorded. */
  ledgerHead(): Promise<number>
  stop(): void
}

type ThreadCardView = 'detail' | 'drawer' | 'list'
/** How long a screen waits for its cards before it shows without them. */
const DISPLAY_MS = { list: 175, detail: 800, drawer: 3_000 }
/** The part of that kept for reading again once an action has reached the module. */
const READ_AGAIN_MS = 100

type ThreadCardsResult = {
  cards: { wire: 2; status: ThreadCards['status']; entries: WireEntry[] }
  questions: number
}

function attach(
  config: AcpC2Config,
  actions: CardActions,
  log: (event: string, data: Record<string, unknown>) => void
) {
  const snapshots = createSnapshotCache(config.pollMs ?? C2_DEFAULTS.pollMs, log)
  const roots = config.artifactRoots ?? defaultArtifactRoots()
  snapshots.start()
  const running = new Set<Promise<C2HttpResult>>()
  let draining = false
  async function drain() {
    draining = true
    if (!running.size) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        // Let the router hand completed responses back to Bun before closing TCP.
        Promise.allSettled(running).then(
          () => new Promise<void>((resolve) => setImmediate(resolve))
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 10_000)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  let acted: { sessionRef: string; expectUpdatedAt: string } | undefined
  /** The module trails HRC, so a read right after an action can still hold the card it acted on. */
  async function afterAction<T>(
    deadline: number,
    read: () => Promise<T>,
    entriesOf: (result: T) => ModuleEntry[]
  ): Promise<T> {
    const result = await read()
    const before = entriesOf(result).some(
      ({ key, expectUpdatedAt }) =>
        key.sessionRef === acted?.sessionRef && expectUpdatedAt === acted.expectUpdatedAt
    )
    return before && (await snapshots.caughtUp(deadline - READ_AGAIN_MS)) ? read() : result
  }

  /** The module's last count per thread, so a thread keeps its mark while the module is away. */
  const questions = new Map<string, number>()
  async function readThreads(ids: string[], view: ThreadCardView) {
    const deadline = Date.now() + DISPLAY_MS[view]
    try {
      const threads = await afterAction(
        deadline,
        () => callCardThreads(ids, Math.max(1, deadline - Date.now())),
        (read) => Object.values(read).flatMap((thread) => thread.entries)
      )
      for (const id of ids) {
        const { status, questions: count } = threads[id] as ModuleThread
        if (status !== 'unavailable') questions.set(id, count)
      }
      return threads
    } catch (error) {
      log('c2.threads.unavailable', { error: String(error) })
      return undefined
    }
  }

  return {
    drain,
    snapshot: snapshots.snapshot,
    memberCards: createMemberCardsPager(async () => {
      const view = await afterAction(
        Date.now() + DISPLAY_MS.drawer,
        callCardView,
        (read) => read.entries
      )
      const ids = memberThreadIds(view)
      return { view, threads: ids.length ? await callCardThreads(ids) : {} }
    }),
    reconcile: actions.reconcile,
    async act(raw: unknown) {
      // The same request may already have reached its owner. The phone reconciles
      // home_unavailable, whereas not_submitted would be a definitive refusal.
      if (draining) return { status: 503, body: { ok: false, code: 'home_unavailable' } }
      const pending = actions.act(raw)
      running.add(pending)
      try {
        const result = await pending
        if (result.status !== 400 && !draining) {
          const { key, expectUpdatedAt } = raw as ActionRequest
          acted = { sessionRef: canonicalCardOrigin(key.sessionRef), expectUpdatedAt }
          snapshots.refreshAfter(actions.ledgerHead())
        }
        return result
      } finally {
        running.delete(pending)
      }
    },
    async threadCards(
      threads: readonly Thread[],
      view: ThreadCardView = 'drawer'
    ): Promise<Map<string, ThreadCardsResult>> {
      const ids = threads.filter((thread) => thread.state === 'open').map((thread) => thread.id)
      const read = ids.length ? await readThreads(ids, view) : undefined
      return new Map(
        threads.map(({ id, state }) => {
          const { status, entries }: Pick<ModuleThread, 'status' | 'entries'> = read?.[id] ?? {
            status: state === 'open' ? 'unavailable' : 'ready',
            entries: [],
          }
          return [
            id,
            {
              cards: { wire: 2, status, entries: entries.map(outgoingEntry) },
              questions: state === 'open' ? (questions.get(id) ?? 0) : 0,
            },
          ]
        })
      )
    },
    artifact(id: string): Response {
      const view = snapshots.lastView()
      if (!view) return Response.json({ ok: false, code: 'home_unavailable' }, { status: 503 })
      return serveArtifact(id, (ref, rowId) => explanationPath(view, ref, rowId), roots)
    },
    stop() {
      snapshots.stop()
      actions.stop()
    },
  }
}

export type C2Service = ReturnType<typeof attach>
const services = new WeakMap<AcpC2Config, C2Service>()

export function existingC2Service(deps: { c2?: AcpC2Config | undefined }) {
  return deps.c2 ? services.get(deps.c2) : undefined
}

export function registerCards(
  config: AcpC2Config,
  actions: CardActions,
  log: Parameters<typeof attach>[2]
) {
  services.set(config, attach(config, actions, log))
}

export function stopC2Service(deps: { c2?: AcpC2Config | undefined }): void {
  if (deps.c2 === undefined) return
  services.get(deps.c2)?.stop()
  services.delete(deps.c2)
}
