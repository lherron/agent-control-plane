import { mobileApiIdForScope } from '../mobile-apis.js'

export const FOUNDRY_UI_SCOPE = 'api:foundry-ui'

export const VOX_SCOPE = 'api:vox'

const nativeFeedbackProjects = new Map<string, string>([
  [FOUNDRY_UI_SCOPE, 'foundry-ui'],
  [VOX_SCOPE, 'voxelworld'],
])

export function nativeMobileFeedbackProject(scope: string): string | undefined {
  return nativeFeedbackProjects.get(scope)
}

export function isRegisteredMobileScope(scope: unknown): scope is string {
  return (
    typeof scope === 'string' &&
    (nativeMobileFeedbackProject(scope) !== undefined || mobileApiIdForScope(scope) !== undefined)
  )
}

// Both HTTP and WebSocket upgrades use GET for the two live views.
// Keep version, verb and segment count exact, including the v2-only restart.
export function voxSessionRoute(method: string, path: string): boolean {
  if (method === 'GET') {
    return (
      path === '/v2/mobile/sessions' ||
      path === '/v2/mobile/dashboard' ||
      path === '/v1/mobile/history' ||
      path === '/v1/mobile/session-generations' ||
      /^\/v1\/mobile\/sessions\/[^/]+\/(?:timeline|inputs|inputs\/[^/]+|uploads\/[^/]+|images\/[^/]+|files\/[^/]+\/[^/]+)$/.test(
        path
      ) ||
      /^\/v2\/mobile\/sessions\/[^/]+\/revival(?:\/requests\/[^/]+)?$/.test(path)
    )
  }
  return (
    method === 'POST' &&
    (/^\/v1\/mobile\/sessions\/[^/]+\/(?:input|uploads|interrupt)$/.test(path) ||
      /^\/v2\/mobile\/sessions\/[^/]+\/(?:restart|revival)$/.test(path))
  )
}
