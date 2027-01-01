import { parseWrkqWebhookEvent } from 'acp-core'

import { badRequest } from '../http.js'
import { parseJsonBody } from '../parsers/body.js'

import type { RouteHandler } from '../routing/route-context.js'

/**
 * POST /v1/webhooks/wrkq accepts wrkq's task events and does nothing with them.
 * Discord's work cards follow the kernel's task event stream. The route stays until
 * wrkq's subscription is removed, so wrkq's calls don't fail meanwhile.
 */
export const handleWrkqWebhook: RouteHandler = async ({ request }) => {
  const parsed = parseWrkqWebhookEvent(await parseJsonBody(request))
  if (!parsed.ok) {
    badRequest(parsed.error, { field: 'webhook' })
  }
  return new Response(null, { status: 204 })
}
