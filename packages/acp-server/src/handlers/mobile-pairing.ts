import { badRequest, json } from '../http.js'
import { mobileUnauthorizedResponse } from '../mobile-auth/gate.js'
import { isRegisteredMobileScope } from '../mobile-auth/scopes.js'
import { parseJsonBody, readOptionalTrimmedStringField, requireRecord } from '../parsers/body.js'
import { isLoopbackPeer } from '../routing/peer.js'
import type { MobileAuthHandler } from '../routing/route-context.js'

export const MOBILE_GATEWAY_ID = 'acp-local'
export const MOBILE_DISPLAY_NAME = 'Local ACP'
export const DEFAULT_MOBILE_BASE_URL = 'http://127.0.0.1:18470'

/**
 * POST /v1/mobile/pair — the token issuance path (spec §1 pair row, §2).
 *
 * The pairing CODE is this route's credential; a bearer is never demanded here,
 * because a device that has not paired has no bearer by definition. Three cases:
 *
 *  - `{ pairingCode }` present: redeemed from ANY peer (loopback included). A
 *    valid code mints a 256-bit token, returned exactly once; only its SHA-256 is
 *    stored. Invalid/expired/replayed → the surface's one 401 shape. Supplying
 *    expectedScope requires a matching code and adds the issued scope to success.
 *  - no code, loopback peer: today's no-op ack, unchanged. It mints nothing.
 *  - no code, non-loopback peer: 401 once enforcement is armed. While `enforce`
 *    is false this still acks, because the dark ship is zero behavior change and
 *    the shipped iOS client pairs with no code today.
 */
export const mobilePairHandler =
  (advertisedUrl = DEFAULT_MOBILE_BASE_URL): MobileAuthHandler =>
  async ({ request, deps, peer }) => {
    const body = requireRecord(await parseJsonBody(request))
    const baseURL = readOptionalTrimmedStringField(body, 'baseURL') ?? advertisedUrl
    const expectedScope = body['expectedScope']
    if (expectedScope !== undefined) {
      if (!isRegisteredMobileScope(expectedScope)) {
        badRequest('expectedScope must name an exact registered mobile scope', {
          field: 'expectedScope',
        })
      }
      const code = body['pairingCode']
      if (code === undefined || (typeof code === 'string' && code.trim().length === 0)) {
        return mobileUnauthorizedResponse()
      }
    }
    const pairingCode = readOptionalTrimmedStringField(body, 'pairingCode')
    const deviceName = readOptionalTrimmedStringField(body, 'deviceName')
    const store = deps.mobileAuthStore

    const ack = {
      ok: true,
      gatewayId: MOBILE_GATEWAY_ID,
      displayName: MOBILE_DISPLAY_NAME,
      baseURL,
      pairedAt: new Date().toISOString(),
    }

    if (pairingCode !== undefined && pairingCode.length > 0) {
      const redeemed = store.redeemPairingCode(pairingCode, deviceName, expectedScope)
      if (redeemed === undefined) {
        return mobileUnauthorizedResponse()
      }
      return json({
        ...ack,
        pairedAt: redeemed.device.pairedAt,
        deviceId: redeemed.device.deviceId,
        ...(expectedScope !== undefined ? { scope: redeemed.device.scope } : {}),
        // Returned once and never again: the server keeps only the hash.
        token: redeemed.token,
      })
    }

    if (store.isEnforcing() && !isLoopbackPeer(peer)) {
      return mobileUnauthorizedResponse()
    }

    return json(ack)
  }

export const handleMobilePair = mobilePairHandler()
