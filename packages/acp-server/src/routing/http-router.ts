import { APP_DESIGN_ROOT } from '../app-design-paths.js'
import { APP_FEEDBACK_ROOT } from '../app-feedback-paths.js'
import { errorResponse } from '../http.js'
import { MOBILE_API_ROOT, discardUnreadRequestBody } from '../mobile-apis.js'
import { authorizeMobileRequest, mobileAuthRefusalResponse } from '../mobile-auth/gate.js'
import type { MobileAuthStore } from '../mobile-auth/store.js'
import { UNMATCHED_ROUTE } from '../request-log.js'
import type { RequestPeer } from './peer.js'
import type { RouteContext, RouteHandler, RouteParams } from './route-context.js'

export type AcpServerHandlerOptions = {
  /**
   * Socket peer for this request (`server.requestIP(request)` under Bun.serve).
   * Omit only when the caller genuinely cannot observe it — peer-gated routes
   * fail closed rather than assuming local.
   */
  peer?: RequestPeer | undefined
  listenerHost?: string | undefined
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

export type MatchedRoute<Deps> = {
  template: string
  handler: RouteHandler<Deps>
  params: RouteParams
}

function routeNotFound(): Response {
  return Response.json(
    { error: { code: 'not_found', message: 'route not found' } },
    { status: 404 }
  )
}

export function createHttpRouter<Deps extends { mobileAuthStore: MobileAuthStore }>(
  deps: Deps,
  matchRoute: (method: string, pathname: string) => MatchedRoute<Deps> | undefined,
  { mountedRoutesOnly = false }: { mountedRoutesOnly?: boolean } = {}
): AcpServer {
  return {
    routeTemplate(method: string, pathname: string): string {
      return matchRoute(method, pathname)?.template ?? UNMATCHED_ROUTE
    },

    async handler(request: Request, options?: AcpServerHandlerOptions): Promise<Response> {
      const peer = options?.peer
      let drainOnRefusal = mountedRoutesOnly
      const finish = (response: Response): Response | Promise<Response> => {
        if (drainOnRefusal && response.status >= 400) {
          return discardUnreadRequestBody(request, options?.onDiscardRequestBody).then(
            () => response
          )
        }
        return response
      }
      try {
        const url = new URL(request.url)
        const pathname = url.pathname
        drainOnRefusal ||=
          pathname.startsWith(APP_DESIGN_ROOT) ||
          pathname.startsWith(MOBILE_API_ROOT) ||
          pathname.startsWith(APP_FEEDBACK_ROOT)
        const matched = matchRoute(request.method, pathname)
        options?.onRoute?.(matched?.template ?? UNMATCHED_ROUTE)

        // Single enforcement point for the mobile surface: one decision function,
        // shared with the WS upgrade path in `acp-listener.ts`, ahead of the
        // route handlers so no handler carries auth code of its own.
        if ((mountedRoutesOnly || pathname.startsWith(APP_DESIGN_ROOT)) && matched === undefined)
          return finish(routeNotFound())
        const mobileAuth = authorizeMobileRequest({
          method: request.method,
          pathname,
          peer,
          authorization: request.headers.get('authorization'),
          store: deps.mobileAuthStore,
        })
        if (mobileAuth.kind !== 'allow') {
          if (mobileAuth.kind === 'scope_denied' && !drainOnRefusal) {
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
              deps,
              peer,
              listenerHost: options?.listenerHost,
              mobileDeviceId: mobileAuth.deviceId,
              mobileDeviceTag: mobileAuth.deviceTag,
              onDiscardRequestBody: options?.onDiscardRequestBody,
              abortResponseStream: options?.abortResponseStream,
              logFields: options?.logFields,
            })
          )
        }

        return finish(routeNotFound())
      } catch (error) {
        return finish(errorResponse(error))
      }
    },
  }
}
