import type {
  MobileWidgetErrorRecord,
  MobileWidgetSnapshot,
  MobileWidgetSummary,
  WidgetSendState,
} from 'acp-state-store'

import { SeatRestartRefusal } from '../kernel-client.js'
import {
  type WidgetChange,
  type WidgetsClient,
  WidgetsUnavailableError,
  kernelWidgetsClient,
  widgetsUnavailable,
} from './widgets-client.js'

/** Only a 404 from the module proves a change has nothing to fetch. */
function isNotFound(error: unknown): boolean {
  return (
    error instanceof SeatRestartRefusal &&
    (error.detail['status'] === 404 ||
      error.code === 'widget_not_found' ||
      error.code === 'send_not_found' ||
      error.code === 'version_not_found')
  )
}

const MAX_EVENT_RING = 500
const EXT_POLL_MS = 1_000
const CHANGES_POLL_MS = 30_000
const WAIT_SLICE_MS = 500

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

type Listener = (event: WidgetHubEvent, catalog?: MobileWidgetSummary[]) => void
type ResetListener = () => void

/**
 * Rebuilds today's widget event frames and long-poll answers from the kernel
 * widgets module's change feed. ACP holds no widget state of its own: the
 * hub tracks the module's `epoch`/`seq`, fetches bodies on each change, and
 * fans rebuilt events out in module order — never an older revision of a
 * widget after a newer one.
 */
export type ChangesRecordReader = () => Promise<{ epoch: string; seq: number } | null>

export class WidgetEventHub {
  readonly client: WidgetsClient
  private readonly readRecord: ChangesRecordReader
  private moduleEpoch = ''
  private seq = 0
  private evictedThroughSeq = 0
  private readonly ring: WidgetHubEvent[] = []
  private readonly listeners = new Set<Listener>()
  private readonly resetListeners = new Set<ResetListener>()
  private readonly waiters = new Set<() => void>()
  private readonly lastRevision = new Map<string, number>()
  private readonly lastStateRevision = new Map<string, number>()
  private syncPromise: Promise<void> | null = null
  private started = false
  private timers: Array<ReturnType<typeof setInterval>> = []
  private lastRecordSeq = -1
  private lastRecordEpoch = ''

  constructor(client: WidgetsClient = kernelWidgetsClient, readRecord?: ChangesRecordReader) {
    this.client = client
    this.readRecord = readRecord ?? (() => client.readChangesRecord())
  }

  get epoch(): string {
    return this.moduleEpoch
  }

  get currentEpoch(): string {
    return this.moduleEpoch
  }

  currentSeq(): number {
    return this.seq
  }

