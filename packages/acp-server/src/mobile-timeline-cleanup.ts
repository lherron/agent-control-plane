import { writeLogLine } from 'acp-core'
import type { MobileTimelineProjectionRepo } from 'acp-state-store'

const SWEEP_INTERVAL_MS = 60 * 60 * 1000
// One row can hold megabytes of tool output, so bytes limit a batch as well as rows.
const BATCH_ROWS = 20
const BATCH_BYTES = 512 * 1024
const PAUSE_MS = 100

type CleanupStore = Pick<
  MobileTimelineProjectionRepo,
  'listUnopenableEpochs' | 'deleteUnopenable' | 'emptyExpiredToolRows'
>

/**
 * Deletes what the timeline cache no longer keeps: timelines no route can open, and
 * the content of tool rows older than 30 days. Each batch is one short write, and
 * the pause between batches lets waiting requests run. SQLite reuses the freed
 * pages for new rows.
 */
export function startMobileTimelineCleanup(
  store: CleanupStore,
  { batchRows = BATCH_ROWS, pauseMs = PAUSE_MS } = {}
) {
  let stopped = false
  let wake: (() => void) | undefined

  function pause(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, pauseMs)
      function done() {
        clearTimeout(timer)
        wake = undefined
        resolve()
      }
      wake = done
    })
  }

  async function sweep(): Promise<void> {
    const started = performance.now()
    const limit = { maxRows: batchRows, maxBytes: BATCH_BYTES }
    let rows = 0
    let epochs = 0
    let toolRows = 0
    let slowestBatchMs = 0

    /** Runs `batch` until it is finished. False when ACP is stopping. */
    async function drain(
      batch: () => { rows: number; finished: boolean },
      count: (rows: number) => void
    ): Promise<boolean> {
      while (true) {
        await pause()
        if (stopped) return false
        const batchStarted = performance.now()
        const result = batch()
        slowestBatchMs = Math.max(slowestBatchMs, performance.now() - batchStarted)
        count(result.rows)
        if (result.finished) return true
      }
    }

    try {
      for (const epoch of store.listUnopenableEpochs()) {
        const finished = await drain(
          () => store.deleteUnopenable(epoch, limit),
          (count) => {
            rows += count
          }
        )
        if (!finished) return
        epochs += 1
      }
      const finished = await drain(
        () => store.emptyExpiredToolRows(limit),
        (count) => {
          toolRows += count
        }
      )
      if (!finished) return
    } catch (error) {
      writeLogLine({
        level: 'error',
        component: 'mobile-timeline',
        event: 'timeline_cleanup.failed',
        data: {
          rows,
          epochs,
          toolRows,
          message: error instanceof Error ? error.message : String(error),
        },
      })
      return
    }
    if (epochs === 0 && toolRows === 0) return
    writeLogLine({
      level: 'info',
      component: 'mobile-timeline',
      event: 'timeline_cleanup.completed',
      data: {
        rows,
        epochs,
        toolRows,
        slowestBatchMs: Math.round(slowestBatchMs),
        durationMs: Math.round(performance.now() - started),
      },
    })
  }

  const firstSweep = sweep()
  let current = firstSweep
  const timer = setInterval(() => {
    current = current.then(sweep)
  }, SWEEP_INTERVAL_MS)
  timer.unref?.()

  return {
    firstSweep,
    async stop(): Promise<void> {
      stopped = true
      clearInterval(timer)
      wake?.()
      await current
    },
  }
}
