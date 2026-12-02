/** Discover live dedicated W seats, independent of the workstream list windows. */
import { writeLogLine } from 'acp-core'
import { isTerminalRuntimeStatus } from 'hrc-core'
import type { ResolvedAcpServerDeps } from '../deps.js'
import { archiveThreadSeat, threadSeats } from './thread-hrc.js'
import {
  createThreads,
  missingThreadRecord,
  ownScope,
  readThread,
  reason,
  seatRecord,
  sequenceThread,
} from './threads.js'

export function startThreadSweep(deps: ResolvedAcpServerDeps): () => void {
  const config = deps.c2
  const hrc = deps.hrcClient
  if (!config || !hrc || !deps.workClientForPrincipal) return () => {}
  const idleMs = config.threadIdleMs ?? 14_400_000
  let running = false
  const log = (event: string, data: Record<string, unknown>) =>
    writeLogLine({ level: 'info', component: 'acp-c2', event, data })

  async function sweep() {
    if (!hrc || running) return
    running = true
    try {
      const runtimes = await hrc.listRuntimes({ omitState: true })
      const work = await createThreads(deps).client()
      for (const runtime of runtimes) {
        const scope = runtime.scopeRef
        const id = scope.split(':').at(-1) ?? ''
        if (
          runtime.laneRef !== 'main' ||
          isTerminalRuntimeStatus(runtime.status) ||
          !ownScope(scope, id)
        )
          continue
        try {
          await sequenceThread(hrc, id, async () => {
            const thread = await readThread(work, id)
            if (
              thread.id !== id ||
              (thread.state !== 'open' && thread.state !== 'completed') ||
              (await seatRecord(work, id)) !== scope
            )
              return
            const attention = await hrc.getSessionAttention({ scopeRef: scope, laneRef: 'main' })
            if (attention.attention) return
            const [seat] = await threadSeats(hrc, scope)
            if (
              seat?.status !== 'active' ||
              seat.runtimeId !== runtime.runtimeId ||
              seat.hostSessionId !== runtime.hostSessionId ||
              seat.generation !== runtime.generation ||
              attention.hostSessionId !== seat.hostSessionId ||
              !seat.runtimeStatus ||
              seat.runtimeStatus === 'busy' ||
              seat.runtimeStatus === 'starting'
            )
              return
            const age = Date.now() - Date.parse(seat.lastActivityAt ?? '')
            if (!Number.isFinite(age) || age <= idleMs) return
            await archiveThreadSeat(hrc, seat, `c2 thread ${id}: idle`)
            log('c2.thread.archived', { threadId: id, scopeRef: scope })
          })
        } catch (error) {
          if (!missingThreadRecord(error))
            log('c2.thread.archive_failed', { threadId: id, reason: reason(error) })
        }
      }
    } catch (error) {
      log('c2.thread.sweep_failed', { reason: reason(error) })
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => void sweep(), config.threadSweepMs ?? 600_000)
  timer.unref?.()
  return () => clearInterval(timer)
}
