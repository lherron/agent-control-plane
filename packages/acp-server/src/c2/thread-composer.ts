/** Composer choices for a new thread: local projects, thread-capable agents and bookmarkable seats. */
import { existsSync } from 'node:fs'
import { agentCatalogResponseSchema } from 'spaces-aspc-protocol/agent-inspection'
import { loadWrkqProjectRegistry } from '../handlers/agent-inspection.js'
import { mapLimit } from './hrc-adapter.js'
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
    const admin = ctx.deps.adminStore.projects.get(slug)
    return {
      projectId: slug,
      displayName: admin?.displayName ?? project.title ?? slug,
      rootDir: root,
      defaultAgentId: admin?.defaultAgentId ?? 'mable',
    }
  })
  return local
    .filter((p): p is NonNullable<typeof p> => p !== null)
    .sort((a, b) => a.projectId.localeCompare(b.projectId))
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
    .map((agent) => {
      const admin = deps.adminStore.agents.get(agent.agentId)
      return {
        agentId: agent.agentId,
        displayName: agent.displayName ?? admin?.displayName ?? agent.agentId,
        avatarUrl: agent.avatarUrl,
        role: agent.role,
        ...(admin?.profile ? { profile: admin.profile } : {}),
      }
    })
    .sort((a, b) =>
      a.agentId === 'mable' ? -1 : b.agentId === 'mable' ? 1 : a.agentId.localeCompare(b.agentId)
    )
  return {
    roster,
    reportsCapability: catalog.agents.some((agent) => agent.threadCapable !== undefined),
  }
}

async function composerOptions(ctx: ThreadContext, project?: string) {
  const [{ roster, reportsCapability }, local] = await Promise.all([
    threadAgents(ctx, project),
    localProjects(ctx),
  ])
  const configured = local.find((p) => p.projectId === project)?.defaultAgentId
  const defaultAgent = roster.some((a) => a.agentId === configured)
    ? configured
    : reportsCapability
      ? (roster[0]?.agentId ?? null)
      : 'mable'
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
