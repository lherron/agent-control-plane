/** Characterization: thread create, mobile create and edit (T-15333 golden master). */
import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { CLOCK, CODY, LEGACY, MABLE, golden, seededWorld } from './thread-service-world.js'

beforeAll(() => setSystemTime(CLOCK))
afterAll(() => setSystemTime())

test('create, mobile create and edit', async () => {
  const w = seededWorld()
  const s = w.service()
  const own = {
    requestId: 'req-own-1',
    project: 'acp',
    agent: 'cody',
    prompt: 'Build the widget please now',
  }
  const results = [
    await w.run('edit conflict', () =>
      s.edit('W-00008', { requestId: 'edit-1', expectEtag: 9, title: 'x' })
    ),
    await w.run('edit own seat change refused', () =>
      s.edit('W-00001', { requestId: 'edit-2', expectEtag: 1, seat: CODY })
    ),
    await w.run('edit title and bind', () =>
      s.edit('W-00008', {
        requestId: 'edit-3',
        expectEtag: 1,
        title: 'Renamed',
        note: 'n',
        seat: CODY,
      })
    ),
    await w.run('edit unbind', () =>
      s.edit('W-00008', { requestId: 'edit-4', expectEtag: 2, seat: null })
    ),
    await w.run('create own seat', () => s.create(own)),
    await w.run('create own seat replay', () => s.create(own)),
    await w.run('create bookmark on busy seat', () =>
      s.create({ requestId: 'req-bm-1', project: 'acp', title: 'Bookmark busy', seat: MABLE })
    ),
    await w.run('create bookmark', () =>
      s.create({ requestId: 'req-bm-2', title: 'Bookmark free', seat: CODY })
    ),
    await w.run('create fixture title only', () =>
      s.create({
        requestId: 'req-fx-1',
        project: 'acp',
        title: 'Fixture create',
        fixture: { purpose: 'probe' },
      })
    ),
    await w.run('create refused project', () =>
      s.create({ requestId: 'req-bad-1', project: 'remote', title: 'Remote' })
    ),
    await w.run('create refused agent', () =>
      s.create({ requestId: 'req-bad-2', project: 'acp', agent: 'nope', prompt: 'x' })
    ),
    await w.run('mobile create vesta', () =>
      s.createMobile({ requestId: 'mob-1', title: 'Mobile one', note: 'mobile note one' })
    ),
    await w.run('mobile create vesta replay', () =>
      s.createMobile({ requestId: 'mob-1', title: 'Mobile one', note: 'mobile note one' })
    ),
    await w.run('mobile create fixture', () =>
      s.createMobile({
        requestId: 'mob-2',
        title: 'Mobile fixture',
        note: '',
        fixture: { purpose: 'probe' },
      })
    ),
  ]
  const { expected, actual } = golden(join(import.meta.dir, 'golden/thread-service-create.json'), {
    results,
    state: w.state(),
  })
  expect(actual).toEqual(expected)
})

test('mobile create replayed with legacy selectors reconstructs the covered create', async () => {
  const w = seededWorld()
  const s = w.service()
  const key = createHash('sha256').update('mobile-thread-create:mob-9').digest('hex').slice(0, 32)
  w.thread({
    id: 'W-00090',
    title: 'Legacy',
    description: 'first',
    covers: { container: 'P-00001' },
  })
  w.creates.set(key, { input: LEGACY, id: 'W-00090' })
  const results = [
    await w.run('mobile create mismatch with selectors', () =>
      s.createMobile({
        requestId: 'mob-9',
        title: 'Legacy',
        note: 'changed',
        selectors: { project: 'acp', agent: 'cody' },
      })
    ),
    await w.run('mobile create mismatch without selectors', () =>
      s.createMobile({ requestId: 'mob-9', title: 'Legacy', note: 'changed again' })
    ),
  ]
  const { expected, actual } = golden(
    join(import.meta.dir, 'golden/thread-service-create-legacy.json'),
    { results, state: w.state() }
  )
  expect(actual).toEqual(expected)
})
