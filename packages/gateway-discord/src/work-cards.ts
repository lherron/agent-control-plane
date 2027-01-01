import { WorkRpcError } from '@wrkq/client'
import { DiscordAPIError } from 'discord.js'

import { isDiscordRateLimit } from './discord-errors.js'
import { log } from './gateway-log.js'
import {
  type TaskEventPosition,
  type TaskEventRow,
  TaskEventsLag,
  followTaskEvents,
} from './kernel-stream.js'
import type { WebhookPayload } from './webhooks.js'
import {
  WORK_CARD_KINDS,
  type WorkCardTask,
  buildWorkCard,
  workCardNeedsTask,
} from './work-activity.js'

/** After a longer outage, older events are passed over instead of flooding the channel. */
const MAX_CARD_AGE_MS = 60 * 60 * 1000
const RETRY_MS = { first: 500, most: 30_000 }

export type WorkCardsOptions = {
  socketPath: string
  position: {
    get(): TaskEventPosition | undefined
    save(position: TaskEventPosition): void
  }
  readTask(taskId: string): Promise<WorkCardTask>
  post(card: WebhookPayload, row: TaskEventRow): Promise<unknown>
  avatarForAgent(agentId: string): string
  maxCardAgeMs?: number | undefined
}

/**
 * Post a card for each of wrkq's task events, in order. The position is saved after
 * the card is posted, so a stop between the two repeats one card and loses none.
 */
export class WorkCards {
  private readonly abort = new AbortController()
  private running: Promise<void> | undefined
  private tooOld = 0

  constructor(private readonly options: WorkCardsOptions) {}

  start(): void {
    this.running ??= this.run()
  }

  async stop(): Promise<void> {
    this.abort.abort()
    await this.running
  }

  private async run(): Promise<void> {
    const { signal } = this.abort
    let retryMs = RETRY_MS.first
    while (!signal.aborted) {
      try {
        const steps = followTaskEvents({
          socketPath: this.options.socketPath,
          after: this.options.position.get(),
          kinds: WORK_CARD_KINDS,
          signal,
        })
        for await (const { position, row } of steps) {
          retryMs = RETRY_MS.first
          if (row === undefined) this.reportTooOld()
          // A row not settled before a stop is read again by the next start.
          else if (!(await this.settle(row))) return
          this.options.position.save(position)
        }
      } catch (error) {
        if (error instanceof TaskEventsLag && error.resumeAt !== undefined) {
          log.warn('gw.work_cards.events_missed', {
            message: error.message,
            data: { from: this.options.position.get(), resumeAt: error.resumeAt },
          })
          this.options.position.save(error.resumeAt)
          continue
        }
        log.warn('gw.work_cards.stream_failed', {
          message: 'The task event stream failed; reconnecting',
          err: { message: errorMessage(error) },
        })
      }
      await this.pause(retryMs)
      retryMs = Math.min(retryMs * 2, RETRY_MS.most)
    }
  }

  /** True once the row needs nothing more; false when stopped first. */
  private async settle(row: TaskEventRow): Promise<boolean> {
    const maxAgeMs = this.options.maxCardAgeMs ?? MAX_CARD_AGE_MS
    let retryMs = RETRY_MS.first
    while (!this.abort.signal.aborted) {
      if (Date.now() - Date.parse(row.timestamp) > maxAgeMs) {
        this.tooOld += 1
        return true
      }
      this.reportTooOld()
      try {
        const task = workCardNeedsTask(row) ? await this.readTask(row.taskId as string) : undefined
        const card = buildWorkCard(row, task, this.options.avatarForAgent)
        if (card !== undefined) await this.options.post(card, row)
        return true
      } catch (error) {
        const refused =
          error instanceof DiscordAPIError && error.status < 500 && !isDiscordRateLimit(error)
        log.warn('gw.work_cards.post_failed', {
          message: refused ? 'Discord refused a work card' : 'A work card failed; trying again',
          data: { wrkqEventId: row.eventId, kind: row.kind },
          err: { message: errorMessage(error) },
        })
        if (refused) return true
        await this.pause(retryMs)
        retryMs = Math.min(retryMs * 2, RETRY_MS.most)
      }
    }
    return false
  }

  /** Undefined when wrkq answers that it can't give the task; the row then stands alone. */
  private async readTask(taskId: string): Promise<WorkCardTask | undefined> {
    try {
      return await this.options.readTask(taskId)
    } catch (error) {
      if (error instanceof WorkRpcError && error.domainCode !== undefined && !error.retryable) {
        return undefined
      }
      throw error
    }
  }

  private reportTooOld(): void {
    if (this.tooOld === 0) return
    log.warn('gw.work_cards.too_old', {
      message: 'Passed over events too old for a card',
      data: { count: this.tooOld },
    })
    this.tooOld = 0
  }

  private async pause(ms: number): Promise<void> {
    const { signal } = this.abort
    if (signal.aborted) return
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      signal.addEventListener('abort', done)
    })
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
