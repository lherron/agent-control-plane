import { describe, expect, test } from 'bun:test'

import { startMobileTimelineCleanup } from '../src/mobile-timeline-cleanup.js'
import {
  IDENTITY,
  type ProjectorFixture,
  event,
  walkOlder,
  withProjector,
} from './fixtures/mobile-timeline-projector.js'

function fill(fx: ProjectorFixture, count: number): string[] {
  for (let seq = 1; seq <= count; seq += 1) {
    const ts = new Date(Date.UTC(2026, 7, 30, 1, 0, seq)).toISOString()
    fx.events.push(event(seq, `assistant ${seq}`, ts))
  }
  return fx.events.map((item) => `hrc:${item.hrcSeq}`)
}

function epochs(fx: ProjectorFixture) {
  return fx.state.sqlite
    .prepare(
      `SELECT projection_epoch AS epoch, active, contract_version AS version,
              (SELECT COUNT(*) FROM mobile_timeline_atoms a
                WHERE a.projection_epoch = e.projection_epoch) AS atoms
         FROM mobile_timeline_projection_epochs e ORDER BY e.rowid`
    )
    .all() as Array<{ epoch: string; active: number; version: number; atoms: number }>
}

function age(fx: ProjectorFixture, epoch: string): void {
  fx.state.sqlite
    .prepare(
      'UPDATE mobile_timeline_projection_epochs SET contract_version = 4 WHERE projection_epoch = ?'
    )
    .run(epoch)
}

describe('mobile timeline cleanup', () => {
  test('deletes replaced and discarded timelines and leaves an openable one whole', () =>
    withProjector(async (fx) => {
      const all = fill(fx, 9)
      const replaced = await fx.projector.open(IDENTITY, { target: 9 })
      fx.replaceHrc()
      const current = await fx.projector.open(IDENTITY, { target: 3 })
      const other = { ...IDENTITY, hostSessionId: 'hsid-old-format' }
      const discarded = await fx.projector.open(other, { target: 3 })
      age(fx, discarded.projectionEpoch)

      const cleanup = startMobileTimelineCleanup(fx.state.mobileTimeline, {
        batchRows: 2,
        pauseMs: 0,
      })
      await cleanup.firstSweep
      await cleanup.stop()

      expect(epochs(fx).map((row) => row.epoch)).toEqual([current.projectionEpoch])
      expect(replaced.projectionEpoch).not.toBe(current.projectionEpoch)
      expect(await walkOlder(fx, current, 2)).toEqual(all)
    }))

  test('a session opened and paged while its replaced timeline is deleted keeps every row once', () =>
    withProjector(async (fx) => {
      const all = fill(fx, 40)
      const old = await fx.projector.open(IDENTITY, { target: 40 })
      age(fx, old.projectionEpoch)

      // The open reads the old epoch, then waits on HRC while the cleanup retires and deletes it.
      const opening = fx.projector.open(IDENTITY, { target: 5 })
      const cleanup = startMobileTimelineCleanup(fx.state.mobileTimeline, {
        batchRows: 1,
        pauseMs: 0,
      })
      const page = await opening
      expect(epochs(fx).find((row) => row.epoch === old.projectionEpoch)?.atoms).toBeGreaterThan(0)
      expect(await walkOlder(fx, page, 3)).toEqual(all)
      await cleanup.firstSweep
      await cleanup.stop()

      const left = epochs(fx)
      expect(left.map((row) => [row.epoch, row.active, row.atoms])).toEqual([
        [page.projectionEpoch, 1, 40],
      ])
      const again = await fx.projector.open(IDENTITY, { target: 5 })
      expect(again.projectionEpoch).toBe(page.projectionEpoch)
      expect(await walkOlder(fx, again, 3)).toEqual(all)
    }))

  test('a batch stops at the byte ceiling but always takes one row', () =>
    withProjector(async (fx) => {
      for (let seq = 1; seq <= 4; seq += 1) {
        fx.events.push(event(seq, 'x'.repeat(5_000), `2026-08-30T01:00:0${seq}.000Z`))
      }
      const old = await fx.projector.open(IDENTITY, { target: 4 })
      age(fx, old.projectionEpoch)
      const take = (maxBytes: number) =>
        fx.state.mobileTimeline.deleteUnopenable(old.projectionEpoch, { maxRows: 10, maxBytes })
      expect(take(100)).toEqual({ rows: 1, finished: false })
      expect(take(11_000)).toEqual({ rows: 2, finished: false })
      expect(take(11_000)).toEqual({ rows: 1, finished: true })
      expect(epochs(fx)).toEqual([])
    }))

  test('never deletes from an openable epoch, even when asked by name', () =>
    withProjector(async (fx) => {
      fill(fx, 3)
      const page = await fx.projector.open(IDENTITY, { target: 3 })
      expect(fx.state.mobileTimeline.listUnopenableEpochs()).toEqual([])
      expect(
        fx.state.mobileTimeline.deleteUnopenable(page.projectionEpoch, {
          maxRows: 10,
          maxBytes: 1_000,
        })
      ).toEqual({
        rows: 0,
        finished: true,
      })
      expect(epochs(fx)[0]?.atoms).toBe(3)
    }))
})
