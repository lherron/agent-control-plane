/**
 * A phone GET never waits on the kernel once a snapshot exists (T-12227). With a slow
 * kernel it serves the warm one; only a cold start waits for the first read.
 */
import { expect, test } from 'bun:test'

import { SNAPSHOT, type Snapshot, reask, snapshotEntry, withC2Acp } from './c2-acp.js'

const SLOW_READ_MS = 1500

test('on a slow kernel, 20 concurrent GETs return from cache and start no read of their own', async () => {
  await withC2Acp(async (acp) => {
    const { snapshot } = await snapshotEntry(acp)
    acp.kernel.reads.delayMs = SLOW_READ_MS
    // Let a slow background read get going.
    await Bun.sleep(200)
    const before = acp.kernel.reads.views
    const timed = await Promise.all(
      Array.from({ length: 20 }, async () => {
        const started = performance.now()
        const result = await acp.getJson<Snapshot>(SNAPSHOT)
        return { ...result, ms: performance.now() - started }
      })
    )
    for (const { status, body, ms } of timed) {
      expect(status).toBe(200)
      expect(ms).toBeLessThan(200)
      expect(body.revision).toBe(snapshot.revision)
      expect(body.home).toMatchObject({ reachable: true, stale: false })
    }
    expect(acp.kernel.reads.views - before).toBeLessThanOrEqual(1)
  })
}, 30_000)

test('on a slow kernel, a change wakes a long poll and then serves from cache', async () => {
  await withC2Acp(async (acp) => {
    const { snapshot } = await snapshotEntry(acp)
    acp.kernel.reads.delayMs = SLOW_READ_MS
    const started = Date.now()
    const pending = acp.getJson<Snapshot>(`${SNAPSHOT}?after=${snapshot.revision}&waitMs=20000`)
    reask(acp.kernel, 'Ship it under load?')
    const { status, body } = await pending
    expect(status).toBe(200)
    expect(body.entries[0]?.rows[0]?.ask).toBe('Ship it under load?')
    // Within a couple of slow reads, not the long poll's deadline.
    expect(Date.now() - started).toBeLessThan(12_000)
    const again = performance.now()
    const after = await acp.getJson<Snapshot>(SNAPSHOT)
    expect(performance.now() - again).toBeLessThan(200)
    expect(after.body.revision).toBe(body.revision)
  })
}, 30_000)

test('a cold start on a slow kernel waits for the first read', async () => {
  await withC2Acp(
    async (acp) => {
      const { snapshot } = await snapshotEntry(acp)
      expect(snapshot.home).toMatchObject({ reachable: true, stale: false })
      expect(acp.kernel.reads.views).toBe(1)
    },
    {
      beforeBoot: ({ reads }) => {
        reads.delayMs = 300
      },
    }
  )
})
