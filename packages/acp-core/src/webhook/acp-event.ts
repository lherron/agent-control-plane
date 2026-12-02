/**
 * Normalized wrkq event for ACP lifecycle projections.
 */

import type { WrkqWebhookEvent, WrkqWebhookOrigin } from './wrkq-event.js'

export type AcpWebhookOrigin = {
  actor?: string | undefined
  kind?: 'human' | 'agent' | 'system' | undefined
  run_id?: string | null | undefined
  causation_ref?: string | undefined
  via?: string | undefined
  [key: string]: unknown
}

export type AcpWebhookSubject = {
  type: string
  id?: string | undefined
  [key: string]: unknown
}

export type AcpWebhookEvent = {
  schema_version: 1
  source: string
  event_id: string
  canonical_event_id: string
  event_seq: number
  event: string
  occurred_at?: string | undefined
  origin?: AcpWebhookOrigin | undefined
  subject?: AcpWebhookSubject | undefined
  payload: Readonly<Record<string, unknown>>
}

const SUPPORTED_SCHEMA_VERSION = 1

function actorKind(actor: string): 'human' | 'agent' | 'system' | undefined {
  const idx = actor.indexOf(':')
  const kind = idx === -1 ? actor : actor.slice(0, idx)
  return kind === 'human' || kind === 'agent' || kind === 'system' ? kind : undefined
}

export function canonicalAcpEventId(source: string, eventId: string): string {
  return `${source}:${eventId}`
}

export function adaptWrkqWebhookEvent(event: WrkqWebhookEvent): AcpWebhookEvent {
  const origin = adaptWrkqOrigin(event.origin)
  const subject =
    typeof event.ticket_id === 'string' || typeof event.kind === 'string'
      ? {
          type: typeof event.kind === 'string' && event.kind.length > 0 ? event.kind : 'task',
          ...(typeof event.ticket_id === 'string' ? { id: event.ticket_id } : {}),
        }
      : undefined
  return {
    schema_version: SUPPORTED_SCHEMA_VERSION,
    source: 'wrkq',
    event_id: event.event_id,
    canonical_event_id: canonicalAcpEventId('wrkq', event.event_id),
    event_seq: event.event_seq,
    event: event.event,
    ...(typeof event.occurred_at === 'string' ? { occurred_at: event.occurred_at } : {}),
    ...(origin !== undefined ? { origin } : {}),
    ...(subject !== undefined ? { subject } : {}),
    payload: event,
  }
}

function adaptWrkqOrigin(origin: WrkqWebhookOrigin | undefined): AcpWebhookOrigin | undefined {
  if (origin === undefined) {
    return undefined
  }
  return {
    ...origin,
    kind: actorKind(origin.actor),
  }
}
