import { fetchJson } from '@/lib/api'
import type { AgentMembership, AgentSummary, MembershipSummary } from '@/types/api'
import { useQuery } from '@tanstack/react-query'
import { fetchProjects } from '../projects/data'

export async function fetchAgent(agentId: string): Promise<AgentSummary> {
  const { agent } = await fetchJson<{ agent: AgentSummary }>(
    `/v1/admin/agents/${encodeURIComponent(agentId)}`
  )
  return agent
}

export async function fetchAgents(): Promise<AgentSummary[]> {
  const payload = await fetchJson<AgentSummary[] | { agents: AgentSummary[] }>('/v1/admin/agents')
  return Array.isArray(payload) ? payload : payload.agents
}

async function fetchAgentMemberships(): Promise<Map<string, AgentMembership[]>> {
  const projects = await fetchProjects()
  const memberships = await Promise.all(
    projects.map(async (project) => {
      const { memberships } = await fetchJson<{ memberships: MembershipSummary[] }>(
        `/v1/admin/projects/${encodeURIComponent(project.projectId)}/memberships`
      )
      return memberships.map((membership) => ({
        ...membership,
        project,
        isDefaultAgent: project.defaultAgentId === membership.agentId,
      }))
    })
  )
  const byAgent = new Map<string, AgentMembership[]>()
  for (const membership of memberships.flat()) {
    const existing = byAgent.get(membership.agentId)
    if (existing === undefined) {
      byAgent.set(membership.agentId, [membership])
    } else {
      existing.push(membership)
    }
  }
  return byAgent
}

export function useAgentMemberships() {
  return useQuery({
    queryKey: ['agents', 'memberships'],
    queryFn: fetchAgentMemberships,
    staleTime: 30_000,
  })
}
