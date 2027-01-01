/** The owners a thread operation acts through: Lance's wrkq client and the C2 HRC home. */
import type { WorkClient } from '@wrkq/client'
import type { AcpHrcClient, ResolvedAcpServerDeps } from '../deps.js'
import { LANCE } from './thread-records.js'

export type ThreadsDeps = Pick<
  ResolvedAcpServerDeps,
  'hrcClient' | 'workClientForPrincipal' | 'agentInspectionAuthority'
> &
  Partial<Pick<ResolvedAcpServerDeps, 'interfaceStore' | 'c2' | 'workstreamSeats' | 'threadStatus'>>

export type ThreadContext = {
  deps: ThreadsDeps
  /** The HRC home when configured; reads that tolerate its absence check this. */
  hrc: AcpHrcClient | undefined
  /** Lance's work client; every thread write is his. */
  client(purpose?: 'thread-workspace'): Promise<WorkClient>
  /** The HRC home, refusing `hrc_unavailable` at the point of use. */
  host(): AcpHrcClient
}

export function threadContext(deps: ThreadsDeps): ThreadContext {
  const hrc = deps.hrcClient
  return {
    deps,
    hrc,
    async client(purpose) {
      if (!deps.workClientForPrincipal) throw new Error('human_work_client_unavailable')
      return purpose
        ? deps.workClientForPrincipal(LANCE, purpose)
        : deps.workClientForPrincipal(LANCE)
    },
    host() {
      if (!hrc) throw new Error('hrc_unavailable')
      return hrc
    },
  }
}
