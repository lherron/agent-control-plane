/**
 * T-10418 §5 — remote timeline and history read through HRC's home-routed
 * reads. Input and interrupt reach the home only when the caller names a remote
 * row (T-16600, T-17581).
 *
 * The fake HRC here models a seat homed on svc: this node holds no session row
 * for it and no runtime, and only the scope-keyed reads answer.
 */
import { describe, expect, test } from 'bun:test'
import { openAcpStateStore } from 'acp-state-store'
import {
  HrcDomainError,
  HrcErrorCode,
  type HrcInputPresentationCoverage,
  type HrcLifecycleEvent,
} from 'hrc-core'
import type { CollaborationLedger } from 'wrkq-lib'

import type { AcpHrcClient, ResolvedAcpServerDeps } from '../src/deps.js'
import type { MobileWebSocketLike } from '../src/handlers/mobile-ws.js'
import { openMobileWebSocket } from '../src/handlers/mobile.js'
import { quietCommitWaker, withWiredServer } from './fixtures/wired-server.js'

const SCOPE_REF = 'agent:clod:project:foundry:task:T-10417'
const SESSION_REF = `${SCOPE_REF}/lane:main`
const HOST_SESSION_ID = 'hsid-svc-home'
const LEDGER = 'svc-ledger'

const emptyLedger: CollaborationLedger = {
  async pageMessagesByMember() {
    return {
      ledgerIncarnationId: 'wrkq-ledger',
      headMessageSeq: 0,
      hasMoreBefore: false,
      hasMoreAfter: false,
      messages: [],
    }
  },
} as unknown as CollaborationLedger

function event(hrcSeq: number, eventKind = 'turn.message'): HrcLifecycleEvent {
  return {
    hrcSeq,
    streamSeq: hrcSeq,
    ts: '2026-10-06T17:20:00.000Z',
    hostSessionId: HOST_SESSION_ID,
    scopeRef: SCOPE_REF,
    laneRef: 'main',
    generation: 1,
    category: 'turn',
    eventKind,
    replayed: false,
    payload: { text: `message ${hrcSeq}` },
  } as HrcLifecycleEvent
}

type Calls = {
  continuity: unknown[]
  tail: Array<Record<string, unknown>>
  runs: Array<Record<string, unknown>>
  follow: Array<Record<string, unknown>>
  forbidden: string[]
}

function remoteHomeClient(input: {
  capability: boolean
  fencedSteer?: boolean
  homeHostSessionId?: string
  follow?: unknown[]
  plainFollow?: unknown[]
  inputPresentation?: HrcInputPresentationCoverage
}): { client: AcpHrcClient; calls: Calls } {
  const calls: Calls = { continuity: [], tail: [], runs: [], follow: [], forbidden: [] }
  const forbid = (name: string) => async () => {
    calls.forbidden.push(name)
    throw new Error(`${name} must not be called for a remote record`)
  }
  const client = {
    getHealth: async () => ({ ok: true }),
    getStatus: async () => ({
      node: { nodeId: 'max3' },
      capabilities: input.capability ? { federatedSessionRead: true } : {},
    }),
    // This node has no row for the svc host session.
    getSession: async () => {
      throw new HrcDomainError(HrcErrorCode.UNKNOWN_HOST_SESSION, 'unknown host session')
    },
    listSessions: forbid('listSessions'),
    listRuntimes: forbid('listRuntimes'),
    listLatestEventBySession: forbid('listLatestEventBySession'),
    getLatestRunForSession: forbid('getLatestRunForSession'),
    deliverLiteralBySelector: forbid('deliverLiteralBySelector'),
    interrupt: forbid('interrupt'),
    getSessionByContinuity: async (target: unknown) => {
      calls.continuity.push(target)
      return {
        continuity: { scopeRef: SCOPE_REF, laneRef: 'main' },
        identity: { kind: 'task', agentId: 'clod', projectId: 'foundry', taskId: 'T-10417' },
        generation: {
          hostSessionId: input.homeHostSessionId ?? HOST_SESSION_ID,
          generation: 1,
          status: 'active',
          createdAt: '2026-10-06T17:13:05.382Z',
        },
        home: { state: 'local', nodeId: 'svc' },
        ...(input.fencedSteer ? { capabilities: { fencedSteer: true } } : {}),
        facts: {
          effectiveStatus: 'active',
          executionMode: 'interactive',
          lastActivityAt: '2026-10-06T17:20:00.000Z',
        },
        metadata: {},
        metadataSources: {},
      }
    },
    tailEvents: async (options: Record<string, unknown>) => {
      calls.tail.push(options)
      return {
        events: [event(7)],
        ledgerIncarnationId: LEDGER,
        headHrcSeq: 7,
        truncated: false,
        ...(options['inputPresentation'] !== undefined && input.inputPresentation !== undefined
          ? { inputPresentation: input.inputPresentation }
          : {}),
      }
    },
    listRuns: async (filter: Record<string, unknown>) => {
      calls.runs.push(filter)
      return []
    },
    watchBoundedEvents: (options: Record<string, unknown>) => {
      calls.follow.push(options)
      return (async function* () {
        const records =
          options['inputPresentation'] === undefined ? input.plainFollow : input.follow
        for (const record of records ?? []) yield record
      })()
    },
  } as unknown as AcpHrcClient
  return { client, calls }
}

