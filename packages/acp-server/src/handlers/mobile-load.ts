import { availableParallelism, loadavg } from 'node:os'

import type { RouteHandler } from '../routing/route-context.js'

/** The 1, 5 and 15 minute load averages of the machine running ACP, for the app's menu. */
export const handleMobileLoad: RouteHandler = () =>
  Response.json(
    { averages: loadavg(), cores: availableParallelism() },
    { headers: { 'Cache-Control': 'no-store' } }
  )
