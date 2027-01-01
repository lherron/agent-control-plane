import { describe, expect, test } from 'bun:test'

import { runDeliveryCommand } from '../../src/commands/delivery.js'
import { createFetchQueue } from '../cli-test-helpers.js'

describe('coordination and observability CLI commands', () => {
  test('delivery commands hit the expected routes', async () => {
    const queue = createFetchQueue([
      {
        body: { deliveries: [{ deliveryRequestId: 'dr_123' }], nextCursor: null },
        assert(request) {
          expect(new URL(request.url).pathname).toBe('/v1/gateway/deliveries')
          expect(new URL(request.url).searchParams.get('status')).toBe('failed')
        },
      },
      {
        body: { delivery: { deliveryRequestId: 'dr_123' } },
        assert(request) {
          expect(new URL(request.url).pathname).toBe('/v1/gateway/deliveries/dr_123/requeue')
        },
      },
    ])

    const failedOutput = await runDeliveryCommand(['list-failed'], { fetchImpl: queue.fetchImpl })
    expect(failedOutput).toMatchObject({ body: { deliveries: [{ deliveryRequestId: 'dr_123' }] } })

    const retryOutput = await runDeliveryCommand(
      ['retry', '--delivery', 'dr_123', '--requeued-by', 'larry'],
      { fetchImpl: queue.fetchImpl }
    )
    expect(retryOutput).toMatchObject({ body: { delivery: { deliveryRequestId: 'dr_123' } } })
  })
})
