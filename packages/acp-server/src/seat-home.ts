import { HrcDomainError, HrcErrorCode } from 'hrc-core'
import type { AcpHrcClient } from './deps.js'

import { isRecord } from './parsers/body.js'

/** HRC answers `home` on the single-session get; the pinned hrc-core type lacks it. */
export function homeNodeId(session: object): string | undefined {
  const home = (session as { home?: unknown }).home
  const nodeId = isRecord(home) ? home['nodeId'] : undefined
  return typeof nodeId === 'string' && nodeId.length > 0 ? nodeId : undefined
}

/** The node a seat lives on, or undefined when HRC does not know the seat or name its home. */
export async function seatHomeNode(
  client: AcpHrcClient,
  seat: { scopeRef: string; laneRef: string }
): Promise<string | undefined> {
  if (client.getSessionByContinuity === undefined) return undefined
  try {
    return homeNodeId(
      await client.getSessionByContinuity({ scopeRef: seat.scopeRef, laneRef: seat.laneRef })
    )
  } catch (error) {
    if (error instanceof HrcDomainError && error.code === HrcErrorCode.UNKNOWN_HOST_SESSION)
      return undefined
    throw error
  }
}

/** Interrupt a seat's runtime on the node the seat lives on. */
export async function interruptSeatRuntime(
  client: AcpHrcClient,
  seat: { scopeRef: string; laneRef: string },
  runtimeId: string
): ReturnType<AcpHrcClient['interrupt']> {
  const node = await seatHomeNode(client, seat)
  return client.interrupt(runtimeId, node === undefined ? {} : { node })
}
