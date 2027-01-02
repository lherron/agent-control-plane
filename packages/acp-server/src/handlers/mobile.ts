import { json } from '../http.js'
import { isFullMobileClient } from '../mobile-auth/gate.js'
import { MOBILE_IMAGE_INPUT } from '../mobile-image-input-store.js'
import type { RouteHandler } from '../routing/route-context.js'
import { openMobileDashboardWebSocket } from './mobile-dashboard.js'
import { requireHrcClient } from './mobile-hrc.js'
import { openMobileMessagesWebSocket } from './mobile-messages.js'
import {
  DEFAULT_MOBILE_BASE_URL,
  MOBILE_DISPLAY_NAME,
  MOBILE_GATEWAY_ID,
} from './mobile-pairing.js'
import { closePluginSubscriptions, handlePluginWebSocketFrame } from './mobile-plugin-ws.js'
import { readAloudInstalled } from './mobile-read-aloud.js'
import {
  REMOTE_CONTROL_UNAVAILABLE_MESSAGE,
  federatedSessionReadDeclared,
  isRemoteProjectionSource,
} from './mobile-session-access.js'
import { loadMobileSessionPage } from './mobile-session-page.js'
import { openMobileSessionWebSocket } from './mobile-session-stream.js'
import {
  closeWidgetSubscriptions,
  handleWidgetWebSocketFrame,
  openMobileWidgetStreamWebSocket,
} from './mobile-widget-ws.js'
import {
  type MobileWebSocketLike,
  abortMobileWebSocket,
  sendMobileErrorEnvelope,
  sendMobileJsonEnvelope,
} from './mobile-ws.js'

const API_VERSION = 'v1'
export { handleMobilePair } from './mobile-pairing.js'

type MobileWebSocket = MobileWebSocketLike

export const handleMobileHealth: RouteHandler = async ({ deps, peer, request }) => {
  const hrcClient = deps.hrcClient
  let hrcOk = false
  let hrcApiVersion: string | undefined = API_VERSION
  let hrcError: string | undefined

  if (hrcClient === undefined) {
    hrcError = 'hrcClient not configured'
  } else {
    try {
      const health = await hrcClient.getHealth()
      hrcOk = health.ok === true
    } catch (error) {
      hrcError = error instanceof Error ? error.message : String(error)
      hrcApiVersion = undefined
    }
  }

  const federatedRead =
    hrcClient !== undefined && hrcOk ? await federatedSessionReadDeclared(hrcClient) : false
  const fullClient = isFullMobileClient({
    peer,
    authorization: request.headers.get('authorization'),
    store: deps.mobileAuthStore,
  })
  const capabilities = {
    sessions: hrcClient !== undefined,
    timeline: hrcClient !== undefined,
    dashboard: hrcClient !== undefined,
    diagnostics: hrcClient !== undefined,
    input: hrcClient !== undefined,
    ...(deps.mobileImageInputStore === undefined ? {} : { imageInput: true as const }),
    interrupt: hrcClient !== undefined,
    sessionRestartProvision: hrcOk,
    sessionResume: hrcOk && fullClient,
    readAloud: fullClient && (await readAloudInstalled()),
    pairing: true,
    federationDashboard:
      hrcClient?.listFederationPeerHealth !== undefined &&
      hrcClient.listFederatedRuntimes !== undefined,
    nodeHealth: hrcClient?.listFederationPeerHealth !== undefined,
    remoteRuntimeProjection: hrcClient?.listFederatedRuntimes !== undefined,
    federationSummary:
      hrcClient?.listFederationPeerHealth !== undefined &&
      hrcClient.listFederatedRuntimes !== undefined,
    nodeRuntimeProjection: hrcClient?.listFederatedRuntimes !== undefined,
    semanticDm: hrcClient !== undefined,
    remoteTimeline: federatedRead,
    remoteHistory: federatedRead,
    remoteLiteralInput: false,
    remoteInterrupt: false,
  }

  return json({
    ok: hrcClient !== undefined && hrcOk,
    gatewayId: MOBILE_GATEWAY_ID,
    apiVersion: API_VERSION,
    hrc: {
      ok: hrcOk,
      ...(hrcApiVersion !== undefined ? { apiVersion: hrcApiVersion } : {}),
      ...(hrcError !== undefined ? { error: hrcError } : {}),
      capabilities: {
        sessions: capabilities.sessions,
        events: capabilities.timeline || capabilities.diagnostics,
        dashboard: capabilities.dashboard,
        messages: capabilities.timeline,
        literalInput: capabilities.input,
        appOwnedSessions: false,
      },
    },
    capabilities,
    ...(capabilities.imageInput === true ? { imageInput: MOBILE_IMAGE_INPUT } : {}),
  })
}

