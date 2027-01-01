/**
 * Resume an earlier session in place of the live one (T-18566). The kernel here answers as
 * the receipts of HRC's contract do; the isolated runs in the task's artifacts use the real one.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { type Server, createServer } from 'node:net'
import type { HrcSessionRecord } from 'hrc-core'

import type { AcpHrcClient } from '../src/deps.js'
import { createMobileAuthStore } from '../src/mobile-auth/store.js'
import { withWiredServer } from './fixtures/wired-server.js'

const scopeRef = 'agent:cody:project:agent-spaces'
const sessionRef = `${scopeRef}/lane:main`
const AT = '2027-01-01T12:00:00.000Z'

type Reply = { result: unknown } | { error: object } | 'lost'
const live = process.env['PRAESIDIUM_KERNEL_SOCKET']
let server: Server | undefined
afterEach(() => {
  server?.close()
  server = undefined
  if (live === undefined) Reflect.deleteProperty(process.env, 'PRAESIDIUM_KERNEL_SOCKET')
  else process.env['PRAESIDIUM_KERNEL_SOCKET'] = live
})

/** A kernel that gives one reply to every call, or refuses the connection without one. */
async function kernel(reply?: Reply) {
  const path = `/tmp/sr-${randomUUID().slice(0, 8)}.sock`
  process.env['PRAESIDIUM_KERNEL_SOCKET'] = path
  const calls: { op: string; args: Record<string, unknown> }[] = []
  if (reply === undefined) return calls
  server = createServer((socket) => {
    socket.on('data', (line) => {
      const { op, args } = JSON.parse(String(line))
      calls.push({ op, args })
      if (reply === 'lost') return void socket.destroy()
      const body = 'error' in reply ? { ok: false, ...reply } : { ok: true, ...reply }
      socket.end(`${JSON.stringify(body)}\n`)
    })
  })
  await new Promise<void>((resolve) => server?.listen(path, resolve))
  return calls
}

const requestId = 'r-1'
const resumed = { hostSessionId: 'hsid-180', generation: 180 }
const stopped = { hostSessionId: 'hsid-181', generation: 181 }
const session = {
  scopeRef,
  laneRef: 'main',
  sessionRef,
  hostSessionId: 'hsid-182',
  generation: 182,
  nodeId: 'max3',
  runtimeId: 'rt-182',
}
const started = { requestId, outcome: 'started', resumed, stopped, session }
const refused = (code: string, more = {}) => ({
  result: { requestId, outcome: 'refused', code, message: 'no', ...more },
})

async function act(body: Record<string, unknown> = {}, hrcClient = {} as AcpHrcClient) {
  let out: { status: number; body: unknown } | undefined
  await withWiredServer(
    async ({ request }) => {
      const answer = await request({
        method: 'POST',
        path: '/v2/mobile/sessions/hsid-180/resume',
        body: { requestId, sessionRef, generation: 180, replaces: stopped, ...body },
      })
      out = { status: answer.status, body: await answer.json() }
    },
    { hrcClient }
  )
  return out
}
async function read(query = 'generation=180') {
  let out: { status: number; body: unknown } | undefined
  await withWiredServer(
    async ({ request }) => {
      const answer = await request({
        method: 'GET',
        path: `/v2/mobile/sessions/hsid-180/resume/requests/${requestId}?sessionRef=${encodeURIComponent(sessionRef)}&${query}`,
      })
      out = { status: answer.status, body: await answer.json() }
    },
    { hrcClient: {} as AcpHrcClient }
  )
  return out
}
const unknown = { status: 202, body: { ok: false, outcome: 'unknown', requestId } }

