import { describe, expect, test } from 'bun:test'

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  HrcDomainError,
  HrcErrorCode,
  type HrcRuntimeSnapshot,
  type HrcSessionRecord,
} from 'hrc-core'

import type { AcpHrcClient } from '../src/deps.js'
import { MobileImageInputStore } from '../src/mobile-image-input-store.js'
import { withWiredServer } from './fixtures/wired-server.js'

const NOW = '2026-05-18T17:00:00.000Z'
const HOST_SESSION_ID = 'hsid-mobile-scoped'
const OTHER_HOST_SESSION_ID = 'hsid-other'

const SESSION: HrcSessionRecord = {
  hostSessionId: HOST_SESSION_ID,
  scopeRef: 'agent:cody:project:agent-spaces',
  laneRef: 'main',
  generation: 2,
  status: 'active',
  createdAt: NOW,
  updatedAt: NOW,
}

const OTHER_SESSION: HrcSessionRecord = {
  hostSessionId: OTHER_HOST_SESSION_ID,
  scopeRef: 'agent:cody:project:other',
  laneRef: 'main',
  generation: 1,
  status: 'active',
  createdAt: NOW,
  updatedAt: NOW,
}

const RUNTIME: HrcRuntimeSnapshot = {
  runtimeId: 'rt-mobile-scoped',
  hostSessionId: HOST_SESSION_ID,
  scopeRef: SESSION.scopeRef,
  laneRef: SESSION.laneRef,
  generation: SESSION.generation,
  transport: 'tmux',
  harness: 'codex',
  provider: 'openai',
  status: 'active',
  tmuxJson: { paneId: 'pane-1' },
  supportsInflightInput: true,
  activeRunId: 'run-mobile-scoped',
  createdAt: NOW,
  updatedAt: NOW,
}

type DeliverCall = {
  selectorSessionRef: string
  text: string
  enter?: boolean | undefined
}

function makeHrcClient(input: {
  sessions: HrcSessionRecord[]
  runtimes?: HrcRuntimeSnapshot[]
  onDeliver?: ((call: DeliverCall) => void) | undefined
  onInterrupt?: ((runtimeId: string) => void) | undefined
  deliverThrows?: Error | undefined
  interruptThrows?: Error | undefined
}): AcpHrcClient {
  return {
    getSession: async (hostSessionId: string) => {
      const session = input.sessions.find((record) => record.hostSessionId === hostSessionId)
      if (session === undefined) {
        throw new HrcDomainError(HrcErrorCode.UNKNOWN_HOST_SESSION, 'unknown host session')
      }
      return session
    },
    listRuntimes: async ({ hostSessionId }: { hostSessionId?: string | undefined } = {}) =>
      (input.runtimes ?? []).filter(
        (rt) => hostSessionId === undefined || rt.hostSessionId === hostSessionId
      ),
    deliverLiteralBySelector: async (request: {
      selector: { sessionRef: string }
      text: string
      enter?: boolean | undefined
    }) => {
      if (input.deliverThrows !== undefined) throw input.deliverThrows
      input.onDeliver?.({
        selectorSessionRef: request.selector.sessionRef,
        text: request.text,
        enter: request.enter,
      })
      return {
        delivered: true as const,
        sessionRef: request.selector.sessionRef,
        hostSessionId: HOST_SESSION_ID,
        generation: SESSION.generation,
      }
    },
    interrupt: async (runtimeId: string) => {
      if (input.interruptThrows !== undefined) throw input.interruptThrows
      input.onInterrupt?.(runtimeId)
      return { interrupted: true as const, runtimeId }
    },
  } as unknown as AcpHrcClient
}

