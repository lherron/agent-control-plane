import { join } from 'node:path'

import { handleMobileApi } from './handlers/mobile-apis.js'
import {
  handleListMobileAuthDevices,
  handleMintMobilePairingCode,
  handleRevokeMobileAuthDevice,
  handleSetMobileAuthEnforce,
} from './handlers/mobile-auth-admin.js'
import {
  MOBILE_DISPLAY_NAME,
  MOBILE_GATEWAY_ID,
  mobilePairHandler,
} from './handlers/mobile-pairing.js'
import { json } from './http.js'
import { getMobileApi, parseMobileApiPath } from './mobile-apis.js'
import { type MobileAuthStore, createMobileAuthStore } from './mobile-auth/store.js'
import { finishRequestLog, startRequestLog } from './request-log.js'
import { createHttpRouter } from './routing/http-router.js'
import type { MobileAuthHandler } from './routing/route-context.js'
import {
  type AcpServerCliOptions,
  bindAcpHostListeners,
  formatBindUrls,
  resolveAttachmentBaseUrl,
  resolveBindHosts,
} from './server-config.js'
import { acpStateDir } from './state-dir.js'

const unavailableCapabilities = {
  sessions: false,
  timeline: false,
  dashboard: false,
  diagnostics: false,
  input: false,
  interrupt: false,
}

const relayMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])
const relayTemplate = '/v1/mobile/apis/:apiId/*path'

const handleGatewayHealth: MobileAuthHandler = () =>
  json({
    ok: true,
    gatewayId: MOBILE_GATEWAY_ID,
    apiVersion: 'v1',
    hrc: {
      ok: false,
      capabilities: {
        sessions: false,
        events: false,
        dashboard: false,
        messages: false,
        literalInput: false,
        appOwnedSessions: false,
      },
    },
    capabilities: {
      ...unavailableCapabilities,
      pairing: true,
      federationDashboard: false,
      nodeHealth: false,
      remoteRuntimeProjection: false,
      federationSummary: false,
      nodeRuntimeProjection: false,
      semanticDm: false,
      remoteTimeline: false,
      remoteHistory: false,
      remoteLiteralInput: false,
      remoteInterrupt: false,
    },
  })

function gatewayPairingDescriptor(advertisedUrl: string): MobileAuthHandler {
  return () =>
    json({
      version: 1,
      gatewayId: MOBILE_GATEWAY_ID,
      displayName: MOBILE_DISPLAY_NAME,
      baseURL: advertisedUrl,
      capabilities: unavailableCapabilities,
    })
}

export function createMobileGatewayRouter(mobileAuthStore: MobileAuthStore, advertisedUrl: string) {
  const exactRoutes: Readonly<Record<string, MobileAuthHandler>> = {
    'GET /v1/mobile/health': handleGatewayHealth,
    'GET /v1/mobile/pairing': gatewayPairingDescriptor(advertisedUrl),
    'POST /v1/mobile/pair': mobilePairHandler(advertisedUrl),
    'POST /v1/mobile/auth/pairing-code': handleMintMobilePairingCode,
    'GET /v1/mobile/auth/devices': handleListMobileAuthDevices,
    'POST /v1/mobile/auth/devices/revoke': handleRevokeMobileAuthDevice,
    'POST /v1/mobile/auth/enforce': handleSetMobileAuthEnforce,
  }

  return createHttpRouter(
    { mobileAuthStore },
    (method, pathname) => {
      const handler = exactRoutes[`${method} ${pathname}`]
      if (handler !== undefined) return { template: pathname, handler, params: {} }
      if (!relayMethods.has(method)) return undefined
      const params = parseMobileApiPath(pathname)
      if (params === undefined || getMobileApi(params.apiId) === undefined) return undefined
      return { template: relayTemplate, handler: handleMobileApi, params }
    },
    { mountedRoutesOnly: true }
  )
}

export function startMobileGateway(options: Pick<AcpServerCliOptions, 'host' | 'port'>): {
  startupConfig: Record<string, unknown>
  shutdown(): Promise<void>
} {
  const authPath =
    process.env['ACP_MOBILE_AUTH_PATH']?.trim() || join(acpStateDir(), 'mobile-gateway-auth.json')
  const store = createMobileAuthStore({ path: authPath, defaultEnforce: true })
  const router = createMobileGatewayRouter(store, resolveAttachmentBaseUrl(options))
  const listeners = bindAcpHostListeners(
    resolveBindHosts(options.host),
    (hostname) =>
      Bun.serve({
        hostname,
        port: options.port,
        idleTimeout: 255,
        async fetch(request, server) {
          const peer = server.requestIP(request) ?? undefined
          const log = startRequestLog(request, new URL(request.url), peer?.address)
          const response = await router.handler(request, {
            peer,
            onDiscardRequestBody: () => server.timeout(request, 5),
            abortResponseStream: () => server.timeout(request, 1),
            onRoute: (route) => {
              log.route = route
            },
          })
          return finishRequestLog(log, response)
        },
      }),
    options.port
  )
  return {
    startupConfig: {
      profile: 'mobile-gateway',
      endpoints: formatBindUrls(options),
      mobileAuthPath: authPath,
    },
    async shutdown() {
      await Promise.all(listeners.map((listener) => listener.stop(true)))
    },
  }
}
