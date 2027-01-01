/**
 * Loopback-only admin routes for mobile bearer auth.
 *
 * These exist so that **the server is the state file's only writer**: the CLI
 * never opens `mobile-auth.json`, it calls these. Two writers on one flat file
 * could lose a device or disarm the gate.
 *
 * The locality gate follows attach-info (T-07335) exactly: the socket peer must be
 * loopback, an unobservable peer is not loopback, and a bearer token never
 * substitutes for locality — minting a pairing code and arming enforcement are
 * operator-authority acts, not device-authority acts.
 */

import { writeLogLine } from 'acp-core'

import { badRequest, json } from '../http.js'
import { isRegisteredMobileScope, sessionsGrantable } from '../mobile-auth/scopes.js'
import { MobileAuthEmptyRosterError, isMobilePairingTag } from '../mobile-auth/store.js'
import { isLoopbackPeer } from '../routing/peer.js'

import { isRecord } from '../parsers/body.js'
import type { RouteHandler } from '../routing/route-context.js'

function notLocal(): Response {
  return json(
    {
      ok: false,
      code: 'not_local',
      message: 'mobile auth administration is served to loopback callers only',
    },
    404
  )
}

async function readOptionalBody(request: Request): Promise<Record<string, unknown>> {
  const raw = (await request.text()).trim()
  if (raw.length === 0) {
    return {}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    badRequest('request body must be valid JSON')
  }
  if (!isRecord(parsed)) {
    badRequest('request body must be a JSON object')
  }
  return parsed
}

/** POST /v1/mobile/auth/pairing-code — mint the single outstanding pairing code. */
export const handleMintMobilePairingCode: RouteHandler = async ({ deps, peer, request }) => {
  if (!isLoopbackPeer(peer)) {
    return notLocal()
  }
  // Legacy requests minted a full code regardless of the body. Only an explicit
  // scope in a JSON object opts into scope validation.
  const body: unknown = await request.json().catch(() => undefined)
  const scope = isRecord(body) ? body['scope'] : undefined
  if (scope !== undefined && !isRegisteredMobileScope(scope)) {
    badRequest('scope must name a registered mobile API as api:<apiId>', { field: 'scope' })
  }
  const tag = isRecord(body) ? body['tag'] : undefined
  if (tag !== undefined && !isMobilePairingTag(tag)) {
    badRequest('tag must be a string of up to 128 characters', { field: 'tag' })
  }
  const minted = deps.mobileAuthStore.mintPairingCode(scope, tag)
  return json({ ok: true, ...minted })
}

/** GET /v1/mobile/auth/devices — roster + enforcement posture. No hashes leave here. */
export const handleListMobileAuthDevices: RouteHandler = async ({ deps, peer }) => {
  if (!isLoopbackPeer(peer)) {
    return notLocal()
  }
  return json({ ok: true, ...deps.mobileAuthStore.readPublicState() })
}

function requiredDeviceId(body: Record<string, unknown>): string {
  const deviceId = body['deviceId']
  if (typeof deviceId !== 'string' || deviceId.trim().length === 0) {
    badRequest('deviceId is required', { field: 'deviceId' })
  }
  return deviceId.trim()
}

function unknownDevice(deviceId: string): Response {
  return json({ ok: false, code: 'not_found', message: `no paired device ${deviceId}` }, 404)
}

/** POST /v1/mobile/auth/devices/sessions — allow or deny one device the agent-session routes. */
export const handleSetMobileDeviceSessions: RouteHandler = async ({ deps, peer, request }) => {
  if (!isLoopbackPeer(peer)) {
    return notLocal()
  }
  const body = await readOptionalBody(request)
  const deviceId = requiredDeviceId(body)
  const allow = body['allow']
  if (typeof allow !== 'boolean') {
    badRequest('allow must be a boolean', { field: 'allow' })
  }

  const store = deps.mobileAuthStore
  const found = store.readPublicState().devices.find((device) => device.deviceId === deviceId)
  if (found === undefined) {
    return unknownDevice(deviceId)
  }
  if (!sessionsGrantable(found.scope)) {
    return json(
      {
        ok: false,
        code: 'sessions_not_grantable',
        message: `session access is set per device only for api:foundry-ui and api:signal-dial; ${deviceId} has ${found.scope ?? 'no scope'}`,
      },
      409
    )
  }
  const device = store.setDeviceSessions(deviceId, allow)
  writeLogLine({
    level: 'info',
    component: 'mobile-auth',
    event: 'mobile.device.sessions',
    data: { deviceId, sessions: allow },
  })
  return json({ ok: true, device, ...store.readPublicState() })
}

/** POST /v1/mobile/auth/devices/revoke — delete one device's stored hash. */
export const handleRevokeMobileAuthDevice: RouteHandler = async ({ deps, peer, request }) => {
  if (!isLoopbackPeer(peer)) {
    return notLocal()
  }
  const body = await readOptionalBody(request)
  const deviceId = requiredDeviceId(body)
  const revoked = deps.mobileAuthStore.revokeDevice(deviceId)
  if (revoked === undefined) {
    return unknownDevice(deviceId)
  }
  return json({ ok: true, revoked, ...deps.mobileAuthStore.readPublicState() })
}

/** POST /v1/mobile/auth/enforce — arm or disarm the gate. */
export const handleSetMobileAuthEnforce: RouteHandler = async ({ deps, peer, request }) => {
  if (!isLoopbackPeer(peer)) {
    return notLocal()
  }
  const body = await readOptionalBody(request)
  const enforce = body['enforce']
  if (typeof enforce !== 'boolean') {
    badRequest('enforce must be a boolean', { field: 'enforce' })
  }

  const store = deps.mobileAuthStore
  try {
    store.setEnforce(enforce, { force: body['force'] === true })
  } catch (error) {
    if (error instanceof MobileAuthEmptyRosterError) {
      // Lockout guard: arming with an empty roster bricks every remote
      // client until a device pairs, so it takes an explicit --force.
      return json({ ok: false, code: 'empty_device_list', message: error.message }, 409)
    }
    throw error
  }
  return json({ ok: true, ...store.readPublicState() })
}
