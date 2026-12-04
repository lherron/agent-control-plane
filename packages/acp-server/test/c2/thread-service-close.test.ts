/** Characterization: thread close and reopen (T-15333 golden master). */
import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test'
import { join } from 'node:path'

import { sequenceThread } from '../../src/c2/thread-sequence.js'
import { CLOCK, golden, seededWorld } from './thread-service-world.js'

beforeAll(() => setSystemTime(CLOCK))
afterAll(() => setSystemTime())

test('close own, bookmarked and unbound threads; reopen and resume', async () => {
  const w = seededWorld()
  w.putExt('W-00001', 'vesta', {
    v: 1,
    role: 'companion',
    scopeRef: 'agent:vesta:project:c2:task:W-00001',
  })
  w.runtime(w.session({ scopeRef: 'agent:vesta:project:c2:task:W-00001' }))
  const s = w.service()
  const close = async (...args: Parameters<typeof s.close>) => {
    const result = await s.close(...args)
    // Capture both the returned close and the deferred wake's owner calls.
    await new Promise<void>((resolve) => setImmediate(resolve))
    const home = w.deps.hrcClient
    if (!home) throw new Error('the close test requires its HRC home')
    await sequenceThread(home, args[0], async () => {})
    return result
  }
  const results = [
    await w.run('close conflict', () => close('W-00001', { requestId: 'c-0', expectEtag: 7 })),
    await w.run('close own workspace', () =>
      close('W-00001', { requestId: 'c-1', expectEtag: 1, outcome: 'Shipped' }, { workspace: true })
    ),
    await w.run('close own workspace replay', () =>
      close('W-00001', { requestId: 'c-1', expectEtag: 1, outcome: 'Shipped' }, { workspace: true })
    ),
    await w.run('close bookmarked', () =>
      close('W-00002', { requestId: 'c-2', expectEtag: 1, outcome: '  ' })
    ),
    await w.run('close unbound', () =>
      close('W-00008', { requestId: 'c-3', expectEtag: 1, outcome: 'meh' })
    ),
    await w.run('reopen stale etag', () =>
      s.reopen('W-00005', { requestId: 'r-0', expectEtag: 4 })
    ),
    await w.run('reopen open thread', () =>
      s.reopen('W-00003', { requestId: 'r-1', expectEtag: 1 })
    ),
    await w.run('reopen resumes', () => s.reopen('W-00005', { requestId: 'r-2', expectEtag: 1 })),
    await w.run('reopen replay', () => s.reopen('W-00005', { requestId: 'r-2', expectEtag: 1 })),
    await w.run('reopen closed own', () =>
      s.reopen('W-00001', { requestId: 'r-3', expectEtag: 2 })
    ),
    await w.run('reopen unbound', () => s.reopen('W-00008', { requestId: 'r-4', expectEtag: 2 })),
  ]
  const state = w.state()
  // The recorded HRC calls already compare the exact dispatch keys.
  const runs = state.runs.map(({ dispatchIdempotencyKey, ...run }) => {
    expect(dispatchIdempotencyKey).toMatch(/^[a-f0-9]{64}$/)
    return run
  })
  const { expected, actual } = golden(join(import.meta.dir, 'golden/thread-service-close.json'), {
    results,
    state: { ...state, runs },
  })
  expect(actual).toEqual(expected)
})
