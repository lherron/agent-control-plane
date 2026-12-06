/**
 * Older-page cursors and their receipts in the mobile timeline projector: which
 * cursors decodeAndValidateCursor refuses, how a page replays as the same
 * receipt without owner reads, and what invalidates it (producer replacement,
 * not live arrivals).
 */
import { describe, expect, test } from 'bun:test'

import {
  MobileTimelineCursorInvalidError,
  MobileTimelineMalformedCursorError,
} from '../src/mobile-timeline-errors.js'
import {
  IDENTITY,
  type ProjectorFixture,
  assistantEvents,
  decodeCursor,
  encodeCursor,
  event,
  rewriteCursor,
  withProjector,
} from './fixtures/mobile-timeline-projector.js'

function validate(fx: ProjectorFixture, token: string, identity = IDENTITY) {
  return () => fx.projector.decodeAndValidateCursor(token, identity)
}

/** Rewrites one cursor field and returns the validation thunk for it. */
function withField(fx: ProjectorFixture, cursor: string, field: string, value: unknown) {
  return validate(
    fx,
    rewriteCursor(cursor, (payload) => {
      payload[field] = value
    })
  )
}

describe('mobile timeline cursor validation', () => {
  test('rejects malformed, wrong-type, wrong-identity, and future cursor positions', () =>
    withProjector(async (fx) => {
      fx.events.push(
        event(1, 'one', '2026-08-30T01:00:01.000Z'),
        event(2, 'two', '2026-08-30T01:00:02.000Z')
      )
      const opened = await fx.projector.open(IDENTITY, { target: 1 })
      const cursor = opened.olderCursor!

      expect(validate(fx, 'not+base64')).toThrow(MobileTimelineMalformedCursorError)
      expect(validate(fx, cursor, { ...IDENTITY, generation: 5 })).toThrow(
        MobileTimelineCursorInvalidError
      )
      for (const [field, value] of [
        ['type', 'live_replay'],
        ['beforeHrcSeq', 99],
        ['beforeTimelineOrdinal', '1000000'],
      ] as const) {
        expect(withField(fx, cursor, field, value)).toThrow(MobileTimelineCursorInvalidError)
      }
    }))

  test('refuses retired v1 cursors and source positions outside the frontier range', () =>
    withProjector(async (fx) => {
      fx.events.push(...assistantEvents(4))
      const opened = await fx.projector.open(IDENTITY, { target: 2 })
      const cursor = opened.olderCursor as string

      const { originTimelineOrdinal: _retired, ...withoutOrigin } = decodeCursor(cursor)
      expect(validate(fx, encodeCursor({ ...withoutOrigin, v: 1 }))).toThrow(
        MobileTimelineCursorInvalidError
      )

      // The canonical no-row-consumed sentinel is head + 1 and is accepted; one
      // past it is not, and neither is a position below the current frontier.
      expect(withField(fx, cursor, 'beforeHrcSeq', 5)).not.toThrow()
      for (const [field, value] of [
        ['beforeHrcSeq', 6],
        ['beforeHrcSeq', 2],
        ['originTimelineOrdinal', '-1'],
      ] as const) {
        expect(withField(fx, cursor, field, value)).toThrow(MobileTimelineCursorInvalidError)
      }
    }))
})

describe('mobile timeline page receipts', () => {
  test('replays the same older cursor idempotently and invalidates either producer replacement', () =>
    withProjector(async (fx) => {
      fx.events.push(...assistantEvents(5))
      const opened = await fx.projector.open(IDENTITY, { target: 2 })
      const first = await fx.projector.page(IDENTITY, opened.olderCursor!, { target: 2 })
      const replay = await fx.projector.page(IDENTITY, opened.olderCursor!, { target: 2 })
      expect(replay).toEqual(first)
      expect(first.atoms.map((item) => item.sourceSeq)).toEqual([2, 3])

      fx.replaceWrkq()
      const wrkqReset = await fx.projector.open(IDENTITY, { target: 2 })
      await expect(
        fx.projector.page(IDENTITY, first.olderCursor!, { target: 2 })
      ).rejects.toBeInstanceOf(MobileTimelineCursorInvalidError)

      fx.replaceHrc()
      await fx.projector.open(IDENTITY, { target: 2 })
      await expect(
        fx.projector.page(IDENTITY, wrkqReset.olderCursor!, { target: 2 })
      ).rejects.toBeInstanceOf(MobileTimelineCursorInvalidError)
    }))

  test.each([
    [100, 1],
    [1, 100],
  ])(
    'keeps one cursor at two limits on separate receipts, each within its own bound (%i then %i)',
    (firstLimit, secondLimit) =>
      withProjector(async (fx) => {
        fx.events.push(...assistantEvents(6))
        const opened = await fx.projector.open(IDENTITY, { target: 2 })
        const cursor = opened.olderCursor as string

        const first = await fx.projector.page(IDENTITY, cursor, { target: firstLimit })
        expect(first.atoms.length).toBeLessThanOrEqual(firstLimit)
        const second = await fx.projector.page(IDENTITY, cursor, { target: secondLimit })
        expect(second.atoms.length).toBeLessThanOrEqual(secondLimit)
        expect(second.atoms.length).not.toBe(first.atoms.length)

        const readsAfter = { ...fx.reads }
        expect(await fx.projector.page(IDENTITY, cursor, { target: firstLimit })).toEqual(first)
        expect(await fx.projector.page(IDENTITY, cursor, { target: secondLimit })).toEqual(second)
        expect(fx.reads).toEqual(readsAfter)
      })
  )

  test('leaves reverse frontiers and pre-live receipts untouched by live arrivals', () =>
    withProjector(async (fx) => {
      fx.events.push(...assistantEvents(6))
      const opened = await fx.projector.open(IDENTITY, { target: 2 })
      const cursor = opened.olderCursor as string
      const paged = await fx.projector.page(IDENTITY, cursor, { target: 2 })
      const frontierBefore = fx.state.mobileTimeline.getActive(IDENTITY)

      const live = event(7, 'live', '2026-08-30T01:00:07.000Z')
      fx.events.push(live)
      const admitted = await fx.projector.admitLiveHrc(IDENTITY, live)
      expect(admitted.map((atom) => atom.sourceSeq)).toEqual([7])

      const after = fx.state.mobileTimeline.getActive(IDENTITY)
      expect(after?.hrcBeforeSeq).toBe(frontierBefore?.hrcBeforeSeq)
      expect(after?.messageBeforeSeq).toBe(frontierBefore?.messageBeforeSeq)
      expect(after?.originTimelineOrdinal).toBe(frontierBefore?.originTimelineOrdinal)
      expect(after?.hrcNewestSeq).toBe(7)

      const replay = await fx.projector.page(IDENTITY, cursor, { target: 2 })
      expect(replay).toEqual(paged)
      expect(replay.atoms.some((atom) => atom.sourceSeq === 7)).toBe(false)
    }))
})