describe('POST /v1/mobile/sessions/:hostSessionId/input', () => {
  test('durable input reads the exact host and its runtime without listing sessions', async () => {
    const mediaDir = mkdtempSync(join(tmpdir(), 'acp-mobile-input-'))
    const store = new MobileImageInputStore(mediaDir)
    const calls: string[] = []
    const hrcClient = makeHrcClient({ sessions: [OTHER_SESSION, SESSION], runtimes: [RUNTIME] })
    const getSession = hrcClient.getSession
    const listRuntimes = hrcClient.listRuntimes
    hrcClient.getSession = (host) => {
      calls.push(`session:${host}`)
      return getSession(host)
    }
    hrcClient.listRuntimes = (query) => {
      calls.push(`runtime:${query?.hostSessionId}`)
      return listRuntimes(query)
    }
    hrcClient.listSessions = async () => {
      calls.push('inventory')
      return [SESSION]
    }

    try {
      await withWiredServer(
        async ({ request }) => {
          const response = await request({
            method: 'POST',
            path: `/v1/mobile/sessions/${HOST_SESSION_ID}/input`,
            body: { clientInputId: 'cli-keyed', text: 'hello' },
          })
          expect(response.status).toBe(200)
          expect(calls).toEqual([`session:${HOST_SESSION_ID}`, `runtime:${HOST_SESSION_ID}`])

          calls.length = 0
          const missing = await request({
            method: 'POST',
            path: '/v1/mobile/sessions/hsid-missing/input',
            body: { clientInputId: 'cli-missing', text: 'hello' },
          })
          expect(missing.status).toBe(422)
          expect(await missing.json()).toMatchObject({
            ok: false,
            code: 'input_failed',
            message: 'session not found: hsid-missing',
          })
          expect(calls).toEqual(['session:hsid-missing'])
        },
        { hrcClient, mobileImageInputStore: store }
      )
    } finally {
      store.close()
      rmSync(mediaDir, { recursive: true, force: true })
    }
  })

  test('mobile input for a hostSessionId delivers the text to that session sessionRef with enter', async () => {
    const calls: DeliverCall[] = []
    const hrcClient = makeHrcClient({
      sessions: [OTHER_SESSION, SESSION],
      runtimes: [RUNTIME],
      onDeliver: (call) => calls.push(call),
    })

    await withWiredServer(
      async ({ request, json }) => {
        const response = await request({
          method: 'POST',
          path: `/v1/mobile/sessions/${HOST_SESSION_ID}/input`,
          body: { clientInputId: 'cli-1', text: 'hello world' },
        })
        expect(response.status).toBe(200)
        const body = await json<{ ok: boolean; clientInputId: string }>(response)
        expect(body.ok).toBe(true)
        expect(body.clientInputId).toBe('cli-1')
        expect(calls).toEqual([
          {
            selectorSessionRef: 'agent:cody:project:agent-spaces/lane:main',
            text: 'hello world',
            enter: true,
          },
        ])
      },
      { hrcClient }
    )
  })

  test('mobile input returns 422 input_failed carrying the HRC delivery error', async () => {
    const hrcClient = makeHrcClient({
      sessions: [SESSION],
      runtimes: [RUNTIME],
      deliverThrows: new Error('boom'),
    })

    await withWiredServer(
      async ({ request, json }) => {
        const response = await request({
          method: 'POST',
          path: `/v1/mobile/sessions/${HOST_SESSION_ID}/input`,
          body: { clientInputId: 'cli-2', text: 'hello' },
        })
        expect(response.status).toBe(422)
        const body = await json<{
          ok: boolean
          code: string
          clientInputId: string
          message: string
        }>(response)
        expect(body.ok).toBe(false)
        expect(body.code).toBe('input_failed')
        expect(body.clientInputId).toBe('cli-2')
        expect(body.message).toBe('boom')
      },
      { hrcClient }
    )
  })

  test('mobile input for an unknown hostSessionId returns 422 input_failed naming the missing session', async () => {
    const hrcClient = makeHrcClient({
      sessions: [OTHER_SESSION],
      runtimes: [],
    })

    await withWiredServer(
      async ({ request, json }) => {
        const response = await request({
          method: 'POST',
          path: '/v1/mobile/sessions/hsid-missing/input',
          body: { clientInputId: 'cli-3', text: 'hello' },
        })
        expect(response.status).toBe(422)
        const body = await json<{ ok: boolean; code: string; message: string }>(response)
        expect(body.ok).toBe(false)
        expect(body.code).toBe('input_failed')
        expect(body.message).toBe('session not found: hsid-missing')
      },
      { hrcClient }
    )
  })

  test('refuses remote projection literal input before invoking local HRC methods', async () => {
    let getSessionCalls = 0
    const hrcClient = {
      getSession: async () => {
        getSessionCalls += 1
        return SESSION
      },
    } as unknown as AcpHrcClient

    await withWiredServer(
      async ({ request, json }) => {
        const response = await request({
          method: 'POST',
          path: `/v1/mobile/sessions/${HOST_SESSION_ID}/input`,
          body: {
            clientInputId: 'cli-remote-input',
            text: 'must not be delivered',
            sourceKind: 'remote_runtime_projection',
          },
        })
        expect(response.status).toBe(422)
        const body = await json<{ ok: boolean; code: string; clientInputId: string }>(response)
        expect(body).toEqual(
          expect.objectContaining({
            ok: false,
            code: 'remote_control_unavailable',
            clientInputId: 'cli-remote-input',
          })
        )
        expect(getSessionCalls).toBe(0)
      },
      { hrcClient }
    )
  })
})

