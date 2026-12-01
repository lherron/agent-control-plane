import { ensureC2Service, stopC2Service } from './c2/controller-host.js'
import { startThreadSweep } from './c2/thread-sweep.js'
import { type AcpServerDeps, resolveAcpServerDeps } from './deps.js'
import { errorResponse } from './http.js'
import { MOBILE_API_ROOT, discardUnreadRequestBody } from './mobile-apis.js'
import { authorizeMobileRequest, mobileAuthRefusalResponse } from './mobile-auth/gate.js'
import { UNMATCHED_ROUTE } from './request-log.js'
import { buildExactRouteHandlers, exactRouteKey } from './routing/exact-routes.js'
import { buildParamRoutes, matchParamRoute } from './routing/param-routes.js'

import type { RequestPeer } from './routing/peer.js'
import type { RouteContext, RouteHandler, RouteParams } from './routing/route-context.js'

export type AcpServerHandlerOptions = {
  /**
   * Socket peer for this request (`server.requestIP(request)` under Bun.serve).
   * Omit only when the caller genuinely cannot observe it — peer-gated routes
   * fail closed rather than assuming local.
   */
  peer?: RequestPeer | undefined
  /**
   * Told the registered template of the route that matched (exact path or
   * param pattern), or `unmatched`, before the handler runs. The request log's
   * `route` field comes from here.
   */
  onRoute?: ((route: string) => void) | undefined
  /** Let the listener bound the idle time of a discarded upload. */
  onDiscardRequestBody?: (() => void) | undefined
  /** Abort an incomplete streamed response at the listener. */
  abortResponseStream?: (() => void) | undefined
  /** Route-specific fields for the request log line. */
  logFields?: RouteContext['logFields']
}

export interface AcpServer {
  handler(request: Request, options?: AcpServerHandlerOptions): Promise<Response>
  /** The template `method pathname` would route to, without running it. */
  routeTemplate(method: string, pathname: string): string
  /** Stop instance-owned background work (the C2 controller host). */
  close?(): Promise<void>
}

type MatchedRoute = { template: string; handler: RouteHandler; params: RouteParams }

export function createAcpServer(deps: AcpServerDeps): AcpServer {
  const resolvedDeps = resolveAcpServerDeps(deps)
  const exactRouteHandlers = buildExactRouteHandlers(resolvedDeps)
  const paramRoutes = buildParamRoutes()
  // T-12207: the C2 controller is always on wherever C2 config and HRC exist.
  ensureC2Service(resolvedDeps)
  const stopThreadSweep = startThreadSweep(resolvedDeps)

  function matchRoute(method: string, pathname: string): MatchedRoute | undefined {
    const exactRouteHandler = exactRouteHandlers[exactRouteKey(method, pathname)]
    if (exactRouteHandler !== undefined) {
      return { template: pathname, handler: exactRouteHandler, params: {} }
    }
    return matchParamRoute(paramRoutes, method, pathname)
  }

  return {
    async close(): Promise<void> {
      stopThreadSweep()
      stopC2Service(resolvedDeps)
    },
    routeTemplate(method: string, pathname: string): string {
      return matchRoute(method, pathname)?.template ?? UNMATCHED_ROUTE
    },

    async handler(request: Request, options?: AcpServerHandlerOptions): Promise<Response> {
      const peer = options?.peer
      let mobileApi = false
      const finish = (response: Response): Response | Promise<Response> => {
        if (mobileApi && response.status >= 400) {
          return discardUnreadRequestBody(request, options?.onDiscardRequestBody).then(
            () => response
          )
        }
        return response
      }
      try {
        const url = new URL(request.url)
        const pathname = url.pathname
        mobileApi = pathname.startsWith(MOBILE_API_ROOT)
        const matched = matchRoute(request.method, pathname)
        options?.onRoute?.(matched?.template ?? UNMATCHED_ROUTE)

        // Single enforcement point for the mobile surface (spec §3): one decision
        // function, shared with the WS upgrade path in `cli.ts`, ahead of the
        // route handlers so no handler carries auth code of its own.
        const mobileAuth = authorizeMobileRequest({
          pathname,
          peer,
          authorization: request.headers.get('authorization'),
          store: resolvedDeps.mobileAuthStore,
        })
        if (mobileAuth.kind !== 'allow') {
          if (mobileAuth.kind === 'scope_denied' && !mobileApi) {
            await discardUnreadRequestBody(request, options?.onDiscardRequestBody)
          }
          return finish(mobileAuthRefusalResponse(mobileAuth.kind))
        }

        if (matched !== undefined) {
          return finish(
            await matched.handler({
              request,
              url,
              params: matched.params,
              deps: resolvedDeps,
              peer,
              mobileDeviceId: mobileAuth.deviceId,
              onDiscardRequestBody: options?.onDiscardRequestBody,
              abortResponseStream: options?.abortResponseStream,
              logFields: options?.logFields,
            })
          )
        }

        return finish(
          Response.json(
            {
              error: {
                code: 'not_found',
                message: 'route not found',
              },
            },
            { status: 404 }
          )
        )
      } catch (error) {
        return finish(errorResponse(error))
      }
    },
  }
}