describe('resuming an earlier session', () => {
  test('names both sessions once, as Lance, and returns the new one', async () => {
    const calls = await kernel({ result: started })
    const { requestId: _, ...rest } = started
    expect(await act()).toEqual({ status: 200, body: { ok: true, requestId, ...rest } })
    expect(calls).toEqual([
      {
        op: 'seat-restart.resume',
        args: {
          seat: sessionRef,
          requestId,
          resume: resumed,
          stop: stopped,
          caller: { principalRef: 'agent:lance', via: 'acp' },
        },
      },
    ])
  })

  test('sends no stop when nothing is to be stopped', async () => {
    const { stopped: _, ...receipt } = started
    const calls = await kernel({ result: receipt })
    expect((await act({ replaces: undefined }))?.status).toBe(200)
    expect(calls[0]?.args).not.toHaveProperty('stop')
  })

  test('reading a receipt only reconciles', async () => {
    const calls = await kernel({ result: started })
    expect((await read())?.status).toBe(200)
    expect(calls.map(({ args }) => args)).toEqual([
      {
        seat: sessionRef,
        requestId,
        reconcile: true,
        caller: { principalRef: 'agent:lance', via: 'acp' },
      },
    ])
  })

  test('a start that failed names the session it stopped', async () => {
    const failed = { requestId, outcome: 'start_failed', code: 'launch_failed', message: 'no' }
    await kernel({ result: { ...failed, stopped } })
    expect(await act()).toEqual({ status: 503, body: { ok: false, ...failed, stopped } })
  })

  test.each([
    ['stale_context', 409],
    ['continued_later', 409],
    ['idempotency_key_conflict', 409],
    ['not_authorized', 403],
    ['invalid_input', 400],
    ['seat_home_unreachable', 503],
    ['no_resumable_continuation', 422],
    ['something_new', 422],
  ])('a receipt refused with %s is %i', async (code, status) => {
    const currentSession = { ...session, runtimeId: undefined }
    await kernel(refused(code, { currentSession }))
    const body = { ok: false, outcome: 'refused', requestId, code, message: 'no', currentSession }
    expect(await act()).toEqual({ status, body: JSON.parse(JSON.stringify(body)) })
  })

  test("the module's own refusals, and only those, are refusals", async () => {
    const error = (code: string, details = {}) => ({ error: { code, message: 'no', details } })
    await kernel(error('idempotency_key_conflict'))
    expect((await act())?.status).toBe(409)
    for (const reply of [
      error('call_timeout'),
      error('owner_error'),
      error('request_not_found'),
      error('program_unavailable', { effect: 'unknown' }),
    ]) {
      server?.close()
      await kernel(reply)
      expect(await act()).toEqual(unknown)
    }
  })

  test('a kernel that never took the request is unavailable, but a read of it stays unknown', async () => {
    for (const reply of [
      undefined,
      { error: { code: 'unknown_operation', message: 'no' } },
      { error: { code: 'program_unavailable', message: 'no' } },
    ]) {
      server?.close()
      await kernel(reply)
      expect(await act()).toMatchObject({
        status: 503,
        body: { ok: false, outcome: 'refused', requestId, code: 'resume_unavailable' },
      })
      expect(await read()).toEqual(unknown)
    }
  })

  test('a request HRC never recorded is 404 on the read', async () => {
    await kernel({ error: { code: 'request_not_found', message: 'no' } })
    expect(await read()).toEqual({
      status: 404,
      body: { ok: false, outcome: 'refused', code: 'request_not_found', requestId },
    })
  })

  test('a lost reply or an answer that does not fit is unknown, and is not sent again', async () => {
    const replies: Reply[] = [
      'lost',
      { result: null },
      { result: { requestId, outcome: 'unknown' } },
      { result: { ...started, requestId: 'r-2' } },
      { result: { ...started, resumed: stopped } },
      { result: { ...started, resumed: undefined } },
      { result: { ...started, stopped: { ...stopped, generation: 179 } } },
      { result: { ...started, session: { ...session, hostSessionId: 'hsid-180' } } },
      { result: { ...started, session: { ...session, generation: 180 } } },
      { result: { ...started, session: { ...session, runtimeId: undefined } } },
      { result: { ...started, session: { ...session, scopeRef: `${scopeRef}:task:T-1` } } },
      { result: { ...started, session: { ...session, laneRef: 'side' } } },
      { result: { requestId, outcome: 'refused' } },
    ]
    for (const reply of replies) {
      server?.close()
      const calls = await kernel(reply)
      expect(await act()).toEqual(unknown)
      expect(calls).toHaveLength(1)
    }
  })

  test("an unsettled outcome keeps HRC's reason", async () => {
    const why = { code: 'stop_unconfirmed', message: 'not ended yet' }
    await kernel({ result: { requestId, outcome: 'unknown', stopped, ...why } })
    const expected = { status: 202, body: { ok: false, outcome: 'unknown', requestId, ...why } }
    expect(await act()).toEqual(expected)
    expect(await read()).toEqual(expected)
  })

  test('a malformed request never reaches the kernel', async () => {
    const calls = await kernel({ result: started })
    for (const body of [
      { requestId: ' ' },
      { sessionRef: 'bad' },
      { sessionRef: undefined },
      { generation: 0 },
      { generation: '180' },
      { replaces: null },
      { replaces: { hostSessionId: 'hsid-181' } },
    ])
      expect((await act(body))?.status).toBe(400)
    expect((await read('generation=x'))?.status).toBe(400)
    expect(calls).toHaveLength(0)
  })
})

