import { expect, setSystemTime, test } from 'bun:test'
import { openInterfaceStore } from 'acp-interface-store'
import { openAcpStateStore } from 'acp-state-store'
import { createAcpServer } from '../src/create-acp-server.js'
import { Foundry, FoundryRefusal } from '../src/fitkit/foundry.js'
import { createMobileAuthStore } from '../src/mobile-auth/store.js'

const PHONE = '/v2/mobile/fitkit/measurements'
const fleet = {
  as_of: '2026-12-31T18:00:10.000Z',
  time_zone: 'America/Chicago',
  open_findings: 0,
  projects: [
    {
      project: 'a',
      state: 'online',
      measured_at: '2026-12-31T17:59:00.000Z',
      stale: false,
      recorded: true,
      open_findings: 0,
      checks: [],
      review_due: [],
      waivers: [],
      plays: [],
    },
  ],
  checks: [],
  issues: [],
  history: {
    as_of: '2026-12-31T18:00:10.000Z',
    complete: true,
    reason: null,
    daily_open: [],
    daily_flow: [],
    weekly_flow: [],
    attempts: { complete: true, week: {}, timeline: [] },
  },
}

function setup() {
  const calls: Array<{ operation: string; args: Record<string, unknown> }> = []
  const owner = { away: false }
  const foundry = new Foundry(async (operation, args) => {
    calls.push({ operation, args: args as Record<string, unknown> })
    if (owner.away) throw new FoundryRefusal('owner_unavailable')
    const result = operation === 'fitkit.fleet' ? fleet : { results: [{ status: 'waived' }] }
    return JSON.stringify({ kind: 'success', result })
  })
  const mobileAuthStore = createMobileAuthStore()
  const scope = 'api:foundry-ui'
  const paired = mobileAuthStore.redeemPairingCode(
    mobileAuthStore.mintPairingCode(scope).code,
    'phone',
    scope
  )
  const server = createAcpServer({
    foundry,
    mobileAuthStore,
    interfaceStore: openInterfaceStore({ dbPath: ':memory:' }),
    stateStore: openAcpStateStore({ dbPath: ':memory:' }),
  })
  const send = (
    path: string,
    { body, token = paired?.token, peer = '127.0.0.1', listenerHost = '127.0.0.1' } = {} as {
      body?: object
      token?: string | null
      peer?: string
      listenerHost?: string
    }
  ) =>
    server.handler(
      new Request(`http://localhost${path}`, {
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      }),
      { peer: { address: peer }, listenerHost }
    )
  return { send, calls, owner, deviceId: paired?.device.deviceId }
}

const finding = { project: 'a', check: 'file-loc', subject: 'a.ts' }
const waiver = { findings: [finding], reason: 'later', reviewAfterDays: 365 }

test('a write needs a paired phone and names it to Foundry', async () => {
  const { send, calls, deviceId } = setup()
  expect((await send(`${PHONE}/waive`, { body: waiver, token: null })).status).toBe(401)
  expect(calls).toEqual([])
  const response = await send(`${PHONE}/waive`, { body: waiver })
  expect(await response.json()).toEqual({ results: [{ ...finding, status: 'waived' }] })
  expect(calls).toEqual([
    {
      operation: 'fitkit.waive',
      args: { findings: [finding], reason: 'later', review_after_days: 365, by: deviceId },
    },
  ])
})

test('a waiver lasts at most 365 days', async () => {
  const { send, calls } = setup()
  for (const reviewAfterDays of [366, -1, 1.5]) {
    const response = await send(`${PHONE}/waive`, { body: { ...waiver, reviewAfterDays } })
    expect(response.status).toBe(400)
  }
  expect(calls).toEqual([])
})

test('taskboard routes answer only local and tailnet callers', async () => {
  const { send } = setup()
  const status = async (peer: string, listenerHost: string) =>
    (await send('/v1/fitkit/standups', { peer, listenerHost })).status
  expect(await status('127.0.0.1', '127.0.0.1')).toBe(200)
  expect(await status('100.64.0.1', '100.73.60.81')).toBe(200)
  expect(await status('192.168.1.5', '100.73.60.81')).toBe(403)
  expect(await status('100.64.0.1', '127.0.0.1')).toBe(403)
})

test('while Foundry is away a route gives its last answer as stale, or 503 without one', async () => {
  const { send, owner } = setup()
  try {
    setSystemTime(new Date('2026-12-31T18:00:00Z'))
    await send(PHONE)
    await send('/v1/fitkit/standups')
    owner.away = true
    setSystemTime(new Date('2026-12-31T18:00:03Z'))
    expect(await (await send(PHONE)).json()).toMatchObject({
      snapshotAt: fleet.as_of,
      historyCoverage: { state: 'partial', reason: 'history_unavailable' },
      projects: [{ project: 'a', readAt: '2026-12-31T17:59:00.000Z', stale: true }],
    })
    const standups = await send('/v1/fitkit/standups')
    expect([standups.status, standups.headers.get('x-fitkit-stale')]).toEqual([200, 'registry'])
  } finally {
    setSystemTime()
  }
  const phone = await send(`${PHONE}/projects/a`)
  expect([phone.status, await phone.json()]).toEqual([
    503,
    { ok: false, code: 'fitkit_snapshot_unavailable' },
  ])
  const taskboard = await send('/v1/fitkit/overview')
  expect([taskboard.status, await taskboard.json()]).toMatchObject([
    503,
    { details: { code: 'fitkit_owner_unavailable' } },
  ])
  const failed = await send(`${PHONE}/waive`, { body: waiver })
  expect(await failed.json()).toEqual({
    results: [{ ...finding, status: 'failed', code: 'owner_unavailable' }],
  })
})
