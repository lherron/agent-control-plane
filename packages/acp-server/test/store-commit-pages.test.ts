import { expect, test } from 'bun:test'
import { StoreCommitBus } from '../src/store-commit-bus.js'
import { withWiredServer } from './fixtures/wired-server.js'

test('delivery timeout reads once; a commit wakes and re-reads once', async () => {
  const bus = new StoreCommitBus()
  await withWiredServer(
    async (fixture) => {
      const original = fixture.interfaceStore.deliveries.listQueuedForGateway.bind(
        fixture.interfaceStore.deliveries
      )
      let reads = 0
      fixture.interfaceStore.deliveries.listQueuedForGateway = (id) => {
        reads++
        return original(id)
      }
      let start = performance.now()
      const response = await fixture.request({
        method: 'GET',
        path: '/v1/gateway/discord/deliveries/stream?waitMs=40',
      })
      expect(response.status).toBe(200)
      expect(performance.now() - start).toBeGreaterThanOrEqual(30)
      expect(reads).toBe(1)
      reads = 0
      start = performance.now()
      const waiting = fixture.request({
        method: 'GET',
        path: '/v1/gateway/discord/deliveries/stream?waitMs=60000',
      })
      await Bun.sleep(10)
      bus.notify('deliveries')
      await waiting
      expect(performance.now() - start).toBeLessThan(100)
      expect(reads).toBe(2)
    },
    { commitBus: bus }
  )
})

test('waitMs rejects values outside the integer range', async () => {
  await withWiredServer(
    async (fixture) => {
      for (const value of ['60001', '-1', 'abc', '0.5']) {
        const response = await fixture.request({
          method: 'GET',
          path: `/v1/gateway/discord/deliveries/stream?waitMs=${value}`,
        })
        expect(response.status).toBe(400)
      }
    },
    { commitBus: new StoreCommitBus() }
  )
})
