import { describe, expect, test } from 'bun:test'

import type { HrcSessionRecord } from 'hrc-core'

import type { AcpHrcClient } from '../src/index.js'
import { type SeatRestartCall, SeatRestartRefusal } from '../src/seat-restart-client.js'
import { withWiredServer } from './fixtures/wired-server.js'

const NOW = '2026-10-14T12:00:00.000Z'
const SCOPE = 'agent:clod:project:hrc-ios:task:T-10850'
const PRIOR = 'hsid-prior'
const SUCCESSOR = 'hsid-successor'

const SESSION: HrcSessionRecord = {
  hostSessionId: PRIOR,
  scopeRef: SCOPE,
  laneRef: 'main',
  generation: 3,
  status: 'active',
  createdAt: NOW,
  updatedAt: NOW,
}

type RestartCall = { op: string; args: Record<string, unknown> }

function makeHrcClient(): AcpHrcClient {
  return { getSession: async () => SESSION } as unknown as AcpHrcClient
}

function seatRestartCall(calls: RestartCall[], refusal?: SeatRestartRefusal): SeatRestartCall {
  return async (op, args) => {
    calls.push({ op, args })
    if (refusal !== undefined) throw refusal
    return {
      outcome: 'restarted',
      scopeRef: SCOPE,
      sessionRef: `${SCOPE}/lane:main`,
      priorHostSessionId: PRIOR,
      hostSessionId: SUCCESSOR,
      generation: 4,
      launch: { status: 'started', runtimeId: 'rt-successor' },
    }
  }
}

async function restart(
  call: SeatRestartCall,
  body: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown> }> {
  return await withWiredServer(
    async ({ request, json }) => {
      const response = await request({
        method: 'POST',
        path: `/v1/mobile/sessions/${PRIOR}/restart`,
        body,
      })
      return { status: response.status, body: await json<Record<string, unknown>>(response) }
    },
    { hrcClient: makeHrcClient(), seatRestartCall: call }
  )
}

describe('POST /v1/mobile/sessions/:hostSessionId/restart', () => {
  test('passes both phone fences to cold restart', async () => {
    const calls: RestartCall[] = []

    const result = await restart(seatRestartCall(calls), {
      fences: { expectedGeneration: 3 },
    })

    expect(result.status).toBe(200)
    expect(result.body).toEqual({
      ok: true,
      priorHostSessionId: PRIOR,
      hostSessionId: SUCCESSOR,
      generation: 4,
      launch: { status: 'started', runtimeId: 'rt-successor' },
    })
    expect(calls).toEqual([
      {
        op: 'seat-restart.cold',
        args: {
          seat: `${SCOPE}/lane:main`,
          idempotencyKey: expect.any(String),
          when: 'now',
          expectedHostSessionId: PRIOR,
          expectedGeneration: 3,
        },
      },
    ])
  })

  for (const [hrcCode, mobileCode, status] of [
    ['runtime_busy', 'session_busy', 409],
    ['seat_unobservable', 'seat_unobservable', 409],
    ['stale_context', 'stale_context', 409],
    ['missing_runtime_intent', 'not_restartable', 422],
  ] as const) {
    test(`maps HRC ${hrcCode} to ${mobileCode}`, async () => {
      const calls: RestartCall[] = []
      const detail = { activeHostSessionId: SUCCESSOR, activeGeneration: 4 }

      const result = await restart(
        seatRestartCall(calls, new SeatRestartRefusal(hrcCode, `refused: ${hrcCode}`, detail)),
        { fences: { expectedGeneration: 3 } }
      )

      expect(result.status).toBe(status)
      expect(result.body['ok']).toBe(false)
      expect(result.body['code']).toBe(mobileCode)
      expect(result.body['detail']).toEqual(detail)
    })
  }

  test('maps a participant refusal to not_restartable', async () => {
    const result = await restart(
      seatRestartCall(
        [],
        new SeatRestartRefusal('runtime_unavailable', 'participant', {
          reason: 'participant_rotation_unsupported',
        })
      ),
      { fences: { expectedGeneration: 3 } }
    )

    expect(result.status).toBe(422)
    expect(result.body['code']).toBe('not_restartable')
  })

  test('a restart without fences.expectedGeneration is refused 400 before HRC is called', async () => {
    const calls: RestartCall[] = []
    const result = await restart(seatRestartCall(calls), {
      fences: {},
    })

    expect(result.status).toBe(400)
    expect(result.body).toMatchObject({
      error: {
        message: 'fences.expectedGeneration is required',
        details: { field: 'fences.expectedGeneration' },
      },
    })
    expect(calls).toHaveLength(0)
  })
})
