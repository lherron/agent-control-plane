import {
  type ActionResponse,
  type ThreadCards,
  type View,
  toWire,
  wireEntry,
  wireResponse,
} from '@praesidium/c2-core'
import { mintArtifactId, serveArtifact } from './artifacts.js'
import { type AcpC2Config, C2_DEFAULTS, defaultArtifactRoots } from './config.js'
import { projectOrdinaryFeedItem, withoutReadyOther } from './member-cards.js'
import { createSnapshotCache } from './snapshot-cache.js'
import type { ThreadCardView, ThreadCardsInput } from './thread-card-owners.js'
import type { Thread, ThreadExtensionLookup } from './thread-records.js'

export const C2_PHONE_PRINCIPAL = 'agent:lance'

export type C2HttpResult = { status: number; body: unknown }
type CacheArgs = Parameters<typeof createSnapshotCache>

export interface CardSource {
  observe: CacheArgs[0]
  onDirty: CacheArgs[1]
  act(raw: unknown): Promise<C2HttpResult>
  threadCards(
    threads: readonly Thread[],
    view?: ThreadCardView,
    extensions?: ThreadExtensionLookup
  ): Promise<Map<string, { cards: ThreadCards; questions: number }>>
  memberCards(cursor: string | null): Promise<C2HttpResult>
  reconcile(requestId: string, sessionRef: string): Promise<C2HttpResult>

  detailPath(sessionRef: string, rowId: string): Promise<string | undefined>
  stop(): void
}

export function snapshotBody(view: View, input?: ThreadCardsInput) {
  const ordinary = withoutReadyOther(toWire(view, mintArtifactId), input)
  const body = input
    ? { ...ordinary, feed: ordinary.feed.map((item) => projectOrdinaryFeedItem(item, input)) }
    : ordinary
  return body
}

export function toWireResponse(response: ActionResponse) {
  return wireResponse(response, mintArtifactId)
}

function attach(config: AcpC2Config, source: CardSource, log: CacheArgs[3]) {
  const snapshots = createSnapshotCache(
    source.observe,
    source.onDirty,
    config.pollMs ?? C2_DEFAULTS.pollMs,
    log
  )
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
  return {
    drain,
    snapshot: snapshots.snapshot,
    memberCards: source.memberCards,
    reconcile: source.reconcile,
    async act(raw: unknown) {
      // The same request may already have reached its owner. The phone reconciles
      // home_unavailable, whereas not_submitted would be a definitive refusal.
      if (draining) return { status: 503, body: { ok: false, code: 'home_unavailable' } }
      const pending = source.act(raw)
      running.add(pending)
      try {
        const result = await pending
        if (result.status !== 400 && !draining) snapshots.refreshInBackground()
        return result
      } finally {
        running.delete(pending)
      }
    },
    async threadCards(...args: Parameters<CardSource['threadCards']>) {
      const results = await source.threadCards(...args)
      return new Map(
        [...results].map(([id, { cards, questions }]) => [
          id,
          {
            cards: {
              ...cards,
              entries: cards.entries.map((entry) => wireEntry(entry, mintArtifactId)),
            },
            questions,
          },
        ])
      )
    },
    async artifact(id: string) {
      try {
        return await serveArtifact(id, source.detailPath, roots)
      } catch (error) {
        log('c2.artifact.failed', { error: String(error) })
        return Response.json({ ok: false, code: 'home_unavailable' }, { status: 503 })
      }
    },
    stop() {
      snapshots.stop()
      source.stop()
    },
  }
}

export type C2Service = ReturnType<typeof attach>
const services = new WeakMap<AcpC2Config, C2Service>()

export function existingC2Service(deps: { c2?: AcpC2Config | undefined }) {
  return deps.c2 ? services.get(deps.c2) : undefined
}

export function registerCards(config: AcpC2Config, source: CardSource, log: CacheArgs[3]) {
  services.set(config, attach(config, source, log))
}

export function stopC2Service(deps: { c2?: AcpC2Config | undefined }): void {
  if (deps.c2 === undefined) return
  services.get(deps.c2)?.stop()
  services.delete(deps.c2)
}