export const handleMobileSessionsPage: RouteHandler = async ({ deps, url }) =>
  json(await loadMobileSessionPage(deps, url))

export const handleMobilePairing: RouteHandler = async () =>
  json({
    version: 1,
    gatewayId: MOBILE_GATEWAY_ID,
    displayName: MOBILE_DISPLAY_NAME,
    baseURL: DEFAULT_MOBILE_BASE_URL,
    capabilities: {
      sessions: true,
      timeline: true,
      dashboard: true,
      diagnostics: true,
      input: true,
      interrupt: true,
    },
  })

export async function openMobileWebSocket(ws: MobileWebSocket): Promise<void> {
  const { deps, url, kind, hostSessionId: pathHostSessionId } = ws.data
  const parsedURL = new URL(url)

  if (kind === 'widgets') {
    openMobileWidgetStreamWebSocket(ws, parsedURL)
    return
  }

  const hrcClient = requireHrcClient(deps)

  const remoteSource = isRemoteProjectionSource(parsedURL.searchParams.get('sourceKind'))
  const requestedSessionRef = parsedURL.searchParams.get('sessionRef')?.trim() || undefined
  if (
    remoteSource &&
    (kind === 'diagnostics' ||
      (kind === 'timeline' && !(await federatedSessionReadDeclared(hrcClient))))
  ) {
    sendMobileErrorEnvelope(ws, 'remote_control_unavailable', REMOTE_CONTROL_UNAVAILABLE_MESSAGE)
    ws.close(1008, 'remote control unavailable')
    return
  }
  if (remoteSource && kind === 'timeline' && requestedSessionRef === undefined) {
    // T-10418 §5.3: a remote timeline names its scope; the home is found by it.
    sendMobileErrorEnvelope(ws, 'session_ref_required', 'remote timeline requires sessionRef')
    ws.close(1008, 'sessionRef required')
    return
  }

  if (kind === 'messages') {
    await openMobileMessagesWebSocket(ws, parsedURL)
    return
  }

  if (kind === 'dashboard') {
    await openMobileDashboardWebSocket(ws, hrcClient, parsedURL, MOBILE_GATEWAY_ID)
    return
  }

  if (pathHostSessionId === undefined || pathHostSessionId.length === 0) {
    sendMobileErrorEnvelope(ws, 'invalid_path', 'hostSessionId path segment is required')
    ws.close(1008, 'missing hostSessionId')
    return
  }

  await openMobileSessionWebSocket(ws, hrcClient, parsedURL, pathHostSessionId, requestedSessionRef)
}

export function closeMobileWebSocket(ws: MobileWebSocket): void {
  abortMobileWebSocket(ws)
  closePluginSubscriptions(ws)
  closeWidgetSubscriptions(ws)
}

export function handleMobileWebSocketMessage(ws: MobileWebSocket, message: string | Buffer): void {
  if (ws.data.kind !== 'dashboard' && ws.data.kind !== 'widgets') return
  const text = typeof message === 'string' ? message : message.toString('utf8')
  try {
    const parsed = JSON.parse(text) as { type?: unknown; id?: unknown }
    // Plugin-page subscriptions multiplex on the dashboard socket (features/mobile-plugin-pages.md).
    if (ws.data.kind === 'dashboard' && handlePluginWebSocketFrame(ws, parsed)) return
    if (handleWidgetWebSocketFrame(ws, parsed)) return
    if (parsed.type === 'ping') {
      sendMobileJsonEnvelope(ws, {
        type: 'pong',
        ...(typeof parsed.id === 'string' ? { id: parsed.id } : {}),
        ts: new Date().toISOString(),
      })
    }
  } catch {
    if (text.trim() === 'ping') {
      sendMobileJsonEnvelope(ws, { type: 'pong', ts: new Date().toISOString() })
    }
  }
}
