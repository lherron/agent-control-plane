/** T-17581 — Stop from the phone for a seat on another node, and the turn state that offers it. */
import { describe, expect, test } from 'bun:test'
import { openAcpStateStore } from 'acp-state-store'
import { HrcDomainError, HrcErrorCode, type HrcErrorCode as HrcErrorCodeValue } from 'hrc-core'
import type { CollaborationLedger } from 'wrkq-lib'

import type { AcpHrcClient, ResolvedAcpServerDeps } from '../src/deps.js'
import type { MobileWebSocketLike } from '../src/handlers/mobile-ws.js'
import { openMobileWebSocket } from '../src/handlers/mobile.js'
import { quietCommitWaker, withWiredServer } from './fixtures/wired-server.js'

const SCOPE_REF = 'agent:clod:project:foundry:task:T-10417'
const SESSION_REF = `${SCOPE_REF}/lane:main`
const HOST = 'hsid-svc-home'
const LEDGER = 'svc-ledger'
const AT = '2026-12-26T17:20:00.000Z'
const BODY = {
  clientInputId: 'stop-1',
  sourceKind: 'remote_runtime_projection',
  sessionRef: SESSION_REF,
  fences: { expectedHostSessionId: HOST, expectedGeneration: 1 },
}

function refusal(code: string, detail: Record<string, unknown> = {}) {
  return new HrcDomainError(code as HrcErrorCodeValue, code, detail)
}

function homeOnSvc(input: { runtimes?: unknown; interrupt?: Error; runs?: string[] } = {}) {
  const stops: unknown[] = []
  const runtimeReads: unknown[] = []
  const runs = [...(input.runs ?? ['running'])]
  const event = (hrcSeq: number, eventKind: string) => ({
    type: 'event',
    ledgerIncarnationId: LEDGER,
    event: {
      hrcSeq,
      streamSeq: hrcSeq,
      ts: AT,
      hostSessionId: HOST,
      scopeRef: SCOPE_REF,
      laneRef: 'main',
      generation: 1,
      category: 'turn',
      eventKind,
      replayed: false,
      payload: {},
    },
  })
  const client = {
    getHealth: async () => ({ ok: true }),
    getStatus: async () => ({
      node: { nodeId: 'max3' },
      capabilities: { federatedSessionRead: true },
    }),
    getSession: async () => {
      throw refusal(HrcErrorCode.UNKNOWN_HOST_SESSION)
    },
    getSessionByContinuity: async () => ({
      continuity: { scopeRef: SCOPE_REF, laneRef: 'main' },
      identity: { kind: 'task', agentId: 'clod', projectId: 'foundry', taskId: 'T-10417' },
      generation: { hostSessionId: HOST, generation: 1, status: 'active', createdAt: AT },
      home: { state: 'remote', nodeId: 'svc' },
      capabilities: { fencedSteer: true },
      facts: { effectiveStatus: 'active', executionMode: 'interactive', lastActivityAt: AT },
      metadata: {},
      metadataSources: {},
    }),
    listRuntimes: async (filter: unknown) => {
      runtimeReads.push(filter)
      if (input.runtimes instanceof Error) throw input.runtimes
      return (
        input.runtimes ?? [
          {
            runtimeId: 'rt-old',
            hostSessionId: HOST,
            generation: 1,
            status: 'dead',
            updatedAt: '9',
          },
          {
            runtimeId: 'rt-svc',
            hostSessionId: HOST,
            generation: 1,
            status: 'busy',
            updatedAt: '1',
          },
        ]
      )
    },
    interrupt: async (...args: unknown[]) => {
      stops.push(args)
      if (input.interrupt !== undefined) throw input.interrupt
      return { ok: true }
    },
    tailEvents: async () => ({
      events: [event(7, 'turn.message').event],
      ledgerIncarnationId: LEDGER,
      headHrcSeq: 7,
      truncated: false,
    }),
    listRuns: async () => [
      {
        runId: 'run-1',
        hostSessionId: HOST,
        generation: 1,
        transport: 'headless',
        status: runs.length > 1 ? runs.shift() : runs[0],
        acceptedAt: AT,
        updatedAt: AT,
      },
    ],
    watchBoundedEvents: () =>
      (async function* () {
        yield {
          type: 'ready',
          ledgerIncarnationId: LEDGER,
          acceptedAfterHrcSeq: 7,
          replayHeadHrcSeq: 7,
        }
        await Bun.sleep(700)
        yield event(8, 'turn.completed')
        await Bun.sleep(700)
      })(),
  } as unknown as AcpHrcClient
  return { client, stops, runtimeReads }
}

