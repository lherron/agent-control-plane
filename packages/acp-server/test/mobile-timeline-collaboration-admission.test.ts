/**
 * Which collaboration envelopes the mobile timeline projector admits for a
 * member, and where: direct-recipient filtering, the generation's collaboration
 * lifetime, predecessor-boundary suppression, and the ordering of late or
 * whole-second envelopes against HRC rows on live and catch-up admission.
 */
import { describe, expect, test } from 'bun:test'
import { MOBILE_TIMELINE_PROJECTION_CONTRACT_VERSION } from 'acp-state-store'
import type { CollaborationMessage } from 'wrkq-lib'

import { MobileTimelineCursorInvalidError } from '../src/mobile-timeline-errors.js'
import { IDENTITY, event, message, withProjector } from './fixtures/mobile-timeline-projector.js'

describe('mobile timeline collaboration admission', () => {
  test('admits direct envelopes through sparse reverse and forward room pages', () =>
    withProjector(async (fx) => {
      const bystander = {
        ...IDENTITY,
        sessionRef: 'agent:stella:project:agent-control-plane:task:T-07718/lane:main',
        hostSessionId: 'hsid-bystander',
        memberRef: 'stella@agent-control-plane:T-07718',
      }
      const unrelated = (seq: number): CollaborationMessage => ({
        ...message(seq, 'room traffic', '2026-08-30T01:00:05Z'),
        recipient: { principalRef: 'agent:mable', scopeRef: 'mable@agent-control-plane:primary' },
      })
      const direct = message(1, 'direct recipient', '2026-08-30T01:00:01Z')
      fx.messages.push(direct, unrelated(2), unrelated(3))
      const recipient = await fx.projector.open(IDENTITY, { target: 1 })
      expect(recipient.atoms.map((atom) => atom.sourceSeq)).toEqual([1])
      expect(recipient.highWater.messageSeq).toBe(3)
      expect((await fx.projector.open(bystander, { target: 1 })).atoms).toEqual([])
      expect(await fx.projector.admitLiveCollaboration(bystander, direct)).toEqual([])

      const sent = {
        ...unrelated(5),
        sender: { principalRef: 'agent:cody', scopeRef: IDENTITY.memberRef },
      }
      fx.messages.push(unrelated(4), sent, unrelated(6))
      const caughtUp = await fx.projector.open(IDENTITY, { target: 2, maxAtoms: 3 })
      expect(caughtUp.atoms.map((atom) => atom.sourceSeq)).toEqual([1, 5])
      expect(caughtUp.projectionEpoch).toBe(recipient.projectionEpoch)
      expect(caughtUp.highWater.messageSeq).toBe(6)
    }))

  test('checks lifetime on fresh reads and replays receipts without owner reads until retirement', () =>
    withProjector(async (fx) => {
      const startedAt = '2026-08-30T01:00:00.000Z'
      const boundary = '2026-08-30T01:00:02.123Z'
      const lifetime: { endedAt?: string } = {}
      let lifetimeUnavailable = false
      const readCountAtLifetime: number[] = []
      const identity = {
        ...IDENTITY,
        async readCollaborationLifetime() {
          if (lifetimeUnavailable) throw new Error('lifetime owner unavailable')
          readCountAtLifetime.push(fx.reads.wrkq)
          return { startedAt, endedAt: lifetime.endedAt }
        },
      }
      fx.messages.push(
        message(1, 'inside', '2026-08-30T01:00:01Z'),
        message(2, 'in the rollover second', '2026-08-30T01:00:02Z')
      )
      const open = await fx.projector.open(identity, { target: 1 })
      expect(readCountAtLifetime).toEqual([1])
      expect(open.atoms.map((atom) => atom.sourceSeq)).toEqual([2])
      const cursor = open.olderCursor
      if (cursor === null) throw new Error('expected older history')
      const receipt = await fx.projector.page(identity, cursor, { target: 1 })
      expect(receipt.atoms.map((atom) => atom.sourceSeq)).toEqual([1])

      lifetime.endedAt = boundary
      const readsBeforeReplay = { ...fx.reads }
      lifetimeUnavailable = true
      expect(await fx.projector.page(identity, cursor, { target: 1 })).toEqual(receipt)
      expect(fx.reads).toEqual(readsBeforeReplay)
      lifetimeUnavailable = false
      await expect(fx.projector.page(identity, cursor, { target: 2 })).rejects.toBeInstanceOf(
        MobileTimelineCursorInvalidError
      )
      expect(fx.reads).toEqual(readsBeforeReplay)
      const postRollover = message(3, 'after rollover', '2026-08-30T01:00:03Z')
      fx.messages.push(postRollover)
      const rebuilt = await fx.projector.open(identity)
      expect(rebuilt.resetReason).toBe('generation_lifetime_changed')
      await expect(fx.projector.page(identity, cursor, { target: 1 })).rejects.toBeInstanceOf(
        MobileTimelineCursorInvalidError
      )
      expect(rebuilt.atoms.map((atom) => atom.sourceSeq)).toEqual([1])
      expect(rebuilt.highWater.messageSeq).toBe(3)
      expect(await fx.projector.admitLiveCollaboration(identity, postRollover)).toEqual([])
      expect((await fx.projector.open(identity)).projectionEpoch).toBe(rebuilt.projectionEpoch)
    }))

  test('stops reading older envelopes at the generation start and keeps its boundary second', () =>
    withProjector(async (fx) => {
      // 60 envelopes share the start second, so they straddle a page boundary.
      const identity = {
        ...IDENTITY,
        collaborationLifetime: { startedAt: '2026-08-30T01:00:00.700Z' },
      }
      for (let seq = 1; seq <= 1_000; seq += 1) {
        fx.messages.push(message(seq, 'previous generation', '2026-08-30T00:59:59Z'))
      }
      const boundary = Array.from({ length: 60 }, (_, index) => 1_001 + index)
      for (const seq of boundary) {
        fx.messages.push(message(seq, 'start second', '2026-08-30T01:00:00Z'))
      }
      fx.events.push(event(1, 'first reply', '2026-08-30T01:00:05.000Z'))

      const opened = await fx.projector.open(identity, { target: 50 })
      expect(opened.hasMoreBefore).toBe(true)
      const cursor = opened.olderCursor
      if (cursor === null) throw new Error('expected older envelopes')
      const older = await fx.projector.page(identity, cursor, { target: 50 })
      expect(
        [...older.atoms, ...opened.atoms]
          .filter((atom) => atom.sourceKind === 'wrkq')
          .map((atom) => atom.sourceSeq)
      ).toEqual(boundary)
      expect(older).toMatchObject({ hasMoreBefore: false, olderCursor: null })

      // A short generation: one read finds its start and proves nothing is older.
      fx.messages.push(message(1_061, 'next generation', '2026-08-30T02:00:00Z'))
      const next = {
        ...identity,
        hostSessionId: 'hsid-next',
        collaborationLifetime: { startedAt: '2026-08-30T02:00:00.700Z' },
      }
      const readsBefore = fx.reads.wrkq
      const short = await fx.projector.open(next, { target: 50 })
      expect(short.atoms.map((atom) => atom.sourceSeq)).toEqual([1_061])
      expect(short.hasMoreBefore).toBe(false)
      expect(fx.reads.wrkq - readsBefore).toBe(1)
    }))

  test('opens an archived generation from its end and keeps its final second', () =>
    withProjector(
      async (fx) => {
        const identity = {
          ...IDENTITY,
          collaborationLifetime: {
            startedAt: '2026-08-30T01:00:00.700Z',
            endedAt: '2026-08-30T01:10:00.700Z',
          },
        }
        fx.events.push(event(1, 'first reply', '2026-08-30T01:00:05.000Z'), {
          ...event(2, 'final prompt', '2026-08-30T01:10:00.500Z'),
          eventKind: 'turn.user_prompt',
        })
        for (let seq = 1; seq <= 300; seq += 1) {
          fx.messages.push(message(seq, 'previous generation', '2026-08-30T00:59:59Z'))
        }
        fx.messages.push(
          message(301, 'inside', '2026-08-30T01:05:00Z'),
          message(302, 'last whole second inside', '2026-08-30T01:09:59Z'),
          // The final second: this generation's prompt already carried one of
          // these, and the successor owns the other.
          message(303, 'final prompt', '2026-08-30T01:10:00Z'),
          message(304, 'successor owns this', '2026-08-30T01:10:00Z')
        )
        for (let seq = 305; seq <= 1_304; seq += 1) {
          fx.messages.push(message(seq, 'later generation', '2026-08-30T02:00:00Z'))
        }

        const limits = { target: 50, maxAtoms: 200 }
        const opened = await fx.projector.open(identity, limits)
        expect(
          opened.atoms.map((atom) => [atom.sourceKind, atom.sourceSeq, atom.payload['matched']])
        ).toEqual([
          ['hrc', 1, undefined],
          ['wrkq', 301, undefined],
          ['wrkq', 302, undefined],
          ['hrc', 2, 'EN-00303'],
        ])
        expect(opened).toMatchObject({
          hasMoreBefore: false,
          highWater: { hrcSeq: 2, messageSeq: 1_304 },
        })
        expect(fx.reads.hrc).toBeLessThanOrEqual(3)

        // The heads are stored, so a reopen replays nothing.
        fx.reads.wrkq = 0
        const reopened = await fx.projector.open(identity, limits)
        expect(reopened.projectionEpoch).toBe(opened.projectionEpoch)
        expect(reopened.atoms).toEqual(opened.atoms)
        expect(fx.reads.wrkq).toBe(1)
      },
      {
        collaborationMatchesHrc: (hrc, envelope) =>
          (hrc.payload as { text: string }).text === envelope.body,
        projectHrc: (item, _incarnation, matched) => ({
          logicalFrameId: `event:${item.hrcSeq}`,
          operation: 'append',
          payload: matched === undefined ? {} : { matched: matched.messageId },
          prefixState: 'unknown',
        }),
      }
    ))

  test('rebuilds an empty archived epoch whose scan stopped in later mail', () =>
    withProjector(async (fx) => {
      const identity = {
        ...IDENTITY,
        collaborationLifetime: {
          startedAt: '2026-08-30T01:00:00.700Z',
          endedAt: '2026-08-30T01:10:00.700Z',
        },
      }
      fx.events.push(event(1, 'only reply', '2026-08-30T01:00:05.000Z'))
      for (let seq = 1; seq <= 500; seq += 1) {
        fx.messages.push(message(seq, 'later generation', '2026-08-30T02:00:00Z'))
      }
      const stale = fx.state.mobileTimeline.replaceEpoch({
        identity,
        contractVersion: MOBILE_TIMELINE_PROJECTION_CONTRACT_VERSION,
        hrcLedgerIncarnationId: 'hrc-a',
        wrkqLedgerIncarnationId: 'wrkq-a',
        hrcBeforeSeq: 2,
        messageBeforeSeq: 301,
        hrcNewestSeq: 1,
        messageNewestSeq: 500,
        hrcExhaustedBefore: false,
        wrkqExhaustedBefore: false,
        atoms: [],
      })
      const opened = await fx.projector.open(identity)
      expect(opened.atoms.map((atom) => atom.sourceSeq)).toEqual([1])
      expect(opened.projectionEpoch).not.toBe(stale.projection.projectionEpoch)
      expect(opened.resetReason).toBe('archived_scan_incomplete')
      expect((await fx.projector.open(identity)).projectionEpoch).toBe(opened.projectionEpoch)
    }))

  test('suppresses predecessor-matched boundary envelopes in open and live admission', () => {
    const predecessor = { hostSessionId: 'hsid-t07718-previous', generation: 3 }
    const identity = {
      ...IDENTITY,
      collaborationLifetime: { startedAt: '2026-08-30T01:00:00.700Z', predecessor },
    }
    return withProjector(
      async (fx) => {
        fx.events.push({
          ...event(1, 'delivered before restart', '2026-08-30T01:00:00.400Z'),
          ...predecessor,
          eventKind: 'turn.user_prompt',
        })
        fx.messages.push(
          message(1, 'delivered before restart', '2026-08-30T01:00:00Z'),
          message(2, 'boundary for successor', '2026-08-30T01:00:00Z')
        )
        const opened = await fx.projector.open(identity, { target: 10 })
        expect(opened.atoms.map((atom) => atom.atomId)).toEqual(['wrkq:wrkq-a:EN-00002:2'])

        const matched = message(3, 'delivered before restart', '2026-08-30T01:00:00Z')
        const unmatched = message(4, 'boundary live', '2026-08-30T01:00:00Z')
        fx.messages.push(matched, unmatched)
        expect(await fx.projector.admitLiveCollaboration(identity, matched)).toEqual([])
        const admitted = await fx.projector.admitLiveCollaboration(identity, unmatched)
        expect(admitted.map((atom) => atom.atomId)).toEqual(['wrkq:wrkq-a:EN-00004:4'])
        expect(fx.state.mobileTimeline.getActive(identity)?.messageNewestSeq).toBe(4)
      },
      {
        collaborationMatchesHrc: (hrc, envelope) =>
          (hrc.payload as { text: string }).text === envelope.body,
      }
    )
  })

  test('recovered prompts neither match an envelope nor end the predecessor scan', () => {
    const predecessor = { hostSessionId: 'hsid-t07718-previous', generation: 3 }
    const identity = {
      ...IDENTITY,
      collaborationLifetime: { startedAt: '2026-08-30T01:00:00.700Z', predecessor },
    }
    const prompt = (seq: number, text: string, ts: string) => ({
      ...event(seq, text, ts),
      ...predecessor,
      eventKind: 'turn.user_prompt',
    })
    return withProjector(
      async (fx) => {
        fx.events.push(prompt(1, 'delivered before restart', '2026-08-30T01:00:00.400Z'))
        // A full producer page of older messages, recovered later at newer sequences.
        for (let seq = 2; seq <= 501; seq += 1) {
          const row = prompt(seq, 'boundary for successor', '2026-08-20T01:00:00.000Z')
          fx.events.push({ ...row, payload: { ...(row.payload as object), recovered: {} } })
        }
        fx.messages.push(message(1, 'delivered before restart', '2026-08-30T01:00:00Z'))
        const opened = await fx.projector.open(identity, { target: 10 })
        expect(opened.atoms).toEqual([])
      },
      {
        collaborationMatchesHrc: (hrc, envelope) =>
          (hrc.payload as { text: string }).text === envelope.body,
      }
    )
  })

  test('orders whole-second envelopes before later fractional HRC timestamps on catch-up', () =>
    withProjector(async (fx) => {
      fx.events.push(event(1, 'seed', '2026-08-30T01:00:00.000Z'))
      await fx.projector.open(IDENTITY)
      fx.events.push(event(2, 'later', '2026-08-30T01:00:01.100Z'))
      fx.messages.push(message(5, 'earlier', '2026-08-30T01:00:01Z'))
      const caughtUp = await fx.projector.open(IDENTITY)
      expect(caughtUp.atoms.map((atom) => [atom.sourceKind, atom.sourceSeq])).toEqual([
        ['hrc', 1],
        ['wrkq', 5],
        ['hrc', 2],
      ])
    }))

  test.each(['live', 'catch-up'])('appends an older envelope during %s admission', (mode) =>
    withProjector(async (fx) => {
      fx.events.push(
        event(1, 'older history', '2026-08-30T01:00:00Z'),
        event(2, 'already committed', '2026-08-30T01:00:02.100Z')
      )
      const initial = await fx.projector.open(IDENTITY, { target: 1 })
      const cursor = initial.olderCursor
      if (cursor === null) throw new Error('expected a cursor for older history')
      const options = { expectedProjectionEpoch: initial.projectionEpoch }
      const late = message(1, 'delayed envelope', '2026-08-30T01:00:01Z')
      fx.messages.push(late)
      if (mode === 'live') {
        const admitted = await fx.projector.admitLiveCollaboration(IDENTITY, late, options)
        expect(admitted.map((atom) => atom.timelineOrdinal)).toEqual(['1'])
      }
      const opened = await fx.projector.open(IDENTITY)
      expect(opened.projectionEpoch).toBe(initial.projectionEpoch)
      expect(opened.atoms).toEqual([
        ...initial.atoms,
        expect.objectContaining({
          sourceKind: 'wrkq',
          sourceSeq: 1,
          timelineOrdinal: '1',
          payload: { blocks: [{ kind: 'markdown', text: late.body }] },
        }),
      ])
      expect(opened.highWater).toEqual({ hrcSeq: 2, messageSeq: 1 })
      expect(await fx.projector.admitLiveCollaboration(IDENTITY, late, options)).toEqual([])
      expect(await fx.projector.open(IDENTITY)).toEqual(opened)
      const older = await fx.projector.page(IDENTITY, cursor)
      expect(older.atoms.map((atom) => [atom.sourceSeq, atom.timelineOrdinal])).toEqual([[1, '-1']])
      expect(await fx.projector.page(IDENTITY, cursor)).toEqual(older)

      fx.replaceHrc()
      const rebuilt = await fx.projector.open(IDENTITY)
      expect(rebuilt.resetReason).toBe('producer_incarnation_changed')
      await expect(
        fx.projector.admitLiveHrc(
          IDENTITY,
          event(3, 'stale', '2026-08-30T01:00:03Z'),
          undefined,
          initial.projectionEpoch
        )
      ).rejects.toBeInstanceOf(MobileTimelineCursorInvalidError)
    })
  )
})