describe('POST /v1/mobile/sessions/:hostSessionId/interrupt', () => {
  test('resolves hostSessionId to runtime and interrupts it', async () => {
    const interrupted: string[] = []
    const hrcClient = makeHrcClient({
      sessions: [SESSION],
      runtimes: [RUNTIME],
      onInterrupt: (runtimeId) => interrupted.push(runtimeId),
    })

    await withWiredServer(
      async ({ request, json }) => {
        const response = await request({
          method: 'POST',
          path: `/v1/mobile/sessions/${HOST_SESSION_ID}/interrupt`,
          body: { clientInputId: 'cli-i-1' },
        })
        expect(response.status).toBe(200)
        const body = await json<{ ok: boolean; clientInputId: string }>(response)
        expect(body.ok).toBe(true)
        expect(body.clientInputId).toBe('cli-i-1')
        expect(interrupted).toEqual([RUNTIME.runtimeId])
      },
      { hrcClient }
    )
  })

  test('returns 422 with not_interruptible when no runtime is attached', async () => {
    const hrcClient = makeHrcClient({ sessions: [SESSION], runtimes: [] })

    await withWiredServer(
      async ({ request, json }) => {
        const response = await request({
          method: 'POST',
          path: `/v1/mobile/sessions/${HOST_SESSION_ID}/interrupt`,
          body: { clientInputId: 'cli-i-2' },
        })
        expect(response.status).toBe(422)
        const body = await json<{ ok: boolean; code: string }>(response)
        expect(body.ok).toBe(false)
        expect(body.code).toBe('not_interruptible')
      },
      { hrcClient }
    )
  })

  test('refuses remote projection interrupt before invoking local HRC methods', async () => {
    let getSessionCalls = 0
    const hrcClient = {
      getSession: async () => {
        getSessionCalls += 1
        return SESSION
      },
    } as unknown as AcpHrcClient

    await withWiredServer(
      async ({ request, json }) => {
        const response = await request({
          method: 'POST',
          path: `/v1/mobile/sessions/${HOST_SESSION_ID}/interrupt`,
          body: {
            clientInputId: 'cli-remote-interrupt',
            sourceKind: 'remote_runtime_projection',
          },
        })
        expect(response.status).toBe(422)
        const body = await json<{ ok: boolean; code: string; clientInputId: string }>(response)
        expect(body).toEqual(
          expect.objectContaining({
            ok: false,
            code: 'remote_control_unavailable',
            clientInputId: 'cli-remote-interrupt',
          })
        )
        expect(getSessionCalls).toBe(0)
      },
      { hrcClient }
    )
  })
})

