import type { ActorAndAuthzSpec } from '../middleware/actor-and-authz.js'

function readBodyString(body: unknown, field: string): string | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return undefined
  }

  const value = (body as Record<string, unknown>)[field]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

export const mutatingRouteSpecs: Record<string, ActorAndAuthzSpec> = {
  'POST /v1/interface/bindings': {
    operation: 'interface.bindings.create',
    resource: ({ body }) => ({ kind: 'binding', id: readBodyString(body, 'bindingId') }),
  },
  'POST /v1/interface/messages': {
    operation: 'interface.messages.create',
    resource: { kind: 'interface-message' },
  },
  'POST /v1/gateway/deliveries/:deliveryRequestId/ack': {
    operation: 'gateway.deliveries.ack',
    resource: ({ params }) => ({ kind: 'delivery-request', id: params['deliveryRequestId'] }),
  },
  'POST /v1/gateway/deliveries/:deliveryRequestId/fail': {
    operation: 'gateway.deliveries.fail',
    resource: ({ params }) => ({ kind: 'delivery-request', id: params['deliveryRequestId'] }),
  },
  'POST /v1/gateway/deliveries/:deliveryRequestId/requeue': {
    operation: 'gateway.deliveries.requeue',
    resource: ({ params }) => ({ kind: 'delivery-request', id: params['deliveryRequestId'] }),
  },
} as const
