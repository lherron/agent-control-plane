import { admitsFitkitDesktop, fitkitDesktopDenied } from '../fitkit/desktop-admission.js'
import { type DesktopRead, desktopRead, mobileGrid } from '../fitkit/wire.js'
import type { RouteHandler } from '../routing/route-context.js'

export function fitkitDesktop(view: DesktopRead): RouteHandler {
  return ({ deps, url, params, peer, listenerHost }) => {
    if (!admitsFitkitDesktop(listenerHost, peer)) return fitkitDesktopDenied()
    return desktopRead(deps.fitkit, view, url, params)
  }
}

export const handleFitkitOverview = fitkitDesktop('overview')
export const handleFitkitStandups = fitkitDesktop('standups')
export const handleFitkitMeasurements = fitkitDesktop('measurements')
export const handleFitkitDefinitions = fitkitDesktop('definitions')
export const handleFitkitPlays = fitkitDesktop('plays')
export const handleFitkitProjects = fitkitDesktop('projects')
export const handleFitkitHistory = fitkitDesktop('history')
export const handleFitkitRevisions = fitkitDesktop('revisions')
export const handleFitkitProject = fitkitDesktop('project')
export const handleFoundryGrid: RouteHandler = ({ deps }) => mobileGrid(deps.fitkit)
