/**
 * T-16600 — phone text to a seat homed on another node. HRC finds the home and
 * runs the fenced, keyed steer there; these pin what the app is told when the
 * text was delivered, was not sent, or may have been.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HrcDomainError, type HrcErrorCode, type SteerSubmissionRequest } from 'hrc-core'

import type { AcpHrcClient } from '../src/deps.js'
import { MobileImageInputStore } from '../src/mobile-image-input-store.js'
import { withWiredServer } from './fixtures/wired-server.js'

const HOST = 'hsid-alphawin-seat'
const SESSION_REF = 'agent:mable:project:voxelworld:task:alphawin/lane:main'
const DAY_MS = 24 * 60 * 60 * 1000

const refusal = (code: string, detail: Record<string, unknown> = {}) =>
  new HrcDomainError(code as HrcErrorCode, code, detail)
const NOT_REACHED = refusal('session_home_unreachable', { deliveryEvidence: 'not_written' })
const UNKNOWN = refusal('steer_outcome_unknown')
const DELIVERED = { admission: 'admitted', runId: 'run-1', hostSessionId: HOST, generation: 2 }

let mediaDir: string
let store: MobileImageInputStore
let steers: SteerSubmissionRequest[]
let answers: unknown[]

beforeEach(() => {
  mediaDir = mkdtempSync(join(tmpdir(), 'acp-mobile-remote-input-'))
  store = new MobileImageInputStore(mediaDir)
  steers = []
  answers = []
})
afterEach(() => {
  store.close()
  rmSync(mediaDir, { recursive: true, force: true })
})

// Only `steer` exists: a local session read for a remote seat would throw.
const hrcClient = {
  steer: async (request: SteerSubmissionRequest) => {
    steers.push(request)
    const answer = answers.shift()
    if (answer instanceof Error) throw answer
    return answer
  },
} as unknown as AcpHrcClient

async function send(patch: Record<string, unknown> = {}) {
  let result = { status: 0, body: {} as Record<string, unknown> }
  await withWiredServer(
    async ({ request }) => {
      const response = await request({
        method: 'POST',
        path: `/v1/mobile/sessions/${HOST}/input`,
        body: {
          sessionRef: SESSION_REF,
          clientInputId: 'cli-1',
          text: 'hello alphawin',
          enter: true,
          fences: { expectedHostSessionId: HOST, expectedGeneration: 2 },
          sourceKind: 'remote_runtime_projection',
          ...patch,
        },
      })
      result = {
        status: response.status,
        body: (await response.json()) as Record<string, unknown>,
      }
    },
    { hrcClient, mobileImageInputStore: store }
  )
  return result
}

describe('remote mobile input', () => {
  test('sends one fenced, keyed steer as Lance and replays its acceptance', async () => {
    answers = [DELIVERED]
    const first = await send()
    expect(first).toMatchObject({ status: 200, body: { ok: true, clientInputId: 'cli-1' } })
    expect(steers).toEqual([
      {
        target: SESSION_REF,
        body: 'hello alphawin',
        origin: { principalRef: 'agent:lance' },
        idempotencyKey: `mobile-input:${HOST}:cli-1`,
        fences: { expectedHostSessionId: HOST, expectedGeneration: 2 },
      },
    ])
    expect(await send()).toEqual(first)
    expect(steers).toHaveLength(1)
    expect((await send({ text: 'something else' })).body['code']).toBe('input_conflict')
  })

  test('an unreachable home is not_admitted, and the same id sends it once the home is back', async () => {
    answers = [NOT_REACHED, DELIVERED]
    expect(await send()).toMatchObject({
      status: 503,
      body: { code: 'input_not_admitted', reason: 'session_home_unreachable' },
    })
    expect(store.lookup(HOST, 'cli-1')?.outcome.state).toBe('not_admitted')
    expect((await send()).status).toBe(200)
    expect(steers[1]).toEqual(steers[0] as SteerSubmissionRequest)
  })

  test('an uncertain input stays uncertain until the home answers for its key', async () => {
    const missed = { deliveryEvidence: 'not_written', keyLookup: 'miss' }
    answers = [UNKNOWN, NOT_REACHED, refusal('runtime_unavailable', missed), DELIVERED]
    expect(await send()).toMatchObject({ status: 409, body: { code: 'input_uncertain' } })
    // Not reaching the home now says nothing about the first attempt.
    expect((await send()).body['code']).toBe('input_uncertain')
    expect((await send()).body['code']).toBe('input_not_admitted')
    expect((await send()).status).toBe(200)
  })

  test('a rolled seat is stale_context and is not sent again', async () => {
    answers = [refusal('stale_context', { deliveryEvidence: 'not_written', keyLookup: 'miss' })]
    expect(await send()).toMatchObject({ status: 409, body: { code: 'stale_context' } })
    expect((await send()).body['code']).toBe('stale_context')
    expect(steers).toHaveLength(1)
  })

  test('an outcome the home can never settle is final, and so is a week-old one', async () => {
    answers = [refusal('runtime_unavailable', { reason: 'steer_delivery_indeterminate' }), UNKNOWN]
    expect((await send()).body).toMatchObject({ code: 'input_uncertain', final: true })
    expect((await send()).body).toMatchObject({ code: 'input_uncertain', final: true })
    expect(steers).toHaveLength(1)

    expect((await send({ clientInputId: 'cli-2' })).body['final']).toBeUndefined()
    const realNow = Date.now
    Date.now = () => realNow() + 7 * DAY_MS + 1
    try {
      expect((await send({ clientInputId: 'cli-2' })).body).toMatchObject({ final: true })
    } finally {
      Date.now = realNow
    }
    expect(steers).toHaveLength(2)
  })

  test('a lost submission may have landed, so it is uncertain and final, not refused', async () => {
    answers = [{ admission: 'admitted', disposition: { type: 'lost', reason: 'broker_gone' } }]
    expect((await send()).body).toMatchObject({
      code: 'input_uncertain',
      reason: 'broker_gone',
      final: true,
    })
    answers = [{ admission: 'rejected', reason: 'seat_closed' }]
    expect((await send({ clientInputId: 'cli-2' })).body['code']).toBe('input_refused')
  })

  test('a gateway restart during delivery leaves an input the same id can settle', async () => {
    const { promise, resolve: release } = Promise.withResolvers<unknown>()
    answers = [promise]
    const pending = send()
    while (steers.length === 0) await Bun.sleep(1)
    const restarted = new MobileImageInputStore(mediaDir)
    const interrupted = restarted.lookup(HOST, 'cli-1')
    restarted.close()
    expect(interrupted?.outcome.state).toBe('uncertain')
    release(DELIVERED)
    await pending
    answers = [DELIVERED]
    expect((await send()).status).toBe(200)
  })

  test('refuses a remote input it could not fence, without sending it', async () => {
    const noFence = await send({ fences: { expectedHostSessionId: HOST } })
    expect(noFence).toMatchObject({ status: 400, body: { code: 'invalid_fence' } })
    for (const patch of [{ sessionRef: undefined }, { enter: false }, { text: ' ' }]) {
      expect((await send(patch)).status).toBe(400)
    }
    const image = await send({ attachments: [{ uploadId: 'upload-1' }] })
    expect(image.body['code']).toBe('remote_control_unavailable')
    expect(steers).toEqual([])
  })
})