describe('the generations list', () => {
  const row = (generation: number, status: string) =>
    ({
      hostSessionId: `hsid-${generation}`,
      scopeRef,
      laneRef: 'main',
      generation,
      status,
      createdAt: AT,
      updatedAt: AT,
    }) as HrcSessionRecord
  const context = {
    usedTokens: 507348,
    windowTokens: 1000000,
    model: { id: 'claude-opus-5-6', source: 'provider-response' },
    observedAt: AT,
  }
  const owner = {
    scopeRef,
    laneRef: 'main',
    nodeId: 'max3',
    current: { ...session, hostSessionId: 'hsid-4', generation: 4, working: true },
    generations: [
      {
        hostSessionId: 'hsid-4',
        generation: 4,
        canResume: false,
        reason: 'current',
        endedAt: null,
      },
      { hostSessionId: 'hsid-3', generation: 3, canResume: false, reason: 'no_turns', endedAt: AT },
      {
        hostSessionId: 'hsid-2',
        generation: 2,
        canResume: true,
        context,
        endedAt: AT,
        continues: { hostSessionId: 'hsid-1', generation: 1 },
      },
      // Another session under a number the list also has.
      { hostSessionId: 'hsid-other', generation: 1, canResume: true, endedAt: AT },
    ],
  }
  const client = (listSessionGenerations?: unknown) =>
    ({
      listSessions: async () => [
        row(4, 'active'),
        row(3, 'archived'),
        row(2, 'archived'),
        row(1, 'archived'),
      ],
      getHealth: async () => ({ ok: true }),
      listSessionGenerations,
    }) as unknown as AcpHrcClient
  const path = `/v1/mobile/session-generations?sessionRef=${encodeURIComponent(sessionRef)}`

  async function list(hrcClient: AcpHrcClient, scope?: string) {
    const mobileAuthStore = createMobileAuthStore()
    const { code } = mobileAuthStore.mintPairingCode(scope)
    const device = mobileAuthStore.redeemPairingCode(code, 'test', scope)
    if (scope === 'api:foundry-ui' && device)
      mobileAuthStore.setDeviceSessions(device.device.deviceId, true)
    let out: { list: Record<string, unknown>; sessionResume: unknown } | undefined
    await withWiredServer(
      async ({ request }) => {
        const headers = { authorization: `Bearer ${device?.token}` }
        const health = await (
          await request({ method: 'GET', path: '/v1/mobile/health', headers })
        ).json()
        out = {
          list: await (await request({ method: 'GET', path, headers })).json(),
          sessionResume: health.capabilities.sessionResume,
        }
      },
      { hrcClient, mobileAuthStore }
    )
    if (out === undefined) throw new Error('no answer')
    return out
  }

  test("adds HRC's facts to the rows they belong to", async () => {
    const asked: unknown[] = []
    const plain = await list(client())
    const full = await list(
      client(async (query: unknown) => {
        asked.push(query)
        return owner
      })
    )
    expect(asked).toEqual([{ scopeRef, laneRef: 'main', limit: 20 }])
    const [four, three, two, one] = plain.list['generations'] as object[]
    expect(full).toEqual({
      sessionResume: true,
      list: {
        ...plain.list,
        current: { hostSessionId: 'hsid-4', generation: 4, working: true },
        generations: [
          { ...four, resume: { available: false, reason: 'current' } },
          { ...three, resume: { available: false, reason: 'no_turns' }, empty: true },
          {
            ...two,
            resume: { available: true, context },
            continues: { hostSessionId: 'hsid-1', generation: 1 },
          },
          one,
        ],
      },
    })
  })

  test('an app key sees the breaks but not the action', async () => {
    for (const scope of ['api:vox', 'api:foundry-ui']) {
      const plain = await list(client())
      const app = await list(
        client(async () => owner),
        scope
      )
      const [four, three, two, one] = plain.list['generations'] as object[]
      expect(app).toEqual({
        sessionResume: false,
        list: {
          ...plain.list,
          generations: [
            four,
            { ...three, empty: true },
            { ...two, continues: { hostSessionId: 'hsid-1', generation: 1 } },
            one,
          ],
        },
      })
    }
  })

  test('answers as before when HRC refuses or sends something else', async () => {
    const plain = await list(client())
    for (const answer of [
      async () => {
        throw new Error('404')
      },
      async () => ({ generations: 'none' }),
      async () => null,
      async () => ({ generations: [null, { hostSessionId: 'hsid-2', generation: 2 }] }),
    ])
      expect((await list(client(answer))).list).toEqual(plain.list)
  })
})
