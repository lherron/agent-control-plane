import type { Actor } from 'acp-core'

import type { ResolvedAcpServerDeps } from '../deps.js'
import type { MobileAuthStore } from '../mobile-auth/store.js'
import type { RequestPeer } from './peer.js'

export type RouteParams = Record<string, string>

export type RouteContext<Deps = ResolvedAcpServerDeps> = {
  request: Request
  url: URL
  params: RouteParams
  deps: Deps
  actor?: Actor | undefined
  /**
   * Socket peer for this request, when the listener threaded it through.
   * Undefined means "not observable" — gates that depend on it must fail closed.
   */
  peer?: RequestPeer | undefined
  listenerHost?: string | undefined
  /** Attribution from the shared mobile gate, including tokenless loopback. */
  mobileDeviceId?: string | undefined
  /** Tag from the authenticated device record. */
  mobileDeviceTag?: string | undefined
  /** Switch the listener to the discard timeout when an upload is rejected mid-read. */
  onDiscardRequestBody?: (() => void) | undefined
  /** End a failed streaming hop without completing the HTTP response framing. */
  abortResponseStream?: (() => void) | undefined
  /** Add route-specific fields to this request's `http.request` line (never payloads). */
  logFields?: ((fields: RequestLogFields) => void) | undefined
}

export type RequestLogFields = Record<string, string | number | boolean>

export type RouteHandler<Deps = ResolvedAcpServerDeps> = (
  context: RouteContext<Deps>
) => Response | Promise<Response>

export type MobileAuthHandler = RouteHandler<{ mobileAuthStore: MobileAuthStore }>
