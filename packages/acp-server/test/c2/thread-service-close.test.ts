/** Characterization: thread close and reopen (T-15333 golden master). */
import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test'
import { join } from 'node:path'

import { recoverThreadCloseCleanup } from '../../src/c2/thread-close.js'
import { sequenceThread } from '../../src/c2/thread-sequence.js'
import { CLOCK, createWorld, golden, seededWorld } from './thread-service-world.js'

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
  for (const runtime of w.state().runtimes) runtime.createdAt = '2026-11-30T11:00:00.000Z'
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

test('close acknowledges the owner commit before clearing a bookmark and replays once', async () => {
  const w = createWorld()
  const scope = 'agent:cody:project:c2'
  w.thread({ id: 'W-00009', title: 'Disposable bookmark close' })
  w.runtime(w.session({ scopeRef: scope })).createdAt = '2026-11-30T11:00:00.000Z'
  w.bind(scope, 'W-00009')
  const s = w.service()
  const body = { requestId: 'bookmark-close', expectEtag: 1, outcome: 'Done' }
  const first = await s.close('W-00009', body, { workspace: true })
  expect(first).toMatchObject({ ok: true, closed: true, cleanup: { status: 'pending' } })
  expect(w.work.get(scope)?.work).toEqual({ kind: 'workstream', workstreamId: 'W-00009' })
  expect(await s.close('W-00009', body, { workspace: true })).toEqual(first)
  await new Promise<void>((resolve) => setImmediate(resolve))
  const home = w.deps.hrcClient
  if (!home) throw new Error('the close test requires its HRC home')
  await sequenceThread(home, 'W-00009', async () => {})
  expect(w.work.get(scope)).toEqual({ work: { kind: 'none' }, workEtag: 2 })
  expect(await s.close('W-00009', body, { workspace: true })).toEqual(first)
  expect(
    w.state().rooms.filter((row) => row['idempotencyKey'] === `bookmark-close:closed:${scope}`)
  ).toHaveLength(1)
})

test('recover a close whose journaled cleanup could not finish', async () => {
  const w = createWorld()
  const id = 'W-00010'
  const scope = 'agent:cody:project:c2'
  const home = w.deps.hrcClient
  const journal = w.deps.interfaceStore?.c2ThreadRequests
  if (!home || !journal) throw new Error('the close test requires its HRC home and journal')
  w.thread({ id, title: 'Recover unfinished bookmark cleanup' })
  w.runtime(w.session({ scopeRef: scope })).createdAt = '2026-11-30T11:00:00.000Z'
  w.bind(scope, id)
  const listSessions = home.listSessions
  home.listSessions = async (filter) => {
    if (!filter?.scopeRef) throw new Error('hrc_unavailable')
    return listSessions(filter)
  }

  const response = await w.service().close(id, { requestId: 'recover-close', expectEtag: 1 })
  expect(response).toMatchObject({ ok: true, closed: true })
  await new Promise<void>((resolve) => setImmediate(resolve))
  await sequenceThread(home, id, async () => {})
  expect(w.work.get(scope)?.work).toEqual({ kind: 'workstream', workstreamId: id })
  expect(journal.pending('close-cleanup:')).toHaveLength(1)

  home.listSessions = listSessions
  recoverThreadCloseCleanup(w.deps)
  await new Promise<void>((resolve) => setImmediate(resolve))
  await sequenceThread(home, id, async () => {})
  expect(w.work.get(scope)).toEqual({ work: { kind: 'none' }, workEtag: 2 })
  expect(journal.pending('close-cleanup:')).toHaveLength(0)
  expect(
    w.state().rooms.filter((row) => row['idempotencyKey'] === `recover-close:closed:${scope}`)
  ).toHaveLength(1)
})

test('closing a fixture thread wakes Vesta only when the close asks', async () => {
  const w = createWorld()
  const home = w.deps.hrcClient
  if (!home) throw new Error('the close test requires its HRC home')
  const closeFixture = async (id: string, wakeVesta?: boolean) => {
    w.thread({ id, title: 'Acceptance fixture', labels: ['acp-thread-fixture'] })
    w.putExt(id, 'fixture', { v: 1, purpose: 'probe', by: 'agent:lance' })
    const body = { requestId: `close-${id}`, expectEtag: 1, outcome: 'Done', wakeVesta }
    const first = await w.service().close(id, body, { workspace: true })
    const settle = async () => {
      await new Promise<void>((resolve) => setImmediate(resolve))
      await sequenceThread(home, id, async () => {})
    }
    await settle()
    // A replay of the same request must reach the same decision.
    expect(await w.service().close(id, body, { workspace: true })).toEqual(first)
    await settle()
    const vesta = `agent:vesta:project:c2:task:${id}`
    return { first, runs: w.state().runs.filter((run) => run.scopeRef === vesta).length }
  }

  const quiet = await closeFixture('W-00011')
  expect(quiet.first).toMatchObject({ ok: true, closed: true, cleanup: { status: 'pending' } })
  expect(quiet.first).not.toHaveProperty('vestaWake')
  expect(quiet.runs).toBe(0)

  const asked = await closeFixture('W-00012', true)
  expect(asked.first).toMatchObject({ ok: true, closed: true, vestaWake: { status: 'pending' } })
  expect(asked.runs).toBe(1)
})