  subscribe(listener: Listener): () => void {
    this.ensureStarted()
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  subscribeReset(listener: ResetListener): () => void {
    this.ensureStarted()
    this.resetListeners.add(listener)
    return () => {
      this.resetListeners.delete(listener)
    }
  }

  /** Sync right after one of ACP's own writes, so phone-to-phone stays fast. */
  noteWrite(): void {
    this.ensureStarted()
    void this.sync().catch(() => undefined)
  }

  stop(): void {
    for (const timer of this.timers) clearInterval(timer)
    this.timers = []
    this.started = false
  }

  private ensureStarted(): void {
    if (this.started) return
    this.started = true
    const extTimer = setInterval(() => void this.pollRecord(), EXT_POLL_MS)
    const changesTimer = setInterval(() => void this.sync().catch(() => undefined), CHANGES_POLL_MS)
    extTimer.unref?.()
    changesTimer.unref?.()
    this.timers = [extTimer, changesTimer]
    void this.sync().catch(() => undefined)
  }

  private async pollRecord(): Promise<void> {
    const record = await this.readRecord()
    if (!record) return
    if (record.epoch === this.lastRecordEpoch && record.seq === this.lastRecordSeq) return
    this.lastRecordEpoch = record.epoch
    this.lastRecordSeq = record.seq
    if (record.epoch !== this.moduleEpoch || record.seq !== this.seq) {
      await this.sync().catch(() => undefined)
    }
  }

  /** Pull the module's changes since our position and rebuild each frame. */
  sync(): Promise<void> {
    if (this.syncPromise) return this.syncPromise
    const run = (async () => {
      for (;;) {
        const answer = await this.client.changes(this.moduleEpoch || undefined, this.seq)
        if (answer.reset) {
          this.moduleEpoch = answer.epoch
          this.seq = answer.seq
          this.ring.length = 0
          this.evictedThroughSeq = answer.seq
          this.lastRevision.clear()
          this.lastStateRevision.clear()
          for (const listener of [...this.resetListeners]) {
            try {
              listener()
            } catch {
              // Isolate subscriber failures.
            }
          }
          this.wake()
          return
        }
        this.moduleEpoch = answer.epoch
        if (answer.changes.length === 0) {
          this.seq = answer.seq
          return
        }
        for (const change of answer.changes) {
          try {
            await this.applyChange(change)
          } catch {
            // A read failed without proving the change is gone: keep the
            // position so the next poll retries this change.
            return
          }
          this.seq = change.seq
        }
        if (answer.changes[answer.changes.length - 1]?.seq === answer.seq) return
      }
    })()
    this.syncPromise = run
    void run.finally(() => {
      if (this.syncPromise === run) this.syncPromise = null
    })
    return run
  }

  private async applyChange(change: WidgetChange): Promise<void> {
    const event = await this.rebuild(change)
    if (!event) return
    let catalog: MobileWidgetSummary[] | undefined
    if (event.type === 'widget.updated' || event.type === 'widget.archived') {
      catalog = (await this.client.list({ includeArchived: false })).widgets
    }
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
    this.wake()
  }

  private async rebuild(change: WidgetChange): Promise<WidgetHubEvent | null> {
    try {
      switch (change.type) {
        case 'widget.updated': {
          const { widget } = await this.client.get(change.widgetId)
          const last = this.lastRevision.get(change.widgetId) ?? -1
          if (widget.revision < last) return null
          this.lastRevision.set(change.widgetId, widget.revision)
          this.lastStateRevision.set(change.widgetId, widget.state.revision)
          return {
            seq: change.seq,
            type: 'widget.updated',
            widgetId: widget.widgetId,
            revision: widget.revision,
            title: widget.title,
            fit: widget.fit,
            html: widget.html,
            bytes: widget.bytes,
            updatedAt: widget.updatedAt,
            target: widget.target,
            targetSessionRef: widget.targetSessionRef,
            seatScopeRef: widget.seatScopeRef,
            threadId: widget.threadId,
          }
        }
        case 'widget.state': {
          const { widget } = await this.client.get(change.widgetId)
          const revision = widget.state.revision
          const last = this.lastStateRevision.get(change.widgetId) ?? -1
          if (revision < last) return null
          this.lastStateRevision.set(change.widgetId, revision)
          return {
            seq: change.seq,
            type: 'widget.state',
            widgetId: change.widgetId,
            revision,
            value: widget.state.value,
            ...(change.requestId ? { requestId: change.requestId } : {}),
          }
        }
        case 'widget.error': {
          const { widget } = await this.client.get(change.widgetId)
          const record =
            change.errorId !== undefined
              ? widget.errors.find((entry) => entry.id === change.errorId)
              : widget.errors[widget.errors.length - 1]
          if (!record) return null
          return {
            seq: change.seq,
            type: 'widget.error',
            widgetId: change.widgetId,
            revision: change.revision ?? record.revision,
            error: record,
          }
        }
        case 'widget.sendResult': {
          if (!change.idempotencyKey) return null
          const result = await this.client.sendResult(change.idempotencyKey)
          return {
            seq: change.seq,
            type: 'widget.sendResult',
            widgetId: change.widgetId,
            ...(change.requestId ? { requestId: change.requestId } : {}),
            idempotencyKey: change.idempotencyKey,
            ok: result.state === 'resolved',
            state: result.state as WidgetSendState,
            receipt: result.receipt,
            error: result.error,
          }
        }
        case 'widget.archived':
          return { seq: change.seq, type: 'widget.archived', widgetId: change.widgetId }
        default:
          return null
      }
    } catch (error) {
      // Skip only when the module says the widget or send is not there;
      // any other failure retries on the next sync.
      if (isNotFound(error)) return null
      throw error
    }
  }

  private wake(): void {
    for (const finish of [...this.waiters]) {
      this.waiters.delete(finish)
      finish()
    }
  }

  eventsSince(
    since: number,
    clientEpoch?: string | undefined
  ): { epoch: string; seq: number; reset: boolean; events: WidgetHubEvent[] } {
    if (
      (clientEpoch !== undefined && clientEpoch !== '' && clientEpoch !== this.moduleEpoch) ||
      since > this.seq ||
      since < this.evictedThroughSeq
    ) {
      return { epoch: this.moduleEpoch, seq: this.seq, reset: true, events: [] }
    }
    const events = this.ring.filter((entry) => entry.seq > since)
    return { epoch: this.moduleEpoch, seq: this.seq, reset: false, events }
  }

  async waitForEvents(
    since: number,
    waitMs: number,
    signal?: AbortSignal,
    clientEpoch?: string | undefined
  ): Promise<{ epoch: string; seq: number; reset: boolean; events: WidgetHubEvent[] }> {
    this.ensureStarted()
    try {
      await this.sync()
    } catch (error) {
      throw widgetsUnavailable(error)
    }
    const immediate = this.eventsSince(since, clientEpoch)
    if (immediate.reset || immediate.events.length > 0 || waitMs <= 0 || signal?.aborted) {
      return immediate
    }
    const deadline = Date.now() + Math.min(25_000, Math.max(0, waitMs))
    while (Date.now() < deadline) {
      if (signal?.aborted) break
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
        const timer = setTimeout(finish, Math.min(WAIT_SLICE_MS, deadline - Date.now()))
        timer.unref?.()
        this.waiters.add(finish)
        signal?.addEventListener('abort', finish, { once: true })
      })
      try {
        await this.sync()
      } catch {
        // A later slice retries; the deadline answer reports what we hold.
      }
      const ready = this.eventsSince(since, clientEpoch)
      if (ready.reset || ready.events.length > 0) return ready
    }
    return this.eventsSince(since, clientEpoch)
  }
}

export { WidgetsUnavailableError }
