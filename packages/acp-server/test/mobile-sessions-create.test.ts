import { describe, expect, spyOn, test } from 'bun:test'
import type { MobileImageInputStore } from '../src/mobile-image-input-store.js'
import {
  BASE_SCOPE_REF,
  BASE_SESSION_REF,
  CLAIMED_SESSION_REF,
  REQUEST_ID,
  createMobileSessionHrcClient,
  summonRefusal,
  summoned,
  withMobileSessionServer,
} from './fixtures/mobile-session-creation.js'

const UPLOADS = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002']
const uploads = {
  routeImagePath: (_scope: string, id: string) => `/uploads/${id}.png`,
} as unknown as MobileImageInputStore

describe('POST /v1/mobile/sessions', () => {
  test('an older build starts the first free seat of the roster with one summon', async () => {
    const { client, summons } = createMobileSessionHrcClient()
    await withMobileSessionServer(async ({ post, json }) => {
      const response = await post({ viewerWindow: 'console-e2e' })
      expect(response.status).toBe(200)
      expect(await json(response)).toEqual({
        claimedScope: 'mable@hrc-runtime:primary-nova',
        sessionRef: CLAIMED_SESSION_REF,
        hostSessionId: 'hsid-mobile-new-session',
        runtimeId: 'rt-mobile-new-session',
        status: 'busy',
        replayed: false,
      })
      expect(summons).toEqual([
        {
          session_ref: BASE_SESSION_REF,
          request_id: expect.stringMatching(/^acp-mobile-session:v1:[a-f0-9]{64}$/),
          continuation: 'fresh',
          fresh: true,
          viewer_window: 'console-e2e',
        },
      ])
    }, client)
  })

  // Any task id inside the canonical scope-token grammar names one exact seat.
  test.each([
    'hrcdev',
    'T-07301',
    'primary-nova',
    'codex-01a014ac.7723',
    'a'.repeat(64),
    ' hrcdev ',
  ])('summons exactly the operator-typed seat %s', async (taskId) => {
    const { client, summons } = createMobileSessionHrcClient()
    await withMobileSessionServer(async ({ post }) => {
      expect((await post({ taskId })).status).toBe(200)
      expect(summons).toEqual([
        {
          session_ref: `agent:mable:project:hrc-runtime:task:${taskId.trim()}/lane:main`,
          request_id: expect.any(String),
          continuation: 'fresh',
        },
      ])
    }, client)
  })

  test.each([
    ['text', { initialPrompt: '  ship it  ' }, { body: 'ship it' }],
    ['photos', { imageUploadIds: UPLOADS }, { images: UPLOADS.map((id) => `/uploads/${id}.png`) }],
    [
      'both',
      { initialPrompt: 'look', imageUploadIds: UPLOADS.slice(0, 1) },
      { body: 'look', images: [`/uploads/${UPLOADS[0]}.png`] },
    ],
  ])('a first message of %s goes with the summon', async (_what, fields, sent) => {
    const { client, summons } = createMobileSessionHrcClient()
    await withMobileSessionServer(
      async ({ post, json }) => {
        expect(await json(await post({ taskId: 'hrcdev', ...fields }))).toMatchObject({
          replayed: false,
          initialPrompt: { delivered: true, runId: 'run-first', submissionId: 'submission-first' },
        })
        expect(summons[0]).toEqual({
          session_ref: expect.any(String),
          request_id: expect.any(String),
          continuation: 'fresh',
          ...sent,
        })
      },
      client,
      uploads
    )
  })

  test('validates the byte cap and treats whitespace as absent before HRC', async () => {
    const { client, summons } = createMobileSessionHrcClient()
    await withMobileSessionServer(async ({ post, json }) => {
      const oversized = await post({ initialPrompt: 'é'.repeat(8193) })
      expect(oversized.status).toBe(400)
      expect(await json(oversized)).toMatchObject({
        error: { code: 'malformed_request', details: { field: 'initialPrompt' } },
      })
      expect((await post({ initialPrompt: 17 })).status).toBe(400)
      expect(summons).toHaveLength(0)
      expect(await json(await post({ initialPrompt: '  \n ' }))).not.toHaveProperty('initialPrompt')
      expect(summons[0]).not.toHaveProperty('body')
    }, client)
  })

  test('the same press repeats under one request id; the next press has another', async () => {
    const { client, summons } = createMobileSessionHrcClient()
    await withMobileSessionServer(async ({ post, json }) => {
      await post({ initialPrompt: 'ship it' })
      expect(await json(await post({ initialPrompt: 'ship it' }))).toMatchObject({
        replayed: true,
        initialPrompt: { delivered: false, reason: 'runtime_reused' },
      })
      await post({ requestId: 'ios-press-next' })
      const [first, again, next] = summons.map((summon) => summon.request_id)
      expect(again).toBe(first)
      expect(next).not.toBe(first)
      expect(first).not.toContain(REQUEST_ID)
    }, client)
  })

  // The phone throws the typed text away for the first two and keeps it for any other.
  test.each([
    ['runtime_reused', 'runtime_reused'],
    ['runtime_not_fresh', 'runtime_not_fresh'],
    ['delivery_not_confirmed', 'delivery not confirmed; check the session before resending'],
    ['a_reason_from_later', 'a_reason_from_later'],
    [undefined, 'delivery not confirmed; check the session before resending'],
  ])('passes the reason %s on', async (reason, shown) => {
    const { client } = createMobileSessionHrcClient((request) => {
      const answer = summoned(request, true)
      const initialPrompt = reason ? { delivered: false, reason } : undefined
      return { ...answer, hrc: { ...answer.hrc, initialPrompt } as typeof answer.hrc }
    })
    await withMobileSessionServer(async ({ post, json }) => {
      expect(await json(await post({ initialPrompt: 'ship it' }))).toMatchObject({
        replayed: true,
        initialPrompt: { delivered: false, reason: shown },
      })
    }, client)
  })

  test('a seat that started without its message is still a session', async () => {
    const { client } = createMobileSessionHrcClient((request) => {
      const { hrc } = summoned(request)
      const claimResult = { ...hrc, initialPrompt: { delivered: false, reason: 'runtime_reused' } }
      const error = summonRefusal('initial_message_undelivered')
      throw Object.assign(error, { detail: { partial: true, claimResult } })
    })
    await withMobileSessionServer(async ({ post, json }) => {
      const response = await post({ taskId: 'hrcdev', initialPrompt: 'ship it' })
      expect(response.status).toBe(200)
      expect(await json(response)).toEqual({
        claimedScope: 'mable@hrc-runtime:hrcdev',
        sessionRef: 'agent:mable:project:hrc-runtime:task:hrcdev/lane:main',
        hostSessionId: 'hsid-mobile-new-session',
        runtimeId: 'rt-mobile-new-session',
        status: 'busy',
        replayed: false,
        initialPrompt: { delivered: false, reason: 'runtime_reused' },
      })
    }, client)
  })

  test('a model HRC did not keep is logged, and the started session is still returned', async () => {
    const { client, summons } = createMobileSessionHrcClient((request) => ({
      ...summoned(request),
      summon_directives: { model: 'opus' },
    }))
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await withMobileSessionServer(async ({ post, json }) => {
        const response = await post({ model: 'sol', reasoningEffort: 'high' })
        expect(response.status).toBe(200)
        expect(await json(response)).toMatchObject({ summonDirectives: { model: 'opus' } })
        expect(summons[0]?.provision).toEqual({ model: 'sol', reasoning_effort: 'high' })
      }, client)
      expect(warn.mock.calls.map((call) => String(call[0])).join()).toContain(
        'mobile.session.directives_not_preserved'
      )
    } finally {
      warn.mockRestore()
    }
  })

  test.each([
    ['session_scope_occupied', 'that scope is already open'],
    ['session_roster_exhausted', 'too many open sessions'],
    ['idempotency_key_conflict', 'requestId was reused for a different session request'],
    ['roster_claim_superseded', 'try again'],
  ])('maps %s to the mobile 409 response', async (code, message) => {
    const { client } = createMobileSessionHrcClient(() => {
      throw summonRefusal(code, { scopeRef: BASE_SCOPE_REF })
    })
    const errorLog = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await withMobileSessionServer(async ({ post, json }) => {
        const response = await post()
        expect(response.status).toBe(409)
        expect(await json(response)).toEqual({ ok: false, requestId: REQUEST_ID, code, message })
        expect(errorLog).toHaveBeenCalledTimes(code === 'idempotency_key_conflict' ? 1 : 0)
      }, client)
    } finally {
      errorLog.mockRestore()
    }
  })

  test('successor_provision_conflict keeps its own message and detail', async () => {
    const { client } = createMobileSessionHrcClient(() => {
      throw summonRefusal('successor_provision_conflict', { runtimeId: 'rt-live' })
    })
    await withMobileSessionServer(async ({ post, json }) => {
      const response = await post()
      expect(response.status).toBe(409)
      expect(await json(response)).toEqual({
        ok: false,
        requestId: REQUEST_ID,
        code: 'successor_provision_conflict',
        message: 'HRC detail for successor_provision_conflict',
        detail: { runtimeId: 'rt-live' },
      })
    }, client)
  })

  // A 4xx tells the phone that nothing started, so its next press is a new request.
  // A start that may have happened must therefore never answer one.
  test.each([
    ['declaration_invalid', 422, 422],
    ['runtime_unavailable', 503, 503],
    ['malformed_request', 409, 400],
    ['invalid_input', 400, 400],
    ['a_code_from_later', 409, 502],
  ])("%s (HRC %i) reaches the phone as %i with HRC's own detail", async (code, hrc, status) => {
    const { client } = createMobileSessionHrcClient(() => {
      throw summonRefusal(code, { source: 'test' }, hrc)
    })
    await withMobileSessionServer(async ({ post, json }) => {
      const response = await post()
      expect(response.status).toBe(status)
      expect(await json(response)).toEqual({
        error: { code, message: `HRC detail for ${code}`, details: { source: 'test' } },
      })
    }, client)
  })

  test.each([
    ['minisvc nova', undefined],
    ['bad:task', undefined],
    ['bad/task', undefined],
    ['a'.repeat(65), undefined],
    ['   ', 'taskId must be a non-empty string'],
    [7, 'taskId must be a non-empty string'],
  ] as const)('rejects the malformed task token %p before calling HRC', async (taskId, message) => {
    const { client, summons } = createMobileSessionHrcClient()
    await withMobileSessionServer(async ({ post, json }) => {
      const response = await post({ taskId })
      expect(response.status).toBe(400)
      const body = await json<{
        error: { code: string; message: string; details?: { field?: string } }
      }>(response)
      expect(body).toMatchObject({
        error: { code: 'malformed_request', details: { field: 'taskId' } },
      })
      if (message !== undefined) expect(body.error.message).toContain(message)
      expect(summons.length).toBe(0)
    }, client)
  })

  test.each([
    ['agentId', { agentId: 'mable:bad', projectId: 'hrc-runtime' }, 'After "agent:<agentId>"'],
    ['projectId', { agentId: 'mable', projectId: 'x/y' }, 'projectId contains invalid characters'],
  ] as const)(
    'rejects an invalid %s scope token before calling HRC',
    async (_field, scope, reason) => {
      const { client, summons } = createMobileSessionHrcClient()

      await withMobileSessionServer(async ({ post, json }) => {
        const response = await post(scope)

        expect(response.status).toBe(400)
        const body = await json<{
          error: { code: string; message: string; details?: Record<string, unknown> }
        }>(response)
        expect(body.error.code).toBe('malformed_request')
        expect(body.error.message).toContain(reason)
        expect(summons.length).toBe(0)
      }, client)
    }
  )
})