async function openTimeline(client: AcpHrcClient, query: string) {
  const sent: Array<Record<string, unknown>> = []
  const closes: Array<{ code?: number | undefined; reason?: string | undefined }> = []
  const stateStore = openAcpStateStore({ dbPath: ':memory:' })
  const deps = {
    hrcClient: client,
    collaborationLedger: emptyLedger,
    commitWaker: quietCommitWaker,
    stateStore,
  } as ResolvedAcpServerDeps
  const ws: MobileWebSocketLike = {
    data: {
      deps,
      url: `http://acp.test/v1/mobile/sessions/${HOST_SESSION_ID}/timeline?${query}`,
      kind: 'timeline',
      version: 1,
      hostSessionId: HOST_SESSION_ID,
      abortController: new AbortController(),
    },
    send(raw) {
      sent.push(JSON.parse(raw) as Record<string, unknown>)
      return raw.length
    },
    close(code?: number, reason?: string) {
      closes.push({ code, reason })
      this.data.abortController.abort()
    },
  }
  try {
    await openMobileWebSocket(ws)
  } finally {
    stateStore.close()
  }
  return { sent, closes }
}

const REMOTE_QUERY = `sourceKind=remote_runtime_projection&sessionRef=${encodeURIComponent(SESSION_REF)}`

