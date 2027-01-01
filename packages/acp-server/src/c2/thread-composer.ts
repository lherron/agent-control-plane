/** Composer choices for a new thread: local projects, thread-capable agents and bookmarkable seats. */
import { existsSync } from 'node:fs'
import { agentCatalogResponseSchema } from 'spaces-aspc-protocol/agent-inspection'
import { loadWrkqProjectRegistry } from '../handlers/agent-inspection.js'
import { DEFAULT_MAIN_AGENT, readMainAgents } from './main-agents.js'
import { mapLimit } from './map-limit.js'
import { bookmarkSeats } from './thread-bookmarks.js'
import type { ThreadContext } from './thread-context.js'

/** Registry projects with a checkout on this node whose primary Mable is placed here. */
export async function localProjects(ctx: ThreadContext) {
  const registry = await loadWrkqProjectRegistry(await ctx.client())
  const local = await mapLimit(registry, 8, async (project) => {
    const slug = project.slug
    if (!slug) return null
    const root = project.root
    if (!root || !existsSync(root.replace(/^~(?=\/)/, process.env['HOME'] ?? ''))) return null
    const location = await ctx.host().locateScope(`agent:mable:project:${slug}:task:primary`)
    if (
      location.authority.state === 'unknown' ||
      (location.authority.state === 'bound' && !location.authority.isLocal) ||
      (location.authority.state === 'unbound' &&
        (!('nodeId' in location.declared) || location.declared.nodeId !== location.localNodeId))
    )
      return null
    return { projectId: slug, displayName: project.title || slug, rootDir: root }
  })
  return local
    .filter((p): p is NonNullable<typeof p> => p !== null)
    .sort((a, b) => a.projectId.localeCompare(b.projectId))
}

/** Details the desktop's agent list shows that the agents' own profiles don't hold. */
const AGENT_LOOKS: Record<string, { displayColor: string; monogram: string; tagline: string }> = {
  clod: { displayColor: '#d97a4a', monogram: 'C', tagline: 'clod code rules the world' },
  cody: { displayColor: '#7fbfb1', monogram: 'Co', tagline: 'codex of operations' },
}

/** Thread-capable agents from the ASP catalog, Mable first. */
export async function threadAgents(ctx: ThreadContext, projectId?: string) {
  const { deps } = ctx
  if (!deps.agentInspectionAuthority) throw new Error('agent_catalog_unavailable')
  const catalog = agentCatalogResponseSchema.parse(
    await deps.agentInspectionAuthority.catalogAgentInspection({
      ...(projectId ? { projectId } : {}),
      includeThreadCapability: true,
    })
  )
  const roster = catalog.agents
    .filter(
      (agent) =>
        agent.sourceAvailability.profile && agent.errorCount === 0 && agent.threadCapable !== false
    )
    .map((agent) => ({
      agentId: agent.agentId,
      displayName: agent.displayName ?? agent.agentId,
      avatarUrl: agent.avatarUrl,
      role: agent.role,
      ...(AGENT_LOOKS[agent.agentId] ? { profile: AGENT_LOOKS[agent.agentId] } : {}),
    }))
    .sort((a, b) =>
      a.agentId === 'mable' ? -1 : b.agentId === 'mable' ? 1 : a.agentId.localeCompare(b.agentId)
    )
  return {
    roster,
    reportsCapability: catalog.agents.some((agent) => agent.threadCapable !== undefined),
  }
}

async function composerOptions(ctx: ThreadContext, project?: string) {
  const [{ roster, reportsCapability }, checkouts, mainAgents] = await Promise.all([
    threadAgents(ctx, project),
    localProjects(ctx),
    ctx.client().then(readMainAgents),
  ])
  // A client submits the preselected agent as it is, and create refuses one that can't start threads.
  const local = checkouts.map((checkout) => {
    const main = mainAgents.get(checkout.projectId)
    const canStart = roster.some((agent) => agent.agentId === main)
    return { ...checkout, defaultAgentId: main && canStart ? main : DEFAULT_MAIN_AGENT }
  })
  const configured = local.find((p) => p.projectId === project)?.defaultAgentId
  const defaultAgent = roster.some((a) => a.agentId === configured)
    ? configured
    : reportsCapability
      ? (roster[0]?.agentId ?? null)
      : DEFAULT_MAIN_AGENT
  return { agents: roster, projects: local, defaultAgent }
}

/** The desktop composer: full options plus bookmarkable seats. */
export async function threadOptions(ctx: ThreadContext, project?: string) {
  const [options, seats] = await Promise.all([composerOptions(ctx, project), bookmarkSeats(ctx)])
  return {
    ok: true,
    ...options,
    seats,
    bookmarkAvailability: 'running_standing_seats',
  }
}

/** The mobile composer's narrower wire. */
export async function creationOptions(ctx: ThreadContext, project?: string) {
  const options = await composerOptions(ctx, project)
  return {
    ok: true,
    projects: options.projects.map(({ projectId, displayName, defaultAgentId }) => ({
      projectId,
      displayName,
      defaultAgentId,
    })),
    agents: options.agents.map(({ agentId, displayName, avatarUrl, role }) => ({
      agentId,
      displayName,
      ...(avatarUrl ? { avatarUrl } : {}),
      ...(role ? { role } : {}),
    })),
    defaultAgent: options.agents.some((agent) => agent.agentId === options.defaultAgent)
      ? (options.defaultAgent ?? null)
      : null,
  }
}
