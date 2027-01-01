import { mobileApiIdForScope } from '../mobile-apis.js'
import type { MobileAuthDevice } from './store.js'

export const FOUNDRY_UI_SCOPE = 'api:foundry-ui'

export const VOX_SCOPE = 'api:vox'

/** Scopes whose devices the operator may allow, one by one, to use agent sessions. */
const SESSION_GRANT_SCOPES = new Set([FOUNDRY_UI_SCOPE, 'api:signal-dial'])

const nativeFeedbackProjects = new Map<string, string>([
  [FOUNDRY_UI_SCOPE, 'foundry-ui'],
  [VOX_SCOPE, 'runewright'],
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

export function sessionsGrantable(scope: string | undefined): boolean {
  return scope !== undefined && SESSION_GRANT_SCOPES.has(scope)
}

/** Vox has agent sessions by scope. Foundry UI and Signal Dial have them only per allowed device. */
export function mayUseSessions(device: Pick<MobileAuthDevice, 'scope' | 'sessions'>): boolean {
  return device.scope === VOX_SCOPE || (device.sessions === true && sessionsGrantable(device.scope))
}

// The agent-session routes of Vox, Foundry UI and Signal Dial.
// Both HTTP and WebSocket upgrades use GET for the two live views.
// Keep version, verb and segment count exact, including the v2-only restart.
export function appSessionRoute(method: string, path: string): boolean {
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
    (/^\/v1\/mobile\/seats\/[^/]+\/open$/.test(path) ||
      /^\/v1\/mobile\/sessions\/[^/]+\/(?:input|uploads|interrupt)$/.test(path) ||
      /^\/v2\/mobile\/sessions\/[^/]+\/(?:restart|revival)$/.test(path))
  )
}
