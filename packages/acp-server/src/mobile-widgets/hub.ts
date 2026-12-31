import { randomUUID } from 'node:crypto'
import {
  type MobileWidgetErrorRecord,
  type MobileWidgetRepo,
  type MobileWidgetSnapshot,
  type MobileWidgetSummary,
  type WidgetSendState,
  openAcpStateStore,
} from 'acp-state-store'

import type { ResolvedAcpServerDeps } from '../deps.js'

const MAX_EVENT_RING = 500

export type WidgetHubEvent =
  | {
      seq: number
      type: 'widget.updated'
      widgetId: string
      revision: number
      title: string
      fit: string
      html: string
      bytes: number
      updatedAt: string
      target: MobileWidgetSnapshot['target']
      targetSessionRef: string | null
      seatScopeRef: string | null
      threadId: string | null
    }
  | {
      seq: number
      type: 'widget.state'
      widgetId: string
      revision: number
      value: Record<string, unknown>
      requestId?: string | undefined
    }
  | {
      seq: number
      type: 'widget.error'
      widgetId: string
      revision: number
      error: MobileWidgetErrorRecord
    }
  | {
      seq: number
      type: 'widget.sendResult'
      widgetId: string
      requestId?: string | undefined
      idempotencyKey: string
      ok: boolean
      state: WidgetSendState
      receipt: Record<string, unknown> | null
      error: string | null
    }
  | {
      seq: number
      type: 'widget.archived'
      widgetId: string
    }

export type WidgetHubEventPayload =
  | Omit<Extract<WidgetHubEvent, { type: 'widget.updated' }>, 'seq'>
  | Omit<Extract<WidgetHubEvent, { type: 'widget.state' }>, 'seq'>
  | Omit<Extract<WidgetHubEvent, { type: 'widget.error' }>, 'seq'>
  | Omit<Extract<WidgetHubEvent, { type: 'widget.sendResult' }>, 'seq'>
  | Omit<Extract<WidgetHubEvent, { type: 'widget.archived' }>, 'seq'>

type Listener = (event: WidgetHubEvent, catalog?: MobileWidgetSummary[]) => void

export class WidgetEventHub {
  readonly epoch: string
  private seq = 0
  private evictedThroughSeq = 0
  private readonly ring: WidgetHubEvent[] = []
  private readonly listeners = new Set<Listener>()
  private readonly waiters = new Set<() => void>()
  private fallbackRepo: MobileWidgetRepo | undefined

  constructor(epoch?: string) {
    this.epoch = epoch ?? randomUUID()
  }

  repo(deps: Pick<ResolvedAcpServerDeps, 'stateStore'>): MobileWidgetRepo {
    if (deps.stateStore !== undefined) return deps.stateStore.mobileWidgets
    if (this.fallbackRepo === undefined) {
      this.fallbackRepo = openAcpStateStore({ dbPath: ':memory:' }).mobileWidgets
    }
    return this.fallbackRepo
  }

  currentSeq(): number {
    return this.seq
  }

  publish(payload: WidgetHubEventPayload, catalog?: MobileWidgetSummary[]): WidgetHubEvent {
    const event = { ...payload, seq: ++this.seq } as WidgetHubEvent
    this.ring.push(event)
    if (this.ring.length > MAX_EVENT_RING) {
      const removed = this.ring.splice(0, this.ring.length - MAX_EVENT_RING)
      const lastRemoved = removed[removed.length - 1]
      if (lastRemoved !== undefined) {
        this.evictedThroughSeq = Math.max(this.evictedThroughSeq, lastRemoved.seq)
      }
    }
    for (const listener of this.listeners) {
      try {
        listener(event, catalog)
      } catch {
        // Isolate subscriber failures.
      }
    }
    for (const wake of [...this.waiters]) {
      this.waiters.delete(wake)
      wake()
    }
    return event
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  eventsSince(
    since: number,
    clientEpoch?: string | undefined
  ): { epoch: string; seq: number; reset: boolean; events: WidgetHubEvent[] } {
    if (
      (clientEpoch !== undefined && clientEpoch !== '' && clientEpoch !== this.epoch) ||
      since > this.seq ||
      since < this.evictedThroughSeq
    ) {
      return { epoch: this.epoch, seq: this.seq, reset: true, events: [] }
    }
    const events = this.ring.filter((e) => e.seq > since)
    return { epoch: this.epoch, seq: this.seq, reset: false, events }
  }

  async waitForEvents(
    since: number,
    waitMs: number,
    signal?: AbortSignal,
    clientEpoch?: string | undefined
  ): Promise<{ epoch: string; seq: number; reset: boolean; events: WidgetHubEvent[] }> {
    const immediate = this.eventsSince(since, clientEpoch)
    if (immediate.reset || immediate.events.length > 0 || waitMs <= 0 || signal?.aborted) {
      return immediate
    }
    const clamped = Math.min(25_000, Math.max(0, waitMs))
    await new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        this.waiters.delete(finish)
        signal?.removeEventListener('abort', finish)
        resolve()
      }
      const timer = setTimeout(finish, clamped)
      this.waiters.add(finish)
      signal?.addEventListener('abort', finish, { once: true })
    })
    return this.eventsSince(since, clientEpoch)
  }
}