describe('T-10418 remote timeline', () => {
  test('serves a plain snapshot and follows after partial coverage without closing the socket', async () => {
    const ready = {
      type: 'ready',
      ledgerIncarnationId: LEDGER,
      acceptedAfterHrcSeq: 7,
      replayHeadHrcSeq: 8,
    }
    const next = { type: 'event', ledgerIncarnationId: LEDGER, event: event(8) }
    for (const lossAt of ['tail', 'ready', 'follow'] as const) {
      const { client, calls } = remoteHomeClient({
        capability: true,
        inputPresentation: { version: 'v1', coverage: lossAt === 'tail' ? 'partial' : 'complete' },
        follow: [
          {
            ...ready,
            inputPresentation: {
              version: 'v1',
              coverage: lossAt === 'ready' ? 'partial' : 'complete',
            },
          },
          {
            type: 'gap',
            ledgerIncarnationId: LEDGER,
            reason: 'input_presentation_incomplete',
            afterHrcSeq: 7,
            beforeHrcSeq: 7,
          },
        ],
        plainFollow: [ready, next],
      })
      const { sent, closes } = await openTimeline(client, REMOTE_QUERY)
      const snapshots = sent.filter((envelope) => envelope['type'] === 'snapshot')
      expect(snapshots).toHaveLength(lossAt === 'tail' ? 1 : 2)
      expect(snapshots.at(-1)?.['history']).toMatchObject({
        inputPresentationGap: {
          reason: 'input_presentation_incomplete',
          message: 'Some input details are unavailable.',
        },
        atoms: [{ sourceKind: 'hrc', sourceSeq: 7 }],
      })
      expect(sent.find((envelope) => envelope['type'] === 'atom')).toMatchObject({
        projectionEpoch: snapshots.at(-1)?.['projectionEpoch'],
        atom: { sourceKind: 'hrc', sourceSeq: 8 },
      })
      expect(calls.follow.at(-1)).toMatchObject({
        afterSeq: 7,
        ledgerIncarnationId: LEDGER,
        scopeRef: SCOPE_REF,
        laneRef: 'main',
        hostSessionId: HOST_SESSION_ID,
        generation: 1,
      })
      expect(calls.follow.at(-1)?.['inputPresentation']).toBeUndefined()
      expect(closes).toEqual([{ code: 1012, reason: 'timeline stream ended' }])
    }
  })

  test('fences the home view in ready and never admits records after a coverage gap', async () => {
    const complete = { version: 'v1', coverage: 'complete' } as const
    const ready = {
      type: 'ready',
      ledgerIncarnationId: LEDGER,
      acceptedAfterHrcSeq: 7,
      replayHeadHrcSeq: 9,
    }
    const next = { type: 'event', ledgerIncarnationId: LEDGER, event: event(8) }
    const loss = {
      type: 'gap',
      ledgerIncarnationId: LEDGER,
      reason: 'input_presentation_incomplete',
      afterHrcSeq: 8,
      beforeHrcSeq: 9,
      dropped: null,
    }
    const later = { type: 'event', ledgerIncarnationId: LEDGER, event: event(9) }
    for (const [follow, live, close] of [
      [[next], 0, 1013],
      [[ready, next], 0, 1012],
      [[{ ...ready, replayHeadHrcSeq: undefined, inputPresentation: complete }, next], 0, 1013],
      [[{ ...ready, inputPresentation: { ...complete, coverage: 'partial' } }, next], 0, 1012],
      [[{ ...ready, inputPresentation: complete }, next, loss, later], 1, 1012],
    ] as const) {
      const { client, calls } = remoteHomeClient({
        capability: true,
        inputPresentation: complete,
        follow: [...follow],
      })
      const { sent, closes } = await openTimeline(client, REMOTE_QUERY)
      expect(calls.follow[0]?.['inputPresentation']).toBe('v1')
      expect(sent.filter((envelope) => envelope['type'] === 'atom')).toHaveLength(live)
      expect(closes.at(-1)?.code).toBe(close)
      if (close === 1013) {
        expect(sent.at(-1)).toMatchObject({ code: 'timeline_unavailable', retryable: false })
      }
    }
  })

  test('a runtime-less remote continuity opens, follows a new turn, and surfaces home loss as retryable', async () => {
    const { client, calls } = remoteHomeClient({
      capability: true,
      follow: [
        { type: 'ready', ledgerIncarnationId: LEDGER, acceptedAfterHrcSeq: 7, replayHeadHrcSeq: 7 },
        { type: 'event', ledgerIncarnationId: LEDGER, event: event(8) },
        { type: 'home_unreachable', homeNodeId: 'svc', retryable: true, reason: 'disconnected' },
      ],
    })
    const { sent, closes } = await openTimeline(client, REMOTE_QUERY)

    // F13/F24: resolved by scope + lane through the home, never runtime inventory.
    expect(calls.forbidden).toEqual([])
    expect(calls.continuity).toEqual([
      { scopeRef: SCOPE_REF, laneRef: 'main' },
      { scopeRef: SCOPE_REF, laneRef: 'main' },
    ])
    const snapshot = sent.find((e) => e['type'] === 'snapshot')
    // The snapshot replaces the app's list row, so it must describe the same
    // remote seat; a local, inactive one sends the app to a revival check.
    expect(snapshot?.['session']).toMatchObject({
      sourceKind: 'remote_runtime_projection',
      nodeId: 'svc',
      projectionState: 'answered',
      status: 'active',
      summaryStatus: 'active',
      executionMode: 'interactive',
      mode: 'interactive',
      hostSessionId: HOST_SESSION_ID,
      generation: 1,
      capabilities: { timeline: true, history: true, literalInput: false, answerPrompt: false },
    })
    // Snapshot reads use the exact home filters.
    expect(calls.tail).toContainEqual({
      scopeRef: SCOPE_REF,
      laneRef: 'main',
      hostSessionId: HOST_SESSION_ID,
      generation: 1,
      limit: 1,
    })
    expect(calls.runs).toEqual([
      {
        scopeRef: SCOPE_REF,
        laneRef: 'main',
        hostSessionId: HOST_SESSION_ID,
        generation: 1,
        limit: 1,
      },
    ])
    // §5.6: every page and the follow carry scope and lane.
    for (const options of [...calls.tail, ...calls.follow]) {
      expect(options).toMatchObject({ scopeRef: SCOPE_REF, laneRef: 'main' })
    }
    // F2: the turn started after attach arrives as a live atom/frame.
    expect(sent.some((e) => e['type'] === 'atom' || e['type'] === 'frame')).toBe(true)
    // F5: one retryable error, then a close the client reconnects from.
    const errors = sent.filter((e) => e['type'] === 'error')
    expect(errors).toEqual([
      expect.objectContaining({ code: 'session_home_unreachable', retryable: true }),
    ])
    expect(closes.at(-1)?.code).toBe(1013)
  })

  test('T-16600, T-17581: the snapshot offers text and Stop only when the home serves a fenced steer', async () => {
    for (const fencedSteer of [true, false]) {
      const { client } = remoteHomeClient({ capability: true, fencedSteer })
      const { sent } = await openTimeline(client, REMOTE_QUERY)
      expect(sent.find((e) => e['type'] === 'snapshot')?.['session']).toMatchObject({
        capabilities: { literalInput: fencedSteer, interrupt: fencedSteer, queueInput: false },
      })
    }
  })

  test('F23: remote timeline whose home rolled to a newer generation closes 1008 with session_not_found', async () => {
    const { client } = remoteHomeClient({ capability: true, homeHostSessionId: 'hsid-newer' })
    const { sent, closes } = await openTimeline(client, REMOTE_QUERY)
    expect(sent.find((e) => e['type'] === 'error')).toMatchObject({ code: 'session_not_found' })
    expect(sent.some((e) => e['type'] === 'snapshot')).toBe(false)
    expect(closes.at(-1)?.code).toBe(1008)
  })

  test('F21: remote timeline without HRC federatedSessionRead is refused remote_control_unavailable before any home lookup', async () => {
    const { client, calls } = remoteHomeClient({ capability: false })
    const { sent } = await openTimeline(client, REMOTE_QUERY)
    expect(sent).toEqual([expect.objectContaining({ code: 'remote_control_unavailable' })])
    expect(calls.continuity).toEqual([])
  })

  test('§5.3: remote timeline without sessionRef is refused session_ref_required', async () => {
    const { client } = remoteHomeClient({ capability: true })
    const { sent } = await openTimeline(client, 'sourceKind=remote_runtime_projection')
    expect(sent).toEqual([expect.objectContaining({ code: 'session_ref_required' })])
  })

  test('F21: remote diagnostics socket is refused remote_control_unavailable even with federatedSessionRead', async () => {
    const { client } = remoteHomeClient({ capability: true })
    const sent: Array<Record<string, unknown>> = []
    const ws: MobileWebSocketLike = {
      data: {
        deps: { hrcClient: client } as ResolvedAcpServerDeps,
        url: `http://acp.test/v1/mobile/sessions/${HOST_SESSION_ID}/diagnostics?${REMOTE_QUERY}`,
        kind: 'diagnostics',
        version: 1,
        hostSessionId: HOST_SESSION_ID,
        abortController: new AbortController(),
      },
      send(raw) {
        sent.push(JSON.parse(raw) as Record<string, unknown>)
        return raw.length
      },
      close() {},
    }
    await openMobileWebSocket(ws)
    expect(sent).toEqual([expect.objectContaining({ code: 'remote_control_unavailable' })])
  })
})

