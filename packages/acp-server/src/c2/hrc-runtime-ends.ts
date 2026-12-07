import type { HrcLifecycleEvent } from 'hrc-core'

import type { AcpHrcClient } from '../deps.js'

/** Only a recorded termination confirms an end; any other status may be a liveness blip (the hold). */
const TERMINATED = 'terminated'

type RuntimeEnd = { runtimeId: string; terminatedReason: string | null }
type RuntimeEndEntry = {
  value: RuntimeEnd | null
  pending?: Promise<RuntimeEnd | null> | undefined
}

export function createRuntimeEnds(
  client: Pick<AcpHrcClient, 'listRuntimes' | 'tailEvents'>,
  log: (line: string) => void
) {
  const hostSessions = new Map<string, string>()
  const runtimeEnds = new Map<string, RuntimeEndEntry>()

  /** Query once per card, then only after a relevant runtime event. */
  async function runtimeEnd(sessionRef: string, generation: number): Promise<RuntimeEnd | null> {
    const key = `${sessionRef}#${generation}`
    const hostSessionId = hostSessions.get(key)
    if (hostSessionId === undefined) return null
    const cached = runtimeEnds.get(key)
    if (cached !== undefined) return cached.pending ?? cached.value
    const entry: RuntimeEndEntry = { value: null }
    const pending = (async () => {
      try {
        const runtimes = (await client.listRuntimes({ hostSessionId, all: true })).filter(
          (r) => r.generation === generation
        )
        if (runtimes.length === 0 || runtimes.some((r) => r.status !== TERMINATED)) return null
        const last = runtimes.reduce((a, r) =>
          (r.statusChangedAt ?? r.updatedAt) > (a.statusChangedAt ?? a.updatedAt) ? r : a
        )
        const state = last.runtimeStateJson as { terminationReason?: unknown } | undefined
        const recorded =
          typeof state?.terminationReason === 'string' ? state.terminationReason : undefined
        // T-12715: the runtime.terminated event names why (self-restart); the record's lifecycle reason is
        // HRC's generic process-exit. Two explicit reasons that differ are both reported.
        // An unreadable event leaves the record's reason, as before.
        const terminated = await client
          .tailEvents({ limit: 1, runtimeId: last.runtimeId, eventKind: 'runtime.terminated' })
          .catch((error: unknown) => {
            log(`c2: runtime.terminated ${last.runtimeId} unreadable: ${String(error)}`)
            return undefined
          })
        const reason = (terminated?.events.at(-1)?.payload as { reason?: unknown } | undefined)
          ?.reason
        const announced = typeof reason === 'string' && reason !== '' ? reason : undefined
        const value = {
          runtimeId: last.runtimeId,
          terminatedReason:
            announced !== undefined && recorded !== undefined && announced !== recorded
              ? `${announced}/${recorded}`
              : (announced ?? recorded ?? last.lifecycleTerminalReason ?? null),
        }
        entry.value = value
        return value
      } catch (error) {
        if (runtimeEnds.get(key) === entry) runtimeEnds.delete(key)
        throw error
      } finally {
        entry.pending = undefined
      }
    })()
    entry.pending = pending
    runtimeEnds.set(key, entry)
    return pending
  }

  return {
    runtimeEnd,
    recordHost(sessionRef: string, generation: number, hostSessionId: string) {
      hostSessions.set(`${sessionRef}#${generation}`, hostSessionId)
    },
    onEvent(event: HrcLifecycleEvent) {
      if (event.eventKind.startsWith('runtime.') || event.eventKind.includes('terminated')) {
        const key = `${event.scopeRef}/lane:${event.laneRef || 'main'}#${event.generation}`
        if (runtimeEnds.get(key)?.value === null) runtimeEnds.delete(key)
      }
    },
    forgetUnconfirmed() {
      for (const [key, entry] of runtimeEnds) if (entry.value === null) runtimeEnds.delete(key)
    },
    clear() {
      runtimeEnds.clear()
      hostSessions.clear()
    },
  }
}
