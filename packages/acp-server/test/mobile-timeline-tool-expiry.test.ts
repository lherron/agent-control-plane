import { describe, expect, test } from 'bun:test'

import { startMobileTimelineCleanup } from '../src/mobile-timeline-cleanup.js'
import {
  IDENTITY,
  type ProjectorFixture,
  event,
  withProjector,
} from './fixtures/mobile-timeline-projector.js'

const DAY_MS = 86_400_000
const daysAgo = (days: number, second: number) =>
  new Date(Date.now() - days * DAY_MS + second * 1_000).toISOString()

/** `turns` turns of reply, tool call, tool result, reply; every reply in a turn says the same. */
function addTurns(fx: ProjectorFixture, turns: number, days: number): void {
  for (let turn = 0; turn < turns; turn += 1) {
    const seq = fx.events.length
    const run = `assistant:run-${days}-${turn}`
    const rows = [
      ['Checking.', run],
      ['SECRET CALL', `tool:${days}-${turn}`],
      ['SECRET OUTPUT', `tool:${days}-${turn}`],
      ['Checking.', run],
    ]
    rows.forEach(([text, frame], index) =>
      fx.events.push(
        event(seq + index + 1, text as string, daysAgo(days, seq + index + 1), frame as string)
      )
    )
  }
}

async function sweep(fx: ProjectorFixture): Promise<void> {
  const cleanup = startMobileTimelineCleanup(fx.state.mobileTimeline, { batchRows: 2, pauseMs: 0 })
  await cleanup.firstSweep
  await cleanup.stop()
}

/** Makes the cached rows `days` older, as the passing of time would. */
function passDays(fx: ProjectorFixture, days: number): void {
  const older = (ts: string) => new Date(Date.parse(ts) - days * DAY_MS).toISOString()
  for (const item of fx.events) item.ts = older(item.ts)
  const rows = fx.state.sqlite
    .prepare('SELECT rowid, source_ts AS ts FROM mobile_timeline_atoms')
    .all() as Array<{ rowid: number; ts: string }>
  for (const row of rows) {
    fx.state.sqlite
      .prepare('UPDATE mobile_timeline_atoms SET source_ts = ? WHERE rowid = ?')
      .run(older(row.ts), row.rowid)
  }
}

async function walk(fx: ProjectorFixture, target: number) {
  let page = await fx.projector.open(IDENTITY, { target })
  const sizes = [page.atoms.length]
  let atoms = [...page.atoms]
  while (page.olderCursor !== null) {
    page = await fx.projector.page(IDENTITY, page.olderCursor, { target })
    sizes.push(page.atoms.length)
    atoms = [...page.atoms, ...atoms]
  }
  return { atoms, sizes, epoch: page.projectionEpoch }
}

const stored = (fx: ProjectorFixture) =>
  fx.state.sqlite
    .prepare('SELECT group_concat(payload_json) AS text, COUNT(*) AS n FROM mobile_timeline_atoms')
    .get() as { text: string; n: number }

describe('tool content older than 30 days', () => {
  test('goes from the cache, and every reply stays in order on full pages', () =>
    withProjector(async (fx) => {
      addTurns(fx, 10, 29)
      const before = await walk(fx, 6)
      expect(before.atoms).toHaveLength(40)
      passDays(fx, 2)
      await sweep(fx)

      expect(stored(fx).text).not.toContain('SECRET')
      const after = await walk(fx, 6)
      expect(after.epoch).toBe(before.epoch)
      expect(after.sizes).toEqual([6, 6, 6, 2])
      const replies = (atoms: typeof before.atoms) =>
        atoms
          .filter((atom) => !atom.logicalFrameId.startsWith('tool:'))
          .map(({ atomId, timelineOrdinal, payload }) => ({ atomId, timelineOrdinal, payload }))
      expect(replies(after.atoms)).toEqual(replies(before.atoms))
      expect(after.atoms).toHaveLength(20)
    }))

  test('separates replies the phone would otherwise join and deduplicate', () =>
    withProjector(async (fx) => {
      addTurns(fx, 1, 31)
      fx.events.push(event(5, 'More.', daysAgo(31, 5), 'assistant:run-31-0'))
      const { atoms } = await walk(fx, 10)
      const [first, second, third] = atoms.map((atom) => atom.logicalFrameId)
      expect(first).toBe('assistant:run-31-0')
      expect(second).not.toBe(first)
      expect(third).toBe('assistant:run-31-0')
    }))

  test('is never cached again from HRC, and a second sweep changes nothing', () =>
    withProjector(async (fx) => {
      addTurns(fx, 30, 40)
      addTurns(fx, 2, 1)
      const first = await walk(fx, 5)
      expect(stored(fx).text.match(/SECRET/g)).toHaveLength(4)
      expect(first.atoms).toHaveLength(60 + 8)
      expect(first.sizes.slice(0, -1).every((size) => size === 5)).toBe(true)
      const before = stored(fx)
      await sweep(fx)
      fx.replaceHrc()
      const rebuilt = await walk(fx, 5)
      expect(rebuilt.epoch).not.toBe(first.epoch)
      await sweep(fx)
      expect(stored(fx)).toEqual({
        n: before.n,
        text: before.text,
      })
    }))

  test('an open whose newest rows were all tool rows still shows the reply before them', () =>
    withProjector(async (fx) => {
      addTurns(fx, 1, 29)
      for (let seq = 5; seq <= 30; seq += 1) {
        fx.events.push(event(seq, 'SECRET', daysAgo(29, seq), `tool:late-${seq}`))
      }
      await fx.projector.open(IDENTITY, { target: 10 })
      passDays(fx, 2)
      await sweep(fx)
      const page = await fx.projector.open(IDENTITY, { target: 10 })
      expect(page.atoms.map((atom) => atom.sourceSeq)).toEqual([1, 4])
      expect(page.olderCursor).toBeNull()
    }))

  test('a cursor and a page receipt from before the sweep still page to the start', () =>
    withProjector(async (fx) => {
      addTurns(fx, 10, 29)
      const open = await fx.projector.open(IDENTITY, { target: 6 })
      // The oldest row on this page is a tool row, so the cursor names a row whose content goes.
      expect(open.atoms[0]?.logicalFrameId).toStartWith('tool:')
      const cursor = open.olderCursor as string
      await fx.projector.page(IDENTITY, cursor, { target: 6 })
      passDays(fx, 2)
      await sweep(fx)
      const replay = await fx.projector.page(IDENTITY, cursor, { target: 6 })
      expect(replay.projectionEpoch).toBe(open.projectionEpoch)
      expect(replay.atoms).toHaveLength(6)
      expect(replay.atoms.every((atom) => atom.logicalFrameId.startsWith('assistant:'))).toBe(true)
    }))

  test('live reads skip the emptied rows', () =>
    withProjector(async (fx) => {
      addTurns(fx, 3, 31)
      const { epoch } = await walk(fx, 20)
      const live = [...fx.projector.readLiveAtoms(epoch, null)]
      expect(live.map((atom) => atom.sourceSeq)).toEqual([1, 4, 5, 8, 9, 12])
    }))
})
