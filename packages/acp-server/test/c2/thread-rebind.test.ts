/** Moving a thread's own Vesta seat out of c2 (R-01177, T-16332). */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { setSystemTime } from 'bun:test'

import { CLOCK, seededWorld } from './thread-service-world.js'

beforeAll(() => setSystemTime(CLOCK))
afterAll(() => setSystemTime())

const OLD = 'agent:vesta:project:c2:task:W-00011'
const NEW = 'agent:vesta:project:hrc-ios:task:W-00011'

/** A permanent nits thread: own Vesta seat and companion both in c2, idle runtime, bound work. */
function nitsWorld(runtimeStatus = 'ready') {
  const w = seededWorld()
  w.thread({ id: 'W-00011', title: 'HRC Mobile nits', covers: { container: 'P-00001' } })
  w.putExt('W-00011', 'seat', { scopeRef: OLD, mobileInitial: false, coverageFromOwner: true })
  w.putExt('W-00011', 'vesta', { v: 1, role: 'companion', scopeRef: OLD })
  w.runtime(w.session({ scopeRef: OLD }), runtimeStatus)
  w.bind(OLD, 'W-00011')
  return w
}

test('rebind moves the seat and companion, then attaches work once the new seat exists', async () => {
  const w = nitsWorld()
  const s = w.service()

  const first = (await s.rebind('W-00011', { seat: NEW, expectEtag: 1 })) as Record<string, unknown>
  expect(first).toMatchObject({
    ok: true,
    outcome: 'rebound',
    from: OLD,
    seatScopeRef: NEW,
    companion: 'moved',
    oldWorkCleared: true,
    workAttached: false,
  })
  expect(w.ext.get('W-00011|seat')?.body).toEqual({
    scopeRef: NEW,
    mobileInitial: false,
    coverageFromOwner: true,
  })
  expect(w.ext.get('W-00011|vesta')?.body['scopeRef']).toBe(NEW)
  expect(w.work.get(OLD)?.work).toEqual({ kind: 'none' })

  // The new seat is summoned; a repeat call puts the thread's work on it and rewrites nothing.
  w.runtime(w.session({ scopeRef: NEW }))
  const second = (await s.rebind('W-00011', { seat: NEW, expectEtag: 1 })) as Record<
    string,
    unknown
  >
  expect(second).toMatchObject({
    ok: true,
    outcome: 'already_bound',
    companion: 'unchanged',
    workAttached: true,
  })
  expect(w.ext.get('W-00011|vesta')?.etag).toBe(2)
  expect(w.work.get(NEW)?.work).toEqual({ kind: 'workstream', workstreamId: 'W-00011' })
})

test('after a rebind, Ask Vesta opens the moved seat and never revives the c2 one', async () => {
  const w = nitsWorld()
  const s = w.service()
  await s.rebind('W-00011', { seat: NEW, expectEtag: 1 })
  w.runtime(w.session({ scopeRef: NEW }))
  await s.rebind('W-00011', { seat: NEW, expectEtag: 1 })
  const sessionsBefore = w.state().sessions.filter((x) => x.scopeRef === OLD).length

  const opened = (await s.openVestaNavigable('W-00011', 'ves-moved')) as Record<string, unknown>
  expect(opened['seatScopeRef']).toBe(NEW)
  expect(w.state().sessions.filter((x) => x.scopeRef === OLD).length).toBe(sessionsBefore)
  expect(w.ext.get('W-00011|vesta')?.body['scopeRef']).toBe(NEW)
})

test('rebind refuses a stale fence, a busy old seat, another agent and another thread', async () => {
  const stale = (await nitsWorld()
    .service()
    .rebind('W-00011', { seat: NEW, expectEtag: 7 })) as Record<string, unknown>
  expect(stale).toMatchObject({ ok: false, outcome: 'conflict', seatEtag: 1 })

  const busyWorld = nitsWorld('busy')
  const busy = (await busyWorld
    .service()
    .rebind('W-00011', { seat: NEW, expectEtag: 1 })) as Record<string, unknown>
  expect(busy).toMatchObject({ ok: false, reason: 'old_seat_busy' })
  expect(busyWorld.ext.get('W-00011|seat')?.body['scopeRef']).toBe(OLD)

  const s = nitsWorld().service()
  await expect(
    s.rebind('W-00011', { seat: 'agent:cody:project:hrc-ios:task:W-00011', expectEtag: 1 })
  ).rejects.toThrow('seat_agent_must_match')
  await expect(
    s.rebind('W-00011', { seat: 'agent:vesta:project:hrc-ios:task:W-00012', expectEtag: 1 })
  ).rejects.toThrow('seat_must_be_dedicated_scope_for_thread')
  await expect(
    s.rebind('W-00008', { seat: 'agent:vesta:project:x:task:W-00008', expectEtag: 1 })
  ).rejects.toThrow('no_own_seat')
})

test('a thread with no moved seat still resolves its Vesta to c2', async () => {
  const w = seededWorld()
  const opened = (await w.service().openVestaNavigable('W-00001', 'ves-default')) as Record<
    string,
    unknown
  >
  expect(opened['seatScopeRef']).toBe('agent:vesta:project:c2:task:W-00001')
})

test('a repeat call moves a companion an interrupted first call left behind', async () => {
  const w = nitsWorld()
  w.putExt('W-00011', 'seat', { scopeRef: NEW, mobileInitial: false, coverageFromOwner: true })
  const result = (await w.service().rebind('W-00011', { seat: NEW, expectEtag: 1 })) as Record<
    string,
    unknown
  >
  expect(result).toMatchObject({ ok: true, outcome: 'already_bound', companion: 'moved' })
  expect(w.ext.get('W-00011|vesta')?.body['scopeRef']).toBe(NEW)
})
