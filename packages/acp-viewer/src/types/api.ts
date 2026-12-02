/** Viewer-local response types — no imports from acp-server. */

export interface Actor {
  kind: 'human' | 'agent' | 'system'
  id: string
  displayName?: string | undefined
}

export interface ProjectSummary {
  projectId: string
  displayName: string
  defaultAgentId?: string | undefined
  homeDir?: string | undefined
  rootDir?: string | undefined
  createdAt: string
  updatedAt: string
  createdBy: Actor
  updatedBy: Actor
}

export interface AgentSummaryProfile {
  displayColor?: string | undefined
  monogram?: string | undefined
  avatarUrl?: string | undefined
  tagline?: string | undefined
  role?: string | undefined
  defaultModel?: string | undefined
  vibe?: string[] | undefined
  specialties?: string[] | undefined
}

export interface AgentSummary {
  agentId: string
  displayName?: string | undefined
  homeDir?: string | undefined
  status: string
  createdAt: string
  updatedAt: string
  createdBy: Actor
  updatedBy: Actor
  profile?: AgentSummaryProfile | undefined
}

export interface MembershipSummary {
  agentId: string
  projectId: string
  role: string
  createdAt: string
  createdBy: Actor
}

export interface ProjectMembership extends MembershipSummary {
  agent?: AgentSummary | undefined
}

export interface AgentMembership extends MembershipSummary {
  project?: ProjectSummary | undefined
  isDefaultAgent: boolean
}

export interface ProjectSystemEvent {
  eventId: string
  projectId: string
  kind: string
  payload: Record<string, unknown>
  occurredAt: string
  recordedAt: string
}

export interface ProjectDetailResponse {
  project: ProjectSummary
  defaultAgent?: AgentSummary | undefined
  memberships: ProjectMembership[]
  interfaceBindings: InterfaceBindingSummary[]
  recentSystemEvents: ProjectSystemEvent[]
  provenance: ProvenanceEntry[]
}

export interface AgentHeartbeat {
  agentId: string
  lastHeartbeatAt: string
  source?: string | undefined
  lastNote?: string | undefined
  status: 'alive' | 'stale'
  targetScopeRef?: string | undefined
  targetLaneRef?: string | undefined
}

export interface ScopeTarget {
  scopeRef: string
  laneRef: string
  source: 'membership'
}

export interface AgentDetailResponse {
  agent: AgentSummary
  memberships: AgentMembership[]
  heartbeat?: AgentHeartbeat | undefined
  scopeTargets: ScopeTarget[]
  provenance: ProvenanceEntry[]
}

export type ContextRunMode = 'query' | 'heartbeat' | 'task' | 'maintenance'

export interface AgentSystemPromptResponse {
  systemPrompt: AgentSystemPromptInspection | null
  provenance: ProvenanceEntry[]
}

export interface AgentSystemPromptInspection {
  agentRoot: string
  agentsRoot: string
  agentName: string
  runMode: ContextRunMode
  projectRoot?: string | undefined
  projectId?: string | undefined
  template: {
    kind: 'context' | 'built-in' | 'daemon'
    path?: string | undefined
    mode: 'replace' | 'append'
    maxChars?: number | undefined
  }
  prompt: {
    content: string
    mode: 'replace' | 'append'
    totalChars: number
    sections: ContextPromptSection[]
  }
  reminder: {
    content?: string | undefined
    totalChars: number
    sections: ContextPromptSection[]
  }
  diagnostics: {
    prompt: { sectionSizes: string[]; totalChars: number }
    reminder: { sectionSizes: string[]; totalChars: number }
    totalChars: number
    maxChars?: number | undefined
    nearMaxChars: boolean
  }
}

export interface ContextPromptSection {
  zone: 'prompt' | 'reminder'
  name: string
  type: 'file' | 'inline' | 'exec' | 'slot'
  source: string
  included: boolean
  chars: number
  bytes: number
  truncated: boolean
  when?: { runMode?: string | undefined; exists?: string | undefined } | undefined
  maxChars?: number | undefined
  content?: string | undefined
  skippedReason?: 'when' | 'empty' | undefined
}

export type HeartbeatSummary = AgentHeartbeat

export interface ProvenanceEntry {
  source: string
  available: boolean
  note?: string | undefined
}

export interface InterfaceBindingSummary {
  bindingId: string
  gatewayId: string
  gatewayType: string
  conversationRef: string
  threadRef?: string | undefined
  sessionRef: {
    scopeRef: string
    laneRef: string
  }
  projectId?: string | undefined
  agentId?: string | undefined
  taskId?: string | undefined
  roleName?: string | undefined
  status: string
  createdAt: string
  updatedAt: string
}

export interface SystemEvent {
  eventId: string
  projectId: string
  kind: string
  payload: Record<string, unknown>
  occurredAt: string
  recordedAt: string
}
