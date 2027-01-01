/** Characterization: the thread service's read projections (T-15333 golden master). */
import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test'
import { join } from 'node:path'
import { createThreads } from '../../src/c2/threads.js'
import type { ModuleThreadStatus, SeatState } from '../../src/seat-restart-client.js'

import { CLOCK, MABLE, OWN, golden, seededWorld } from './thread-service-world.js'

/** One thread as the kernel's c2 module answers it (praesidium-kernel modules/c2/threadstatus.py). */
function answer(
  scopeRef: string | null,
  state: SeatState = 'idle',
  kind: 'own' | 'bookmark' = 'own',
  lastActivityAt: string | null = CLOCK.toISOString()
): ModuleThreadStatus {
  const runtimeStatus = state === 'idle' ? 'ready' : null
  return {
    availability: 'complete',
    coverageEtag: 1,
    status: {
      kind: 'quiet',
      heading: 'Nothing in flight',
      questions: 0,
      openTaskCount: 0,
      workingTaskCount: 0,
      rows: [],
    },
    seat: scopeRef
      ? { scopeRef, kind, state, attention: null, canOpen: kind === 'own' || state === 'idle' }
      : { kind: 'none' },
    seats: scopeRef ? [{ scopeRef, runtimeStatus, lastActivityAt }] : [],
    observedSeat: null,
    readyToComplete: null,
  }
}

const ANSWERS: Record<string, ModuleThreadStatus> = {
  'W-00001': {
    ...answer(OWN('W-00001')),
    status: {
      kind: 'needs_you',
      heading: 'Needs you · 1 question',
      questions: 1,
      openTaskCount: 1,
      workingTaskCount: 1,
      rows: [
        {
          taskId: 'T-00010',
          project: null,
          title: 'Covered task',
          state: 'in_progress',
          seatScopeRef: OWN('T-00010'),
          seatStatus: 'busy',
          changedAt: CLOCK.toISOString(),
        },
      ],
    },
    readyToComplete: { rowId: 'ready-to-complete', draftOutcome: 'Draft outcome' },
  },
  'W-00002': answer(MABLE, 'idle', 'bookmark'),
  'W-00003': answer(OWN('W-00003'), 'no_runtime', 'own', '2026-11-30T11:30:00.000Z'),
  'W-00004': answer(OWN('W-00004'), 'no_runtime', 'own', null),
  'W-00006': answer(null),
  'W-00008': answer(null),
  'W-00009': answer('agent:vesta:project:c2:task:W-00009', 'no_runtime', 'own', null),
}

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
    threadStatus: async (ids) => {
      w.calls.push(`kernel.c2.threadStatus(${ids.join()})`)
      return Object.fromEntries(ids.map((id) => [id, ANSWERS[id] as ModuleThreadStatus]))
    },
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
