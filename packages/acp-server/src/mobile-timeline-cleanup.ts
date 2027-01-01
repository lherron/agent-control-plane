import { writeLogLine } from 'acp-core'
import type { MobileTimelineProjectionRepo } from 'acp-state-store'

const SWEEP_INTERVAL_MS = 60 * 60 * 1000
// One row can hold megabytes of tool output, so bytes limit a batch as well as rows.
const BATCH_ROWS = 20
const BATCH_BYTES = 512 * 1024
const PAUSE_MS = 100

type CleanupStore = Pick<MobileTimelineProjectionRepo, 'listUnopenableEpochs' | 'deleteUnopenable'>

/**
 * Deletes cached timelines that no route can open: replaced epochs and discarded
 * row formats. Each batch is one short write, and the pause between batches lets
 * waiting requests run. SQLite reuses the freed pages for new rows.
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
    let rows = 0
    let epochs = 0
    let slowestBatchMs = 0
    try {
      for (const epoch of store.listUnopenableEpochs()) {
        let finished = false
        while (!finished) {
          await pause()
          if (stopped) return
          const batchStarted = performance.now()
          const batch = store.deleteUnopenable(epoch, { maxRows: batchRows, maxBytes: BATCH_BYTES })
          slowestBatchMs = Math.max(slowestBatchMs, performance.now() - batchStarted)
          rows += batch.rows
          finished = batch.finished
        }
        epochs += 1
      }
    } catch (error) {
      writeLogLine({
        level: 'error',
        component: 'mobile-timeline',
        event: 'timeline_cleanup.failed',
        data: { rows, epochs, message: error instanceof Error ? error.message : String(error) },
      })
      return
    }
    if (epochs === 0) return
    writeLogLine({
      level: 'info',
      component: 'mobile-timeline',
      event: 'timeline_cleanup.completed',
      data: {
        rows,
        epochs,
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