async function stop(client: AcpHrcClient, patch: Record<string, unknown> = {}) {
  let answer: { status: number; body: Record<string, unknown> } | undefined
  await withWiredServer(
    async ({ request, json }) => {
      const response = await request({
        method: 'POST',
        path: `/v1/mobile/sessions/${HOST}/interrupt`,
        body: { ...BODY, ...patch },
      })
      answer = { status: response.status, body: await json<Record<string, unknown>>(response) }
    },
    { hrcClient: client }
  )
  return answer
}

describe('T-17581 phone Stop for a seat on another node', () => {
  test('stops the live runtime on the node the seat lives on', async () => {
    const { client, stops, runtimeReads } = homeOnSvc()
    expect(await stop(client)).toEqual({ status: 200, body: { ok: true, clientInputId: 'stop-1' } })
    expect(stops).toEqual([['rt-svc', { node: 'svc' }]])
    expect(runtimeReads).toEqual([{ scopeRef: SCOPE_REF, hostSessionId: HOST }])
  })

  test.each([
    ['no sessionRef', { sessionRef: undefined }, 400, 'invalid_input'],
    ['no fences', { fences: undefined }, 400, 'invalid_fence'],
    [
      'an older generation',
      { fences: { expectedHostSessionId: HOST, expectedGeneration: 0 } },
      409,
      'stale_context',
    ],
  ])('refuses %s without stopping anything', async (_name, patch, status, code) => {
    const { client, stops } = homeOnSvc()
    expect(await stop(client, patch)).toMatchObject({ status, body: { ok: false, code } })
    expect(stops).toEqual([])
  })

  test.each([
    ['no live runtime', { runtimes: [] }, 422, 'not_interruptible', 0],
    [
      'an older home',
      { runtimes: refusal('peer_upgrade_required') },
      409,
      'peer_upgrade_required',
      0,
    ],
    [
      'an unreachable home',
      { runtimes: refusal('session_home_unreachable') },
      503,
      'session_home_unreachable',
      0,
    ],
    [
      'a home that did not answer the stop',
      { interrupt: refusal('runtime_unavailable', { targetNode: 'svc' }) },
      503,
      'interrupt_uncertain',
      1,
    ],
    [
      'a home that refused the stop',
      { interrupt: refusal('runtime_unavailable') },
      422,
      'interrupt_failed',
      1,
    ],
  ])('reports %s', async (_name, input, status, code, sent) => {
    const { client, stops } = homeOnSvc(input)
    expect(await stop(client)).toMatchObject({ status, body: { ok: false, code } })
    expect(stops).toHaveLength(sent)
  })

  test('the open chat learns that a turn ended', async () => {
    const { client } = homeOnSvc({ runs: ['running', 'running', 'completed'] })
    const sent: Array<Record<string, any>> = []
    const stateStore = openAcpStateStore({ dbPath: ':memory:' })
    const ledger = {
      pageMessagesByMember: async () => ({
        ledgerIncarnationId: 'wrkq-ledger',
        headMessageSeq: 0,
        hasMoreBefore: false,
        hasMoreAfter: false,
        messages: [],
      }),
    } as unknown as CollaborationLedger
    const ws: MobileWebSocketLike = {
      data: {
        deps: {
          hrcClient: client,
          collaborationLedger: ledger,
          commitWaker: quietCommitWaker,
          stateStore,
        } as ResolvedAcpServerDeps,
        url: `http://acp.test/v1/mobile/sessions/${HOST}/timeline?sessionRef=${encodeURIComponent(SESSION_REF)}&generation=1&sourceKind=remote_runtime_projection`,
        kind: 'timeline',
        version: 1,
        hostSessionId: HOST,
        abortController: new AbortController(),
      },
      send(raw) {
        sent.push(JSON.parse(raw))
        return raw.length
      },
      close() {
        this.data.abortController.abort()
      },
    }
    try {
      await openMobileWebSocket(ws)
    } finally {
      stateStore.close()
    }
    expect(sent.find((e) => e['type'] === 'snapshot')?.['session'].run.status).toBe('running')
    // The phone lets a session-list row win when its lastHrcSeq is higher.
    expect(
      sent.filter((e) => e['type'] === 'session_updated').map((e) => e['session'].lastHrcSeq)
    ).toEqual([7, 8])
    expect(
      sent
        .filter((e) => e['type'] === 'session_updated')
        .map((e) => [e['hrcSeq'], e['session'].run.status, e['session'].capabilities.interrupt])
    ).toEqual([
      [7, 'running', true],
      [8, 'completed', true],
    ])
  })
})
