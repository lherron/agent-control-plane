import type {
  AdminAgent,
  AdminMembership,
  AdminProject,
  AgentHeartbeat,
  InterfaceBinding,
  SystemEvent,
} from 'acp-core'
import type { ProvenanceEntry } from './admin-detail-shared.js'

export type AdminProjectDetailResponse = {
  project: AdminProject
  defaultAgent?: AdminAgent | undefined
  memberships: Array<AdminMembership & { agent?: AdminAgent | undefined }>
  interfaceBindings: InterfaceBinding[]
  recentSystemEvents: SystemEvent[]
  provenance: ProvenanceEntry[]
}

export type AdminAgentDetailResponse = {
  agent: AdminAgent
  memberships: Array<
    AdminMembership & { project?: AdminProject | undefined; isDefaultAgent: boolean }
  >
  heartbeat?: AgentHeartbeat | undefined
  jobs: []
  scopeTargets: Array<{ scopeRef: string; laneRef: string; source: 'membership' }>
  provenance: ProvenanceEntry[]
}
