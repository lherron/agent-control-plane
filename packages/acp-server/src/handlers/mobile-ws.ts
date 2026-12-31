/**
 * Shared mobile WebSocket transport/lifecycle helpers.
 *
 * Extracted from `./mobile.ts` and the Bun WS upgrade in `../cli.ts` so the
 * timeline and diagnostics handlers (and, later, the dashboard handler in
 * T-01507/P5) can share route parsing, cursor parsing, envelope sends, error
 * envelope emission, and AbortController cleanup without duplicating bugs.
 *
 * Session and event projection live in the mobile session and timeline modules.
 */
import { writeLogLine } from 'acp-core'
import type { AcpHrcClient, ResolvedAcpServerDeps } from '../deps.js'

export type MobileRouteKind = 'timeline' | 'diagnostics' | 'dashboard' | 'messages' | 'widgets'

/**
 * Canonical mobile WebSocket paths. `dashboard` is the static system-wide
 * surface (no session in the path). `timeline` and `diagnostics` are templates
 * scoped to a single `:hostSessionId` (the path-derived host session id is the
 * only authority — query-string sessionRef/hostSessionId are ignored for
 * routing purposes after T-01508).
 */
export const MOBILE_WS_PATHS = {
  dashboard: '/v1/mobile/dashboard',
  federationDashboard: '/v2/mobile/dashboard',
  messages: '/v1/mobile/messages/watch',
  widgetsStream: '/v1/mobile/widgets/stream',
  timelineTemplate: '/v1/mobile/sessions/:hostSessionId/timeline',
  diagnosticsTemplate: '/v1/mobile/sessions/:hostSessionId/diagnostics',
} as const

export type MobileRouteMatch = {
  kind: MobileRouteKind
  version?: 1 | 2 | undefined
  /** Only present for session-scoped routes (timeline, diagnostics). */
  hostSessionId?: string | undefined
  /** The registered path or template that matched, for the request log. */
  route: string
}

export type MobileWebSocketData = {
  deps: ResolvedAcpServerDeps
  url: string
  kind: MobileRouteKind
  version: 1 | 2
  /**
   * Path-derived host session id for session-scoped routes. Undefined for the
   * dashboard route.
   */
  hostSessionId?: string | undefined
  abortController: AbortController
  /** Request log hook: the first complete timeline snapshot reached the socket. */
  onTimelineReady?: (() => void) | undefined
}

export type MobileWebSocketLike = {
  data: MobileWebSocketData
  send(message: string): number | undefined
  close(code?: number, reason?: string): void
}

const SESSION_SCOPED_PATTERN = /^\/v1\/mobile\/sessions\/([^/]+)\/(timeline|diagnostics)$/

/**
 * Parses the path of an incoming WebSocket upgrade request to a mobile route
 * match (kind + optional hostSessionId), or `undefined` when the path is not a
 * recognized mobile WS endpoint.
 */
export function parseMobileRouteKind(pathname: string): MobileRouteMatch | undefined {
  if (pathname === MOBILE_WS_PATHS.dashboard) {
    return { kind: 'dashboard', route: MOBILE_WS_PATHS.dashboard }
  }
  if (pathname === MOBILE_WS_PATHS.federationDashboard) {
    return { kind: 'dashboard', version: 2, route: MOBILE_WS_PATHS.federationDashboard }
  }
  if (pathname === MOBILE_WS_PATHS.messages) {
    return { kind: 'messages', route: MOBILE_WS_PATHS.messages }
  }
  if (pathname === MOBILE_WS_PATHS.widgetsStream) {
    return { kind: 'widgets', route: MOBILE_WS_PATHS.widgetsStream }
  }
  const match = SESSION_SCOPED_PATTERN.exec(pathname)
  if (match !== null) {
    const hostSessionId = decodeURIComponent(match[1] as string)
    if (hostSessionId.length === 0) return undefined
    const kind = match[2] as MobileRouteKind
    const route =
      kind === 'timeline' ? MOBILE_WS_PATHS.timelineTemplate : MOBILE_WS_PATHS.diagnosticsTemplate
    return { kind, hostSessionId, route }
  }
  return undefined
}

/**
 * Builds the `data` payload attached to a Bun WebSocket upgrade for a mobile
 * route. The returned object is intentionally shaped to match
 * `MobileWebSocketData` so handlers can read it directly off `ws.data`.
 */