describe('GET /v1/mobile/session-generations', () => {
  const sessionRef = `${SESSION.scopeRef}/lane:main`
  const path = `/v1/mobile/session-generations?sessionRef=${encodeURIComponent(sessionRef)}`
  const older = {
    ...SESSION,
    hostSessionId: 'hsid-older',
    generation: 1,
    status: 'archived',
    createdAt: '2026-05-17T17:00:00.000Z',
  } satisfies HrcSessionRecord

  test('uses an exact scoped read and keeps successor boundaries across pages', async () => {
    const hrcClient = makeHrcClient({ sessions: [] })
    hrcClient.listSessions = async (filter) => {
      expect(filter).toEqual({ scopeRef: SESSION.scopeRef, laneRef: 'main' })
      return [older, SESSION]
    }
    await withWiredServer(
      async ({ request, json }) => {
        const newest = await request({ method: 'GET', path: `${path}&limit=1` })
        expect(newest.status).toBe(200)
        expect(await json(newest)).toEqual({
          ok: true,
          sessionRef,
          nextBefore: 2,
          generations: [
            {
              hostSessionId: HOST_SESSION_ID,
              generation: 2,
              startedAt: NOW,
              endedAt: null,
              status: 'active',
              current: true,
            },
          ],
        })
        const archived = await request({ method: 'GET', path: `${path}&before=2&limit=1` })
        expect(archived.status).toBe(200)
        expect(await json(archived)).toEqual({
          ok: true,
          sessionRef,
          nextBefore: null,
          generations: [
            {
              hostSessionId: older.hostSessionId,
              generation: 1,
              startedAt: older.createdAt,
              endedAt: NOW,
              status: 'archived',
              current: false,
            },
          ],
        })
      },
      { hrcClient }
    )
  })

  test('rejects malformed selectors and limits and returns an empty local scope', async () => {
    const hrcClient = makeHrcClient({ sessions: [] })
    hrcClient.listSessions = async () => []
    await withWiredServer(
      async ({ request, json }) => {
        for (const invalid of [
          '/v1/mobile/session-generations?sessionRef=bad',
          `${path}&limit=51`,
          `${path}&limit=0`,
          `${path}&limit=1.5`,
          `${path}&before=NaN`,
        ]) {
          expect((await request({ method: 'GET', path: invalid })).status).toBe(400)
        }
        const unknown = await request({ method: 'GET', path })
        expect(await json(unknown)).toEqual({
          ok: true,
          sessionRef,
          generations: [],
          nextBefore: null,
        })
      },
      { hrcClient }
    )
  })

  test('remote reads are capability gated and an unavailable home list refuses', async () => {
    for (const capability of [false, true]) {
      const calls: unknown[] = []
      const hrcClient = {
        getStatus: async () => ({ capabilities: { federatedSessionRead: capability } }),
        listSessions: async (filter: unknown) => {
          calls.push(filter)
          return []
        },
      } as unknown as AcpHrcClient
      await withWiredServer(
        async ({ request, json }) => {
          const response = await request({
            method: 'GET',
            path: `${path}&sourceKind=remote_runtime_projection`,
          })
          expect(response.status).toBe(422)
          expect(await json(response)).toMatchObject({
            ok: false,
            code: 'remote_control_unavailable',
          })
        },
        { hrcClient }
      )
      expect(calls).toEqual(
        capability ? [{ scopeRef: SESSION.scopeRef, laneRef: 'main', all: true }] : []
      )
    }
  })
})

describe('GET /v1/mobile/history', () => {
  test('remote-projection history without HRC federated capability is refused remote_control_unavailable before any HRC read', async () => {
    let watchCalls = 0
    const hrcClient = {
      watch: () => {
        watchCalls += 1
        return (async function* () {})()
      },
    } as unknown as AcpHrcClient

    await withWiredServer(
      async ({ request, json }) => {
        const response = await request({
          method: 'GET',
          path: '/v1/mobile/history?sourceKind=remote_runtime_projection',
        })
        expect(response.status).toBe(422)
        const body = await json<{ ok: boolean; code: string }>(response)
        expect(body).toEqual(
          expect.objectContaining({ ok: false, code: 'remote_control_unavailable' })
        )
        expect(watchCalls).toBe(0)
      },
      { hrcClient }
    )
  })
})

describe('removed unscoped mobile session endpoints', () => {
  test.each([
    ['POST', '/v1/mobile/input'],
    ['POST', '/v1/mobile/interrupt'],
    ['GET', '/v1/mobile/sessions'],
    ['POST', '/v1/mobile/sessions/refresh'],
  ] as const)('removed legacy mobile route %s %s returns 404', async (method, path) => {
    const hrcClient = makeHrcClient({ sessions: [SESSION], runtimes: [RUNTIME] })
    await withWiredServer(
      async ({ request }) => {
        const response = await request({
          method,
          path,
          ...(method === 'POST'
            ? {
                body: {
                  clientInputId: 'cli-legacy',
                  text: 'hi',
                  sessionRef: 'agent:cody:project:agent-spaces/lane:main',
                },
              }
            : {}),
        })
        expect(response.status).toBe(404)
      },
      { hrcClient }
    )
  })
})
