import { writeLogLine } from 'acp-core'
import { adaptWrkqWebhookEvent, parseWrkqWebhookEvent } from 'acp-core'

import { badRequest } from '../http.js'
import { parseJsonBody } from '../parsers/body.js'
import { createWrkqEventEmitter } from './wrkq-event-emitter.js'

import type { RouteHandler } from '../routing/route-context.js'

/**
 * POST /v1/webhooks/wrkq — durable, idempotent ingest of wrkq v2 task events.
 *
 * Loopback-trusted (no auth). The wrkq sender is fire-and-forget, so the handler
 * validates the schema version + durable identity, adapts the payload into the
 * canonical ACP event model, and returns a fast 204.
 *
 * The lifecycle projection drives Discord work-activity cards. Invalid events
 * fail validation before the projection runs.
 */
export const handleWrkqWebhook: RouteHandler = async ({ request, deps }) => {
  const parsed = parseWrkqWebhookEvent(await parseJsonBody(request))
  if (!parsed.ok) {
    badRequest(parsed.error, { field: 'webhook' })
  }
  const event = adaptWrkqWebhookEvent(parsed.event)

  // Observe committed wrkq transitions without changing their outcome.
  createWrkqEventEmitter({
    systemEvents: deps.adminStore.systemEvents,
    onError: (err) => {
      writeLogLine({
        level: 'warn',
        component: 'webhooks-wrkq',
        event: 'wrkq.systemevent.emit_failed',
        data: { canonicalEventId: event.canonical_event_id, wrkqEvent: event.event },
        err,
      })
    },
  }).emit(event)

  return new Response(null, { status: 204 })
}