export function buildMobileUpgradeData(
  deps: ResolvedAcpServerDeps,
  url: string,
  match: MobileRouteMatch
): MobileWebSocketData {
  return {
    deps,
    url,
    kind: match.kind,
    version: match.version ?? 1,
    ...(match.hostSessionId !== undefined ? { hostSessionId: match.hostSessionId } : {}),
    abortController: new AbortController(),
  }
}

/**
 * Parses the HRC event watch cursor from a mobile WebSocket request URL.
 *
 * Preserves the historical behavior of the per-handler parser:
 *   - `fromHrcSeq` is clamped to `>= 1` and defaults to 1 when missing/NaN.
 *   - `follow` is `true` only when the literal string `'true'` is supplied.
 *   - `hostSessionId` is forwarded when the param is present (even empty).
 *   - `generation` is forwarded only when the value parses as a finite number.
 *
 * Returns a shape compatible with `AcpHrcClient.watch`'s first argument so
 * callers can spread it directly.
 */
export function parseMobileEventCursor(url: URL): Parameters<AcpHrcClient['watch']>[0] {
  const fromSeq = Number.parseInt(url.searchParams.get('fromHrcSeq') ?? '1', 10)
  const generation = Number.parseInt(url.searchParams.get('generation') ?? '', 10)
  return {
    fromSeq: Number.isFinite(fromSeq) ? Math.max(1, fromSeq) : 1,
    follow: url.searchParams.get('follow') === 'true',
    ...(url.searchParams.get('hostSessionId') !== null
      ? { hostSessionId: url.searchParams.get('hostSessionId') ?? undefined }
      : {}),
    ...(Number.isFinite(generation) ? { generation } : {}),
  }
}

/**
 * Parses the optional `fromMessageSeq` query param to a raw `parseInt` result.
 * Returns `NaN` when the param is present but unparseable; defaults to `0`
 * only when the param is absent. Callers should use `Number.isFinite()` to
 * gate spreading the value into downstream filter options, matching the
 * historical pattern in `openMobileWebSocket`.
 */
export function parseMobileMessageCursor(url: URL): number {
  return Number.parseInt(url.searchParams.get('fromMessageSeq') ?? '0', 10)
}

/** Parses the `raw=true` query flag using the historical strict-string check. */
export function parseMobileRawFlag(url: URL): boolean {
  return url.searchParams.get('raw') === 'true'
}

/**
 * JSON-encodes `message` and pushes it through the socket. Catches synchronous
 * send failures (e.g. socket already closed) and logs them so a single bad
 * frame can't kill the streaming loop. Returns `true` on success.
 */
export function sendMobileJsonEnvelope(
  ws: Pick<MobileWebSocketLike, 'send'>,
  message: unknown
): boolean {
  try {
    ws.send(JSON.stringify(message))
    return true
  } catch (error) {
    writeLogLine({ level: 'warn', component: 'mobile', event: 'mobile.ws.send_failed', err: error })
    return false
  }
}

export type MobileErrorEnvelope = {
  type: 'error'
  code: string
  message: string
}

/** Constructs the canonical mobile WS error envelope (no side effects). */
export function buildMobileErrorEnvelope(code: string, message: string): MobileErrorEnvelope {
  return { type: 'error', code, message }
}

/**
 * Convenience wrapper that builds and sends a typed error envelope through
 * {@link sendMobileJsonEnvelope}. Returns `true` on success.
 */
export function sendMobileErrorEnvelope(
  ws: Pick<MobileWebSocketLike, 'send'>,
  code: string,
  message: string
): boolean {
  return sendMobileJsonEnvelope(ws, buildMobileErrorEnvelope(code, message))
}

/**
 * Aborts the WebSocket's AbortController if it has one. Swallows errors so a
 * close handler firing after the controller has been disposed cannot throw.
 */
export function abortMobileWebSocket(ws: Pick<MobileWebSocketLike, 'data'>): void {
  try {
    ws.data.abortController.abort()
  } catch {
    // The socket is already closing; abort errors are expected during teardown.
  }
}

const MOBILE_SESSION_DETAILS_QUERY_PARAM = 'sessionDetails'

export function parseMobileSessionDetailsFlag(url: URL): boolean {
  return (
    parseMobileRawFlag(url) || url.searchParams.get(MOBILE_SESSION_DETAILS_QUERY_PARAM) === 'true'
  )
}