describe('T-10418 remote history, health and control isolation', () => {
  test('remote history opens for a runtime-less continuity and pages through the home', async () => {
    const { client, calls } = remoteHomeClient({ capability: true })
    await withWiredServer(
      async ({ request, json }) => {
        // Count only the route reads, after the input expiry follower seeded its cursor.
        calls.tail.length = 0
        const response = await request({
          method: 'GET',
          path: `/v1/mobile/history?${REMOTE_QUERY}&hostSessionId=${HOST_SESSION_ID}&generation=1&limit=20`,
        })
        expect(response.status).toBe(200)
        const body = await json<{ atoms: unknown[] }>(response)
        expect(body.atoms.length).toBeGreaterThan(0)
      },
      { hrcClient: client, collaborationLedger: emptyLedger }
    )
    expect(calls.forbidden).toEqual([])
    expect(calls.continuity).toHaveLength(1)
    expect(calls.tail.length).toBeGreaterThan(0)
    for (const options of calls.tail) {
      expect(options).toMatchObject({ scopeRef: SCOPE_REF, laneRef: 'main' })
    }
  })

  test('read-only history verifies the archived host and generation against the home list', async () => {
    const { client, calls } = remoteHomeClient({
      capability: true,
      homeHostSessionId: 'hsid-successor',
    })
    const older = {
      hostSessionId: HOST_SESSION_ID,
      scopeRef: SCOPE_REF,
      laneRef: 'main',
      generation: 1,
      status: 'archived',
      createdAt: '2026-10-06T17:13:05.382Z',
      updatedAt: '2026-10-07T03:00:00.000Z',
    } as const
    let available = false
    client.listSessions = async (filter) => {
      expect(filter).toEqual({ scopeRef: SCOPE_REF, laneRef: 'main', all: true })
      return available
        ? [
            older,
            {
              ...older,
              hostSessionId: 'hsid-successor',
              generation: 2,
              status: 'active',
              createdAt: older.updatedAt,
            },
          ]
        : []
    }
    await withWiredServer(
      async ({ request, json }) => {
        const path = `/v1/mobile/history?${REMOTE_QUERY}&hostSessionId=${HOST_SESSION_ID}`
        const unavailable = await request({ method: 'GET', path: `${path}&generation=1` })
        expect(unavailable.status).toBe(503)
        expect(await json(unavailable)).toMatchObject({
          ok: false,
          code: 'session_home_unreachable',
          retryable: true,
        })
        available = true
        const archived = await request({ method: 'GET', path: `${path}&generation=1` })
        expect(archived.status).toBe(200)
        const mismatch = await request({ method: 'GET', path: `${path}&generation=2` })
        expect(mismatch.status).toBe(400)
      },
      { hrcClient: client, collaborationLedger: emptyLedger }
    )
    expect(calls.forbidden).toEqual([])
  })

  test('archived image references use the exact home generation and ledger fence', async () => {
    const { client, calls } = remoteHomeClient({
      capability: true,
      homeHostSessionId: 'hsid-successor',
    })
    client.listSessions = async () => [
      {
        hostSessionId: HOST_SESSION_ID,
        scopeRef: SCOPE_REF,
        laneRef: 'main',
        generation: 1,
        status: 'archived',
        createdAt: '2026-10-06T17:13:05.382Z',
        updatedAt: '2026-10-07T03:00:00.000Z',
      },
    ]
    const base64 =
      'iVBORw0KGgoAAAANSUhEUgAAAUAAAACACAIAAAD1bSf9AAABnUlEQVR4nO3bMQ3AMBAEwUcRCKnDwaRCLezMIY210kgD4Jotb673A6Lm+ALgNwFDmIAhTMAQJmAIEzCECRjCBAxhAoYwAUOYgCFMwBAmYAgTMIQJGMLmfhYQJWAIEzCECRjCBAxhAoYwAUOYgCFMwBAmYAgTMIQJGMIEDGEChjABQ5iAIcyhH8IEDGEChjABQ5iAIUzAECZgCBMwhAkYwgQMYQKGMAFDmIAhTMAQJmAIEzCEOfRDmIAhTMAQJmAIEzCECRjCBAxhAoYwAUOYgCFMwBAmYAgTMIQJGMIEDGEChjCHfggTMIQJGMIEDGEChjABQ5iAIUzAECZgCBMwhAkYwgQMYQKGMAFDmIAhTMAQ5tAPYQKGMAFDmIAhTMAQJmAIEzCECRjCBAxhAoYwAUOYgCFMwBAmYAgTMIQJGMIc+iFMwBAmYAgTMIQJGMIEDGEChjABQ5iAIUzAECZgCBMwhAkYwgQMYQKGMAFDmEM/hAkYwgQMYQKGMAFDmIAhTMAQJmAIEzCECRjCBAxhAoYwAUOYgCFMwBAmYAjbnygIy9Dh28QAAAAASUVORK5CYII='
    const bytes = Buffer.from(base64, 'base64')
    const image = {
      type: 'image',
      file: {
        type: 'image/png',
        dimensions: { displayWidth: 320, displayHeight: 128 },
        base64,
      },
    }
    const row = {
      ...event(7, 'turn.tool_result'),
      // Recent, because tool output older than 30 days is not served.
      ts: new Date().toISOString(),
      payload: {
        toolName: 'Read',
        toolUseId: 'read-1',
        isError: false,
        result: {
          content: [
            { type: 'text', text: JSON.stringify(image) },
            { type: 'text', text: 'read completed' },
          ],
          details: image,
        },
      },
    }
    client.tailEvents = async (options) => {
      calls.tail.push(options)
      if (options.ledgerIncarnationId !== undefined && options.ledgerIncarnationId !== LEDGER) {
        throw new HrcDomainError(HrcErrorCode.CURSOR_INVALID, 'event ledger changed')
      }
      return { events: [row], ledgerIncarnationId: LEDGER, headHrcSeq: 7, truncated: false }
    }
    await withWiredServer(
      async ({ request, json }) => {
        const history = await request({
          method: 'GET',
          path: `/v1/mobile/history?${REMOTE_QUERY}&hostSessionId=${HOST_SESSION_ID}&generation=1`,
        })
        expect(history.status).toBe(200)
        const page = await json(history)
        expect(page).toMatchObject({
          atoms: [
            {
              sourceSeq: 7,
              payload: {
                frame: {
                  blocks: [
                    {
                      kind: 'tool_result',
                      text: 'read completed',
                      image: {
                        hrcSeq: 7,
                        ledgerIncarnationId: LEDGER,
                        toolUseId: 'read-1',
                        mime: 'image/png',
                        width: 320,
                        height: 128,
                        bytes: bytes.length,
                      },
                    },
                  ],
                },
              },
            },
          ],
        })
        expect(JSON.stringify(page)).not.toContain(base64)
        const imagePath = `/v1/mobile/sessions/${HOST_SESSION_ID}/images`
        const query = `${REMOTE_QUERY}&generation=1&ledgerIncarnationId=${LEDGER}`
        const response = await request({ method: 'GET', path: `${imagePath}/7?${query}` })
        expect(response.status).toBe(200)
        expect(response.headers.get('content-type')).toBe('image/png')
        expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes)
        expect(calls.tail.at(-1)).toEqual({
          scopeRef: SCOPE_REF,
          laneRef: 'main',
          hostSessionId: HOST_SESSION_ID,
          generation: 1,
          eventKind: 'turn.tool_result',
          beforeHrcSeq: 8,
          limit: 1,
          ledgerIncarnationId: LEDGER,
        })
        for (const path of [
          `${imagePath}/8?${query}`,
          `${imagePath}/7?${query.replace(LEDGER, 'retired-ledger')}`,
          `${imagePath}/7?${query.replace('generation=1', 'generation=2')}`,
        ]) {
          expect((await request({ method: 'GET', path })).status).toBe(404)
        }
      },
      { hrcClient: client, collaborationLedger: emptyLedger }
    )
    expect(calls.forbidden).toEqual([])
  })

  test('health advertises remote timeline/history only when HRC declares it', async () => {
    for (const capability of [true, false]) {
      const { client } = remoteHomeClient({ capability })
      await withWiredServer(
        async ({ request, json }) => {
          const body = await json<{ capabilities: Record<string, boolean> }>(
            await request({ method: 'GET', path: '/v1/mobile/health' })
          )
          expect(body.capabilities['remoteTimeline']).toBe(capability)
          expect(body.capabilities['remoteHistory']).toBe(capability)
          expect(body.capabilities['remoteLiteralInput']).toBe(false)
          expect(body.capabilities['remoteInterrupt']).toBe(false)
        },
        { hrcClient: client }
      )
    }
  })

  test('F12: input and interrupt that do not name a remote row are refused 422 and never reach the home', async () => {
    const { client, calls } = remoteHomeClient({ capability: true })
    await withWiredServer(
      async ({ request, json }) => {
        const input = await request({
          method: 'POST',
          path: `/v1/mobile/sessions/${HOST_SESSION_ID}/input`,
          body: {
            clientInputId: 'cli-t10418',
            text: 'must not reach svc',
            sessionRef: SESSION_REF,
          },
        })
        expect(input.status).toBe(422)
        expect(await json<{ code: string }>(input)).toMatchObject({ code: 'input_failed' })
        const interrupt = await request({
          method: 'POST',
          path: `/v1/mobile/sessions/${HOST_SESSION_ID}/interrupt`,
          body: { clientInputId: 'cli-t10418-int', sessionRef: SESSION_REF },
        })
        // Today's refusal for a hostSessionId this node does not hold.
        expect(interrupt.status).toBe(422)
        expect(await json<{ code: string }>(interrupt)).toMatchObject({ code: 'interrupt_failed' })
      },
      { hrcClient: client }
    )
    // The remote read lookup is never on the control path.
    expect(calls.continuity).toEqual([])
    expect(calls.forbidden).not.toContain('deliverLiteralBySelector')
    expect(calls.forbidden).not.toContain('interrupt')
  })
})
