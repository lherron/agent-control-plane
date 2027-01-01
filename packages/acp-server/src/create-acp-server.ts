import { ensureC2Service } from './c2/card-actions.js'
import { existingC2Service, stopC2Service } from './c2/cards.js'
import { startThreadCloseRecovery } from './c2/thread-close.js'
import { type AcpServerDeps, resolveAcpServerDeps } from './deps.js'
import { startInputExpiry } from './input-admission/expire-queued-input.js'
import { buildExactRouteHandlers, exactRouteKey } from './routing/exact-routes.js'
import { type AcpServer, type MatchedRoute, createHttpRouter } from './routing/http-router.js'
import { buildParamRoutes, matchParamRoute } from './routing/param-routes.js'

export type { AcpServer, AcpServerHandlerOptions } from './routing/http-router.js'

export function createAcpServer(deps: AcpServerDeps): AcpServer {
  const resolvedDeps = resolveAcpServerDeps(deps)
  const exactRouteHandlers = buildExactRouteHandlers(resolvedDeps)
  const paramRoutes = buildParamRoutes()
  // T-12207: the C2 cards service is always on wherever C2 config and HRC exist.
  ensureC2Service(resolvedDeps)
  const stopExpiry = startInputExpiry(resolvedDeps)
  const stopCloseRecovery = startThreadCloseRecovery(resolvedDeps)

  function matchRoute(method: string, pathname: string): MatchedRoute | undefined {
    const exactRouteHandler = exactRouteHandlers[exactRouteKey(method, pathname)]
    if (exactRouteHandler !== undefined) {
      return { template: pathname, handler: exactRouteHandler, params: {} }
    }
    return matchParamRoute(paramRoutes, method, pathname)
  }

  let closing: Promise<void> | undefined
  async function close() {
    await existingC2Service(resolvedDeps)?.drain()
    stopExpiry()
    stopCloseRecovery()
    stopC2Service(resolvedDeps)
  }
  return {
    ...createHttpRouter(resolvedDeps, matchRoute),
    close() {
      closing ??= close()
      return closing
    },
  }
}
