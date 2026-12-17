import type { HrcLifecycleEvent } from 'hrc-core'
import type { AcpHrcClient } from './deps.js'

type Client = Pick<AcpHrcClient, 'tailEvents' | 'watchBoundedEvents'>
const FOLLOW_BACKOFF_MIN_MS = 500
const FOLLOW_BACKOFF_MAX_MS = 30_000

export async function followLifecycle(
  client: Client,
  signal: AbortSignal,
  hooks: {
    ready(afterSeq: number): void | Promise<void>
    event(event: HrcLifecycleEvent): void
    down(error: unknown): void
    replaced?(): void
  },
  initialSeed = client.tailEvents({ limit: 1 })
): Promise<void> {
  let lastSeq: number | undefined
  let incarnation: string | undefined
  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      function done() {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      ;(timer as { unref?: () => void }).unref?.()
      signal.addEventListener('abort', done, { once: true })
    })
  }

  let seed = initialSeed
  let backoff = FOLLOW_BACKOFF_MIN_MS
  while (!signal.aborted) {
    try {
      const tail = await seed
      if (incarnation !== tail.ledgerIncarnationId) {
        if (incarnation !== undefined) hooks.replaced?.()
        incarnation = tail.ledgerIncarnationId
        lastSeq = tail.headHrcSeq
      }
      const afterSeq = lastSeq ?? tail.headHrcSeq
      for await (const record of client.watchBoundedEvents({
        ledgerIncarnationId: incarnation,
        afterSeq,
        signal,
      })) {
        if (record.type === 'ready') {
          backoff = FOLLOW_BACKOFF_MIN_MS
          await hooks.ready(afterSeq)
        } else if (record.type === 'gap' || record.type === 'ledger_replaced') {
          // Reopen from a current, incarnation-fenced head and resync once at ready.
          if (record.type === 'ledger_replaced') {
            incarnation = undefined
            hooks.replaced?.()
          }
          lastSeq = undefined
          break
        } else if (record.type === 'home_unreachable') {
          break
        } else {
          // Reconcile at ready after a failed hook. Replaying a bad event can stall the stream.
          lastSeq = record.event.hrcSeq
          hooks.event(record.event)
        }
      }
      if (signal.aborted) return
      throw new Error('event stream ended')
    } catch (error) {
      if (signal.aborted) return
      hooks.down(error)
      await sleep(backoff)
      if (signal.aborted) return
      backoff = Math.min(backoff * 2, FOLLOW_BACKOFF_MAX_MS)
      seed = client.tailEvents({ limit: 1 })
    }
  }
}
