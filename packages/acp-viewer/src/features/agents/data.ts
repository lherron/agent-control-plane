import { fetchJson, getAgentDetail } from '@/lib/api'
import type { AgentDetailResponse, AgentSummary } from '@/types/api'

export async function fetchAgentDetail(agentId: string): Promise<AgentDetailResponse> {
  return getAgentDetail(agentId)
}

export async function fetchAgents(): Promise<AgentSummary[]> {
  const payload = await fetchJson<AgentSummary[] | { agents: AgentSummary[] }>('/v1/admin/agents')
  return Array.isArray(payload) ? payload : payload.agents
}
