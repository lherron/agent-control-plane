/**
 * The single mobile-surface authorization decision.
 *
 * The HTTP router and the Bun WS upgrade (`acp-listener.ts`) both call this one
 * function, so the two paths cannot drift into different rules. There is no
 * per-handler auth code.
 */

import { writeLogLine } from 'acp-core'

import { APP_DESIGN_ROOT, designProject } from '../app-design-paths.js'
import { APP_FEEDBACK_ROOT, appFeedbackProject } from '../app-feedback-paths.js'
import { MOBILE_API_ROOT, matchesMobileApiScope, mobileApiIdForScope } from '../mobile-apis.js'
import { isLoopbackPeer } from '../routing/peer.js'
import {
  FOUNDRY_UI_SCOPE,
  VOX_SCOPE,
  appSessionRoute,
  mayUseSessions,
  nativeMobileFeedbackProject,
} from './scopes.js'

import type { RequestPeer } from '../routing/peer.js'
import type { MobileAuthStore } from './store.js'

/**
 * Route credential classes.
 *
 * `exempt` — no credential, any peer: needed before a device has anything.
 * `pair`   — the pairing code is the credential; the handler owns that check,
 *            because bearer is never demanded on the issuance path.
 * `bearer` — everything else on the surface.
 * `strict` — bearer rules apply even with enforcement off.
 */
export type MobileRouteClass = 'exempt' | 'pair' | 'bearer' | 'strict'

const EXEMPT_PATHS = new Set(['/v1/mobile/health', '/v1/mobile/pairing'])
const PAIR_PATH = '/v1/mobile/pair'
const FOUNDRY_READ_PATHS = new Set([
  '/v1/mobile/foundry/jobs',
  '/v1/mobile/foundry/observations',
  '/v2/mobile/fitkit/measurements',
  '/v2/mobile/fitkit/measurements/activity',
])
const FOUNDRY_MEASUREMENT_DETAIL =
  /^\/v2\/mobile\/fitkit\/measurements\/(?:checks|projects)\/[^/]+$/
const FOUNDRY_WRITE_PATHS = new Set([
  '/v2/mobile/fitkit/measurements/dispatch',
  '/v2/mobile/fitkit/measurements/waive',
])

function foundryMethod(pathname: string): 'GET' | 'POST' | undefined {
  if (FOUNDRY_WRITE_PATHS.has(pathname)) return 'POST'
  if (FOUNDRY_READ_PATHS.has(pathname) || FOUNDRY_MEASUREMENT_DETAIL.test(pathname)) return 'GET'
  return undefined
}

/**
 * Every mobile-prefixed API version (`/v1/mobile/...`, `/v2/mobile/...`, ...),
 * present and future.
 *
 * `/v2/mobile/sessions` and the `/v2/mobile/dashboard` WS carry the same session
 * data as their `/v1` siblings; matching only `/v1` would leave exactly the hole
 * this gate exists to close. A future version's routes therefore land in the
 * bearer tier by default — the exempt set is an explicit allowlist, never a
 * prefix rule.
 */
const MOBILE_PATH_PATTERN = /^\/v\d+\/mobile\/.+$/

/** `undefined` means "not part of the mobile surface" — the gate does not apply. */
export function classifyMobileRoute(pathname: string): MobileRouteClass | undefined {
  if (!MOBILE_PATH_PATTERN.test(pathname)) {
    return undefined
  }
  if (
    foundryMethod(pathname) !== undefined ||
    (pathname.startsWith('/v1/mobile/sessions/') && pathname.includes('/files/')) ||
    pathname === '/v1/mobile/c2/v2/refresh-trace' ||
    /^\/v1\/mobile\/c2\/threads\/create-image-uploads\/[^/]+$/.test(pathname) ||
    /^\/v1\/mobile\/c2\/threads\/[^/]+\/thought-(?:image-uploads|images\/[^/]+)$/.test(pathname) ||
    pathname.startsWith('/v1/mobile/jobhunt/') ||
    pathname.startsWith(MOBILE_API_ROOT) ||
    pathname.startsWith(APP_FEEDBACK_ROOT) ||
    pathname.startsWith(APP_DESIGN_ROOT)
  ) {
    return 'strict'
  }
  if (EXEMPT_PATHS.has(pathname)) {
    return 'exempt'
  }
  if (pathname === PAIR_PATH) {
    return 'pair'
  }
  return 'bearer'
}

/** Extract a bearer token from an `Authorization` header value. */
export function parseBearerToken(header: string | null | undefined): string | undefined {
  if (header === null || header === undefined) {
    return undefined
  }
  const match = /^\s*Bearer\s+(\S+)\s*$/i.exec(header)
  return match?.[1]
}

