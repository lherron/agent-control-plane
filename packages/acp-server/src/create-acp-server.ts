import { stopC2Service } from './c2/cards.js'
import { ensureC2Service } from './c2/controller-host.js'
import { startThreadSweep } from './c2/thread-sweep.js'
import { type AcpServerDeps, type ResolvedAcpServerDeps, resolveAcpServerDeps } from './deps.js'
import { startInputExpiry } from './input-admission/expire-queued-input.js'
import { buildExactRouteHandlers, exactRouteKey } from './routing/exact-routes.js'
import { type AcpServer, type MatchedRoute, createHttpRouter } from './routing/http-router.js'
import { buildParamRoutes, matchParamRoute } from './routing/param-routes.js'

export type { AcpServer, AcpServerHandlerOptions } from './routing/http-router.js'

export function createAcpServer(deps: AcpServerDeps): AcpServer {
  const resolvedDeps = resolveAcpServerDeps(deps)
  const exactRouteHandlers = buildExactRouteHandlers(resolvedDeps)
  const paramRoutes = buildParamRoutes()
  // T-12207: the C2 controller is always on wherever C2 config and HRC exist.
  ensureC2Service(resolvedDeps)
  const stopExpiry = startInputExpiry(resolvedDeps)
  const stopThreadSweep = startThreadSweep(resolvedDeps)

  function matchRoute(
    method: string,
    pathname: string
  ): MatchedRoute<ResolvedAcpServerDeps> | undefined {
    const exactRouteHandler = exactRouteHandlers[exactRouteKey(method, pathname)]
    if (exactRouteHandler !== undefined) {
      return { template: pathname, handler: exactRouteHandler, params: {} }
    }
    return matchParamRoute(paramRoutes, method, pathname)
  }

  return {
    ...createHttpRouter(resolvedDeps, matchRoute),
    async close(): Promise<void> {
      stopExpiry()
      stopThreadSweep()
      stopC2Service(resolvedDeps)
    },
  }
}
