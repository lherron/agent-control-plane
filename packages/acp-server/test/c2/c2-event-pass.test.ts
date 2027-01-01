/**
 * A committed card row starts a read now, at most one per min(pollMs, 2 s) with a trailing
 * one; the poll timer is only the fallback (T-12421).
 */
import { expect, test } from 'bun:test'
import { C2_DEFAULTS } from '../../src/c2/config.js'

import { type C2Acp, SNAPSHOT, type Snapshot, reask, snapshotEntry, withC2Acp } from './c2-acp.js'

/** Booting reads once, and connecting starts a read and a trailing one. Wait both windows out. */
async function warm(acp: C2Acp) {
  await Bun.sleep(4_300)
  return (await snapshotEntry(acp)).snapshot
}

test('a change reaches the snapshot without waiting for a slow poll', async () => {
  await withC2Acp(
    async (acp) => {
      const before = await warm(acp)
      const started = Date.now()
      const pending = acp.getJson<Snapshot>(`${SNAPSHOT}?after=${before.revision}&waitMs=8000`)
      reask(acp.kernel, 'Evented?')
      expect((await pending).body.entries[0]?.rows[0]?.ask).toBe('Evented?')
      // The fallback poll is 10 s; the event read lands in well under one.
      expect(Date.now() - started).toBeLessThan(1000)
    },
    { config: { pollMs: 10_000 } }
  )
}, 30_000)

test('a burst is a few reads, and the last change of it is seen', async () => {
  await withC2Acp(
    async (acp) => {
      await warm(acp)
      const before = acp.kernel.reads.views
      for (let i = 0; i < 20; i += 1) {
        reask(acp.kernel, `burst ${i}`)
        await Bun.sleep(20)
      }
      // ~400 ms of changes inside one 2 s window: one leading read, one trailing.
      await Bun.sleep(2500)
      const reads = acp.kernel.reads.views - before
      expect(reads).toBeGreaterThanOrEqual(1)
      expect(reads).toBeLessThanOrEqual(3)
      expect((await snapshotEntry(acp)).entry.rows[0]?.ask).toBe('burst 19')
    },
    { config: { pollMs: 30_000 } }
  )
}, 30_000)

test('production fallback is 30 s', () => {
  expect(C2_DEFAULTS.pollMs).toBe(30_000)
})
