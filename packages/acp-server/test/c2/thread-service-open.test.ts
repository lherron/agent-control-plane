/** Characterization: desktop, mobile and Vesta opens plus proposal steer (T-15333 golden master). */
import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test'
import { join } from 'node:path'

import { createThreads } from '../../src/c2/threads.js'
import { CLOCK, OWN, golden, seededWorld } from './thread-service-world.js'

beforeAll(() => setSystemTime(CLOCK))
afterAll(() => setSystemTime())

test('open, navigable open, Vesta open and steer', async () => {
  const w = seededWorld()
  const s = w.service()
  const results = [
    await w.run('open running', () => s.open('W-00001', 'open-1')),
    await w.run('open resumes parked', () => s.open('W-00003', 'open-2')),
    await w.run('open starts unstarted', () => s.open('W-00004', 'open-3')),
    await w.run('open unbound refused', () => s.open('W-00008', 'open-4')),
    await w.run('open closed refused', () => s.open('W-00005', 'open-5')),
    await w.run('navigable own', () => s.openNavigable('W-00001', 'nav-1')),
    await w.run('navigable own replay', () => s.openNavigable('W-00001', 'nav-1')),
    await w.run('navigable request conflict', () => s.openNavigable('W-00003', 'nav-1')),
    await w.run('navigable bookmark', () => s.openNavigable('W-00002', 'nav-2')),
    await w.run('navigable no seat', () => s.openNavigable('W-00008', 'nav-3')),
    await w.run('navigable closed', () => s.openNavigable('W-00005', 'nav-4')),
    await w.run('vesta open companion', () => s.openVestaNavigable('W-00001', 'ves-1')),
    await w.run('vesta open companion replay', () => s.openVestaNavigable('W-00001', 'ves-1')),
    await w.run('vesta open working seat', () => s.openVestaNavigable('W-00009', 'ves-2')),
    await w.run('vesta open bad id', () => s.openVestaNavigable('T-00010', 'ves-3')),
    await w.run('steer own', () => s.steerProposal('W-00001', OWN('W-00001'), 'steer-1', 'Do it')),
    await w.run('steer wrong scope', () =>
      s.steerProposal('W-00001', OWN('W-00003'), 'steer-2', 'Do it')
    ),
  ]
  const { expected, actual } = golden(join(import.meta.dir, 'golden/thread-service-open.json'), {
    results,
    state: w.state(),
  })
  expect(actual).toEqual(expected)
})

test('a Vesta open adopts a first start another caller admitted while it was reading', async () => {
  const w = seededWorld()
  const scope = 'agent:vesta:project:c2:task:W-00001'
  const hrc = w.deps.hrcClient as NonNullable<typeof w.deps.hrcClient>
  const raced = new Proxy(hrc, {
    get(target, key) {
      if (key !== 'listRuns') return Reflect.get(target, key)
      return async (query: Parameters<typeof hrc.listRuns>[0]) => {
        const invoke = hrc.invoke as NonNullable<typeof hrc.invoke>
        await hrc.ensureTarget?.({ sessionRef: `${scope}/lane:main` } as never)
        await invoke({
          target: `${scope}/lane:main`,
          idempotencyKey: 'c2-thread-vesta-initial-W-00001',
        } as never)
        return hrc.listRuns(query)
      }
    },
  })
  const s = createThreads({ ...w.deps, hrcClient: raced })
  const opened = await s.openVestaNavigable('W-00001', 'ves-raced')
  expect(opened).toMatchObject({ ok: true, outcome: 'started', seatScopeRef: scope })
  expect(w.state().runs).toHaveLength(1)
  expect(await s.openVestaNavigable('W-00001', 'ves-raced')).toMatchObject({
    ok: true,
    replayed: true,
  })
})