/**
 * Lance's own phone or Mac, as opposed to an app that has sessions through a limited key. An app's
 * key counts on loopback too. It says what an answer may offer; `authorizeMobileRequest` admits.
 */
export function isFullMobileClient(
  input: Pick<MobileAuthorizeInput, 'peer' | 'authorization' | 'store'>
): boolean {
  const token = parseBearerToken(input.authorization)
  const device = token === undefined ? undefined : input.store.verifyToken(token)
  if (device !== undefined) return device.scope === undefined
  return isLoopbackPeer(input.peer) || !input.store.isEnforcing()
}

type MobileAuthRefusal = 'unauthorized' | 'scope_denied'
export type MobileAuthDecision =
  | { kind: 'allow'; deviceId?: string | undefined; deviceTag?: string | undefined }
  | { kind: MobileAuthRefusal }

export type MobileAuthorizeInput = {
  method: string
  pathname: string
  peer: RequestPeer | undefined
  authorization: string | null | undefined
  store: MobileAuthStore
}

export function authorizeMobileRequest(input: MobileAuthorizeInput): MobileAuthDecision {
  const routeClass = classifyMobileRoute(input.pathname)
  if (routeClass === undefined || routeClass === 'exempt' || routeClass === 'pair') {
    return { kind: 'allow' }
  }

  const loopback = isLoopbackPeer(input.peer)
  const token = parseBearerToken(input.authorization)
  const device = token === undefined ? undefined : input.store.verifyToken(token)
  const scope = device?.scope
  const nativeProject = scope === undefined ? undefined : nativeMobileFeedbackProject(scope)
  const design = input.pathname.startsWith(APP_DESIGN_ROOT)
  const feedback = input.pathname.startsWith(APP_FEEDBACK_ROOT)
  const nativeMethod = foundryMethod(input.pathname)
  if (
    !design &&
    nativeMethod === undefined &&
    loopback &&
    nativeProject === undefined &&
    (!feedback || scope === undefined)
  ) {
    return { kind: 'allow', deviceId: device?.deviceId ?? 'loopback', deviceTag: device?.tag }
  }
  if (device !== undefined) {
    const feedbackProject = appFeedbackProject(input.method, input.pathname)
    const scopeDenied = design
      ? scope !== VOX_SCOPE || designProject(input.method, input.pathname) !== nativeProject
      : nativeMethod !== undefined
        ? scope !== FOUNDRY_UI_SCOPE || input.method !== nativeMethod
        : scope !== undefined &&
          !(mayUseSessions(device) && appSessionRoute(input.method, input.pathname)) &&
          !(nativeProject === undefined && matchesMobileApiScope(input.pathname, scope)) &&
          (feedbackProject === undefined ||
            feedbackProject !== (nativeProject ?? mobileApiIdForScope(scope)))
    if (scopeDenied) {
      writeLogLine({
        level: 'warn',
        component: 'mobile-auth',
        event: 'mobile.scope_denied',
        data: { path: input.pathname, deviceId: device.deviceId },
      })
      return { kind: 'scope_denied' }
    }
    return { kind: 'allow', deviceId: device.deviceId, deviceTag: device.tag }
  }
  if (routeClass !== 'strict' && !input.store.isEnforcing()) {
    return { kind: 'allow' }
  }
  // Why, for the operator: a device that never paired sends nothing; a device paired elsewhere or revoked
  // sends a token this store does not hold. The class is logged, never the header's value.
  const header = input.authorization
  writeLogLine({
    level: 'warn',
    component: 'mobile-auth',
    event: 'mobile.unauthorized',
    data: {
      path: input.pathname,
      remote: input.peer?.address,
      credential:
        header === null || header === undefined || header.trim() === ''
          ? 'absent'
          : token === undefined
            ? 'malformed'
            : 'invalid',
    },
  })
  return { kind: 'unauthorized' }
}

export function mobileAuthRefusalResponse(refusal: MobileAuthRefusal): Response {
  return refusal === 'scope_denied'
    ? Response.json({ ok: false, code: refusal }, { status: 403 })
    : mobileUnauthorizedResponse()
}

/**
 * The one 401 shape on this surface. Missing and invalid credentials are
 * deliberately indistinguishable: an identical body for both denies a prober the
 * "this token exists but is wrong" signal.
 */
export function mobileUnauthorizedResponse(): Response {
  return Response.json({ ok: false, code: 'unauthorized' }, { status: 401 })
}
