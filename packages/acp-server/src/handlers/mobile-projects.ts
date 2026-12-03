import { AcpHttpError, json } from '../http.js'
import type { RouteHandler } from '../routing/route-context.js'
import { loadWrkqProjectRegistry } from './agent-inspection.js'

/**
 * GET /v1/mobile/projects: every wrkq project id, live from the registry, for the
 * phone's New Session project picker. The id is the registry slug, the same id
 * HRC placement and scope refs use. Sorted, de-duplicated, no session filtering.
 */
export const handleMobileProjects: RouteHandler = async ({ deps }) => {
  if (deps.workClient === undefined) {
    throw new AcpHttpError(503, 'wrkq_unavailable', 'wrkq client is not configured')
  }
  const registry = await loadWrkqProjectRegistry(deps.workClient)
  const ids = new Set<string>()
  const shortNames = new Map<string, string>()
  for (const entry of registry) {
    const id = entry.slug?.trim()
    if (!id) continue
    ids.add(id)
    if (entry.short) shortNames.set(id, entry.short)
  }
  return json({ projects: [...ids].sort(), shortByProject: Object.fromEntries(shortNames) })
}
