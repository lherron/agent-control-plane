/**
 * How the mobile timeline projector selects its first cohort, places reverse
 * frontiers, and bounds catch-up: closed-cohort ordinals, head delivery when one
 * producer contributes nothing, non-projecting rows, unrepresentable positions,
 * atom- and byte-bounded all-or-nothing resets, long drains and corrupt epochs.
 */
import { describe, expect, test } from 'bun:test'

import {
  MobileTimelineCursorInvalidError,
  MobileTimelineItemOversizeError,
  MobileTimelineSourcePositionExhaustedError,
} from '../src/mobile-timeline-errors.js'
import {
  IDENTITY,
  assistantEvents,
  decodeCursor,
  envelopes,
  event,
  message,
  nonProjecting,
  walkOlder,
  withProjector,
} from './fixtures/mobile-timeline-projector.js'

describe('mobile timeline first cohort', () => {
  test('admits one closed recent cohort with distinct A1/tool/A2 atom ordinals', () =>
    withProjector(async (fx) => {
      fx.events.push(
        event(1, 'A1', '2026-08-30T01:00:01.000Z'),
        event(2, 'A2', '2026-08-30T01:00:03.000Z')
      )
      fx.messages.push(message(1, 'tool T', '2026-08-30T01:00:02.000Z'))

      const opened = await fx.projector.open(IDENTITY)
      expect(opened.atoms.map((item) => [item.payload.blocks, item.timelineOrdinal])).toEqual([
        [[{ kind: 'markdown', text: 'A1' }], '0'],
        [[{ kind: 'markdown', text: 'tool T' }], '1'],
        [[{ kind: 'markdown', text: 'A2' }], '2'],
      ])
      expect(opened.atoms.map((item) => item.logicalFrameId)).toEqual([
        'assistant',
        'tool:EN-00001',
        'assistant',
      ])
      expect(opened.resetReason).toBeUndefined()
    }))

  test('delivers the HRC head a wrkq-only first cohort selected none of', () =>
    withProjector(async (fx) => {
      fx.events.push(...assistantEvents(4, '00'))
      fx.messages.push(...envelopes(5, '01'))

      const opened = await fx.projector.open(IDENTITY, { target: 3 })
      // The bounded newest window is entirely collaboration, so no HRC row was
      // consumed and the frontier must sit one above the captured head.
      expect(opened.atoms.map((atom) => atom.sourceKind)).toEqual(['wrkq', 'wrkq', 'wrkq'])
      expect(fx.state.mobileTimeline.getActive(IDENTITY)?.hrcBeforeSeq).toBe(5)

      expect(await walkOlder(fx, opened, 3)).toEqual([
        'hrc:1',
        'hrc:2',
        'hrc:3',
        'hrc:4',
        'wrkq:1',
        'wrkq:2',
        'wrkq:3',
        'wrkq:4',
        'wrkq:5',
      ])
    }))

  test('delivers the collaboration head an HRC-only first cohort selected none of', () =>
    withProjector(async (fx) => {
      fx.messages.push(...envelopes(4, '00'))
      fx.events.push(...assistantEvents(5, '01'))

      const opened = await fx.projector.open(IDENTITY, { target: 3 })
      expect(opened.atoms.map((atom) => atom.sourceKind)).toEqual(['hrc', 'hrc', 'hrc'])
      expect(fx.state.mobileTimeline.getActive(IDENTITY)?.messageBeforeSeq).toBe(5)

      expect(await walkOlder(fx, opened, 3)).toEqual([
        'wrkq:1',
        'wrkq:2',
        'wrkq:3',
        'wrkq:4',
        'hrc:1',
        'hrc:2',
        'hrc:3',
        'hrc:4',
        'hrc:5',
      ])
    }))

  test('mints an origin-anchored cursor for an all-producers-zero-atom first cohort', () =>
    withProjector(async (fx) => {
      fx.events.push(
        event(1, 'A1', '2026-08-30T01:00:01.000Z'),
        event(2, 'A2', '2026-08-30T01:00:02.000Z'),
        nonProjecting(3, '2026-08-30T01:00:03.000Z'),
        nonProjecting(4, '2026-08-30T01:00:04.000Z')
      )

      const opened = await fx.projector.open(IDENTITY, { target: 2 })
      expect(opened.atoms).toEqual([])
      expect(opened.hasMoreBefore).toBe(true)
      expect(opened.olderCursor).not.toBeNull()
      const fence = decodeCursor(opened.olderCursor as string)
      expect([fence['beforeTimelineOrdinal'], fence['originTimelineOrdinal']]).toEqual(['0', '0'])
      const active = fx.state.mobileTimeline.getActive(IDENTITY)
      expect(active?.minTimelineOrdinal).toBeNull()
      expect(active?.hrcBeforeSeq).toBe(3)

      const older = await fx.projector.page(IDENTITY, opened.olderCursor as string, { target: 2 })
      expect(older.atoms.map((atom) => [atom.sourceSeq, atom.timelineOrdinal])).toEqual([
        [1, '-2'],
        [2, '-1'],
      ])
      expect(older.resetReason).toBeUndefined()
    }))

  test('advances frontiers through non-projecting rows and replays the zero-atom page', () =>
    withProjector(async (fx) => {
      fx.events.push(event(1, 'A1', '2026-08-30T01:00:00.000Z'))
      for (let seq = 2; seq <= 20; seq += 1) {
        fx.events.push(nonProjecting(seq, `2026-08-30T01:00:${String(seq).padStart(2, '0')}.000Z`))
      }

      const opened = await fx.projector.open(IDENTITY, { target: 2, maxAtoms: 3 })
      expect(opened.atoms).toEqual([])
      const cursor = opened.olderCursor as string
      expect(decodeCursor(cursor)['beforeHrcSeq']).toBe(19)

      const continued = await fx.projector.page(IDENTITY, cursor, { target: 2, maxAtoms: 3 })
      // The record ceiling stops the scan before any atom is presentable: the
      // page is empty but the source vector moved and paging can continue.
      expect(continued.atoms).toEqual([])
      expect(continued.hasMoreBefore).toBe(true)
      expect(decodeCursor(continued.olderCursor as string)['beforeHrcSeq']).toBe(16)
      expect(decodeCursor(continued.olderCursor as string)['beforeTimelineOrdinal']).toBe('0')

      const readsAfterFirst = { ...fx.reads }
      const replay = await fx.projector.page(IDENTITY, cursor, { target: 2, maxAtoms: 3 })
      expect(replay).toEqual(continued)
      expect(fx.reads).toEqual(readsAfterFirst)
      expect(fx.state.mobileTimeline.getActive(IDENTITY)?.hrcBeforeSeq).toBe(16)
    }))

  test('fails explicitly when a captured head leaves no representable frontier', () =>
    withProjector(async (fx) => {
      fx.messages.push(
        message(Number.MAX_SAFE_INTEGER, 'ledger ceiling', '2026-08-30T00:00:01.000Z')
      )
      fx.events.push(event(1, 'A1', '2026-08-30T01:00:01.000Z'))

      await expect(fx.projector.open(IDENTITY, { target: 1 })).rejects.toBeInstanceOf(
        MobileTimelineSourcePositionExhaustedError
      )
      expect(fx.state.mobileTimeline.getActive(IDENTITY)).toBeUndefined()
    }))
})

