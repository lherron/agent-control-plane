/** A thread's seats on HRC: whose seat a scope is, its live session, and starting a resumed one. */
import { isTerminalRuntimeStatus } from 'hrc-core'
import type { AcpHrcClient } from '../deps.js'
import { sessionRef } from '../handlers/mobile-session-projection.js'
import { seatHomeNode } from '../seat-home.js'
import type { ThreadContext } from './thread-context.js'
import type { ThreadSession } from './thread-projection.js'

export function dedicatedThreadId(scopeRef: string): string | undefined {
  return /^agent:[^:]+:project:[^:]+:task:(W-\d+)$/.exec(scopeRef)?.[1]
}

/** Start the selected continuation successor without claiming another generation. */
export async function startResumedThreadSeat(
  client: AcpHrcClient,
  scopeRef: string,
  hostSessionId: string,
  allowStaleGeneration = true
) {
  const { intent } = await client.resolveRuntimeIntent({
    scopeRef,
    runMode: 'task',
    interactive: true,
    preferredMode: 'headless',
  })
  const started = await client.startRuntime({
    hostSessionId,
    intent,
    allowStaleGeneration,
    restartStyle: 'reuse_pty',
  })
  if (!started.runtimeId || isTerminalRuntimeStatus(started.status))
    throw new Error('runtime_start_not_admitted')
  return started
}

/** The seat's running session, or undefined when it has no runtime. */
export async function liveSession(
  ctx: ThreadContext,
  scopeRef: string
): Promise<ThreadSession | undefined> {
  const host = ctx.host()
  const [sessions, runtimes, home, status] = await Promise.all([
    host.listSessions({ all: true, latestGeneration: true, scopeRef }),
    host.listRuntimes({ omitState: true, scopeRef }),
    seatHomeNode(host, { scopeRef, laneRef: 'main' }),
    host.getStatus({ includeSessions: false }),
  ])
  const session = sessions.find((s) => s.laneRef === 'main' && s.scopeRef === scopeRef)
  const runtime = runtimes.find(
    (r) =>
      r.scopeRef === scopeRef &&
      r.laneRef === 'main' &&
      r.generation === session?.generation &&
      r.hostSessionId === session.hostSessionId &&
      !isTerminalRuntimeStatus(r.status)
  )
  if (session?.status !== 'active' || !runtime) return undefined
  const { laneRef, hostSessionId, generation } = session
  return {
    scopeRef,
    laneRef,
    sessionRef: sessionRef(scopeRef, laneRef),
    hostSessionId,
    generation,
    runtimeId: runtime.runtimeId,
    nodeId: home ?? status.node.nodeId,
  }
}
