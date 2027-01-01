import { afterEach, describe, expect, test } from 'bun:test'

import type { TaskEventPosition } from '../kernel-stream.js'
import { WorkCards } from '../work-cards.js'
import { startFakeKernel } from './fake-kernel.js'

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function comment(id: number, ageMs = 0) {
  return {
    id,
    event_type: 'comment.created',
    task_id: 'T-00001',
    principal_ref: 'agent:cody',
    timestamp: new Date(Date.now() - ageMs).toISOString(),
    payload: '{}',
  }
}

async function until(condition: () => boolean) {
  const deadline = Date.now() + 5_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not reached')
    await Bun.sleep(5)
  }
}

function startCards(
  socketPath: string,
  saved: { position?: TaskEventPosition | undefined },
  onPost: (eventId: number) => void = () => undefined
) {
  const posted: number[] = []
  const cards = new WorkCards({
    socketPath,
    position: {
      get: () => saved.position,
      save: (position) => {
        saved.position = position
      },
    },
    readTask: async () => ({ id: 'T-00001', slug: 'x', title: 'X', path: 'p/inbox/x', labels: [] }),
    post: async (_card, row) => {
      onPost(row.eventId)
      posted.push(row.eventId)
    },
    avatarForAgent: () => 'https://example.com/a.png',
  })
  cards.start()
  cleanups.push(() => cards.stop())
  return { cards, posted }
}

describe('WorkCards', () => {
  test('a first start begins at the end; a later start continues with what it missed', async () => {
    const ledger = { incarnation: 'one', floor: 0, rows: [{ seq: 4, row: comment(40) }] }
    const kernel = await startFakeKernel({ ledger })
    cleanups.push(kernel.stop)
    const saved: { position?: TaskEventPosition } = {}

    const first = startCards(kernel.socketPath, saved)
    await until(() => saved.position !== undefined)
    kernel.append(5, comment(50))
    await until(() => saved.position?.seq === 5)
    await first.cards.stop()
    kernel.append(7, comment(70))

    const second = startCards(kernel.socketPath, saved)
    await until(() => saved.position?.seq === 7)
    expect([first.posted, second.posted]).toEqual([[50], [70]])
  })

  test('a lost kernel connection and a failed post neither lose nor repeat a card', async () => {
    const kernel = await startFakeKernel({})
    cleanups.push(kernel.stop)
    const saved: { position?: TaskEventPosition } = {}
    let failures = 1
    const { posted } = startCards(kernel.socketPath, saved, (id) => {
      if (id === 2 && failures-- > 0) throw new Error('Discord is down')
    })
    await until(() => saved.position !== undefined)
    kernel.append(1, comment(1))
    await until(() => posted.length === 1)
    kernel.dropConnections()
    kernel.append(2, comment(2))
    kernel.append(3, comment(3))
    await until(() => saved.position?.seq === 3)
    expect(posted).toEqual([1, 2, 3])
  })

  test.each([
    ['below the kept history', { incarnation: 'one', seq: 1 }, 5],
    ['in a replaced ledger', { incarnation: 'old', seq: 9 }, 0],
  ])(
    'a position %s continues where the kernel can, without old cards',
    async (_name, position, floor) => {
      const rows = [
        { seq: 6, row: comment(6, 2 * 60 * 60 * 1000) },
        { seq: 7, row: comment(7) },
      ]
      const kernel = await startFakeKernel({ ledger: { incarnation: 'one', floor, rows } })
      cleanups.push(kernel.stop)
      const saved: { position?: TaskEventPosition } = { position }
      const { posted } = startCards(kernel.socketPath, saved)
      await until(() => saved.position?.incarnation === 'one' && saved.position.seq === 7)
      expect(posted).toEqual([7])
    }
  )
})