describe('mobile timeline catch-up bounds', () => {
  test('commits complete bounded catch-up but resets all-or-nothing when one more atom remains', () =>
    withProjector(async (fx) => {
      fx.events.push(
        event(1, 'one', '2026-08-30T01:00:01.000Z'),
        event(2, 'two', '2026-08-30T01:00:02.000Z')
      )
      const first = await fx.projector.open(IDENTITY, { maxAtoms: 2, target: 1 })
      fx.events.push(
        event(3, 'three', '2026-08-30T01:00:03.000Z'),
        event(4, 'four', '2026-08-30T01:00:04.000Z')
      )
      const caughtUp = await fx.projector.open(IDENTITY, { maxAtoms: 2 })
      expect(caughtUp.projectionEpoch).toBe(first.projectionEpoch)
      expect(caughtUp.atoms.map((item) => item.sourceSeq)).toEqual([2, 3, 4])

      fx.events.push(
        event(5, 'five', '2026-08-30T01:00:05.000Z'),
        event(6, 'six', '2026-08-30T01:00:06.000Z'),
        event(7, 'seven', '2026-08-30T01:00:07.000Z')
      )
      const reset = await fx.projector.open(IDENTITY, { maxAtoms: 2 })
      expect(reset.projectionEpoch).not.toBe(first.projectionEpoch)
      expect(reset.resetReason).toBe('catch_up_limit_exceeded')
      expect(reset.atoms.map((item) => item.sourceSeq)).toEqual([6, 7])
      expect(() => fx.projector.decodeAndValidateCursor(first.olderCursor!, IDENTITY)).toThrow(
        MobileTimelineCursorInvalidError
      )
    }))

  test('uses byte-gated all-or-nothing reset and fails one oversize atom without advancing', async () => {
    await withProjector(async (fx) => {
      fx.events.push(event(1, 'seed', '2026-08-30T01:00:01.000Z'))
      const first = await fx.projector.open(IDENTITY, { target: 1, maxBytes: 2_000 })
      fx.events.push(
        event(2, 'x'.repeat(350), '2026-08-30T01:00:02.000Z'),
        event(3, 'y'.repeat(350), '2026-08-30T01:00:03.000Z')
      )
      // The closed-cohort ceiling now charges staged raw rows as well as
      // projected atoms, matching the catch-up path it is compared against.
      const reset = await fx.projector.open(IDENTITY, { target: 1, maxBytes: 1_500 })
      expect(reset.projectionEpoch).not.toBe(first.projectionEpoch)
      expect(reset.resetReason).toBe('catch_up_limit_exceeded')
      expect(reset.atoms.map((atom) => atom.sourceSeq)).toEqual([3])
    })

    await withProjector(async (oversize) => {
      oversize.events.push(event(1, 'z'.repeat(2_000), '2026-08-30T01:00:01.000Z'))
      await expect(
        oversize.projector.open(IDENTITY, { target: 1, maxBytes: 500 })
      ).rejects.toBeInstanceOf(MobileTimelineItemOversizeError)
      expect(oversize.state.mobileTimeline.getActive(IDENTITY)).toBeUndefined()
    })
  })

  test('stops reading HRC catch-up once its rows pass the byte ceiling', () =>
    withProjector(async (fx) => {
      fx.events.push(event(1, 'seed', '2026-08-30T01:00:01.000Z'))
      const first = await fx.projector.open(IDENTITY, { target: 50 })
      for (let seq = 2; seq <= 1_500; seq += 1) {
        fx.events.push(event(seq, 'x'.repeat(1_000), '2026-08-30T01:00:02.000Z'))
      }
      fx.reads.hrc = 0
      const reset = await fx.projector.open(IDENTITY, { target: 50, maxBytes: 150_000 })
      expect(reset.projectionEpoch).not.toBe(first.projectionEpoch)
      expect(reset.resetReason).toBe('catch_up_limit_exceeded')
      expect(reset.atoms.at(-1)?.sourceSeq).toBe(1_500)
      // The recent tail and one catch-up page already prove the ceiling is passed.
      expect(fx.reads.hrc).toBe(2)
    }))

  test('drains an HRC catch-up of many pages exactly once', () =>
    withProjector(async (fx) => {
      fx.events.push(event(1, 'seed', '2026-08-30T01:00:01.000Z'))
      const first = await fx.projector.open(IDENTITY, { target: 50 })
      for (let seq = 2; seq <= 1_500; seq += 1) {
        fx.events.push(event(seq, `event-${seq}`, '2026-08-30T01:00:02.000Z'))
      }
      const caughtUp = await fx.projector.open(IDENTITY, { target: 50 })
      expect(caughtUp.projectionEpoch).toBe(first.projectionEpoch)
      expect(
        fx.state.mobileTimeline.listNewest(first.projectionEpoch, 2_000).map((a) => a.sourceSeq)
      ).toEqual(Array.from({ length: 1_500 }, (_, index) => index + 1))
    }))

  test('drains wrkq catch-up beyond 500 exactly once and ignores regressing live timestamps', () =>
    withProjector(async (fx) => {
      fx.messages.push(message(1, 'seed', '2026-08-30T01:00:01.000Z'))
      const first = await fx.projector.open(IDENTITY, { target: 1, maxAtoms: 1_000 })
      for (let seq = 2; seq <= 502; seq += 1) {
        fx.messages.push(message(seq, `message-${seq}`, '2026-08-30T01:00:02.000Z'))
      }
      const caughtUp = await fx.projector.open(IDENTITY, { target: 100, maxAtoms: 1_000 })
      expect(caughtUp.projectionEpoch).toBe(first.projectionEpoch)
      expect(fx.state.mobileTimeline.getActive(IDENTITY)?.messageNewestSeq).toBe(502)
      expect(fx.state.mobileTimeline.listNewest(first.projectionEpoch, 1_000)).toHaveLength(502)

      const replay = await fx.projector.open(IDENTITY, { target: 100, maxAtoms: 1_000 })
      expect(fx.state.mobileTimeline.listNewest(first.projectionEpoch, 1_000)).toHaveLength(502)
      expect(replay.atoms).toEqual(caughtUp.atoms)

      const admitted = await fx.projector.admitLiveHrc(
        IDENTITY,
        event(503, 'clock regressed', '2020-01-01T00:00:00.000Z')
      )
      expect(admitted[0]?.timelineOrdinal).toBe('502')
    }))

  test('retires an epoch with an internal ordinal gap instead of mixing around it', () =>
    withProjector(async (fx) => {
      fx.events.push(
        event(1, 'one', '2026-08-30T01:00:01.000Z'),
        event(2, 'two', '2026-08-30T01:00:02.000Z'),
        event(3, 'three', '2026-08-30T01:00:03.000Z')
      )
      const first = await fx.projector.open(IDENTITY, { target: 3 })
      fx.state.sqlite
        .prepare(
          'DELETE FROM mobile_timeline_atoms WHERE projection_epoch = ? AND timeline_ordinal = 1'
        )
        .run(first.projectionEpoch)

      const reset = await fx.projector.open(IDENTITY, { target: 3 })
      expect(reset.projectionEpoch).not.toBe(first.projectionEpoch)
      expect(reset.resetReason).toBe('projection_corrupt')
      expect(reset.atoms.map((item) => item.timelineOrdinal)).toEqual(['0', '1', '2'])
      const retired = fx.state.sqlite
        .prepare('SELECT active FROM mobile_timeline_projection_epochs WHERE projection_epoch = ?')
        .get(first.projectionEpoch) as { active: number }
      expect(retired.active).toBe(0)
    }))
})
