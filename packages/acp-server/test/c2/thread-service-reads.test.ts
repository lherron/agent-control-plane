/** Characterization: the thread service's read projections (T-15333 golden master). */
import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test'
import { join } from 'node:path'
import { createThreads } from '../../src/c2/threads.js'

import { CLOCK, OWN, golden, seededWorld } from './thread-service-world.js'

beforeAll(() => setSystemTime(CLOCK))
afterAll(() => setSystemTime())

test('read, list, completed, detail, workspace and composer options', async () => {
  const w = seededWorld()
  const taskSeat = OWN('T-00010')
  w.runtime(w.session({ scopeRef: taskSeat }), 'busy')
  const feed = [
    {
      name: 'hrc@max3',
      state: 'stale',
      cursorAt: CLOCK.toISOString(),
      staleSince: CLOCK.toISOString(),
      lastError: 'source silent',
    },
  ]
  const s = createThreads({
    ...w.deps,
    workstreamSeats: async (id) => {
      w.calls.push(`kernel.workstream.seats(${id})`)
      if (id !== 'W-00001') return { seats: [], feed: [], reason: 'owner_unreachable' }
      return {
        seats: [
          {
            scopeRef: taskSeat,
            node: 'max3',
            projected: true,
            effectiveStatus: 'active',
            lastActivityAt: CLOCK.toISOString(),
            ties: [{ via: 'scope', subject: 'T-00010' }],
          },
          {
            scopeRef: 'agent:cody:project:acp:task:W-00001',
            handle: 'cody@acp:W-00001',
            agentRef: 'agent:cody',
            projectRef: 'acp',
            node: 'max3',
            projected: true,
            source: 'hrc@max3',
            status: 'active',
            effectiveStatus: 'active',
            lastActivityAt: CLOCK.toISOString(),
            lag: { since: CLOCK.toISOString(), reason: 'seat read refused' },
            ties: [{ via: 'thread', subject: id }],
          },
        ],
        feed,
        reason: null,
      }
    },
  })
  const results = [
    await w.run('read own', () => s.read('W-00001')),
    await w.run('read missing', () => s.read('W-99999')),
    await w.run('read task', () => s.read('T-00010')),
    await w.run('list', () => s.list()),
    await w.run('list fixtures', () => s.list(true)),
    await w.run('completed first page', () => s.completed(null, false)),
    await w.run('detail', () => s.detail('W-00001')),
    await w.run('workspace own', () => s.workspace('W-00001')),
    await w.run('workspace bookmark', () => s.workspace('W-00002')),
    await w.run('workspace packet', () => s.workspace('W-00009', true)),
    await w.run('options', () => s.options()),
    await w.run('options acp', () => s.options('acp')),
    await w.run('creation options', () => s.creationOptions('acp')),
  ]
  const { expected, actual } = golden(join(import.meta.dir, 'golden/thread-service-reads.json'), {
    results,
    state: w.state(),
  })
  expect(actual).toEqual(expected)
})
