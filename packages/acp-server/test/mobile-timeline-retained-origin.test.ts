import { describe, expect, test } from 'bun:test'
import { openAcpStateStore } from 'acp-state-store'
import type {
  HrcLifecycleEvent,
  HrcRunRecord,
  HrcRuntimeSnapshot,
  HrcSessionRecord,
} from 'hrc-core'
import type { CollaborationLedger } from 'wrkq-lib'

import type { AcpHrcClient, ResolvedAcpServerDeps } from '../src/deps.js'
import type { MobileWebSocketLike } from '../src/handlers/mobile-ws.js'
import { openMobileWebSocket } from '../src/handlers/mobile.js'

const HOST_SESSION_ID = 'hsid-retained-timeline'
const SCOPE_REF = 'agent:smokey:project:agent-control-plane:task:T-08575'
const GENERATION = 7
const NOW = '2026-09-16T18:00:00.000Z'

const session: HrcSessionRecord = {
  hostSessionId: HOST_SESSION_ID,
  scopeRef: SCOPE_REF,
  laneRef: 'main',
  generation: GENERATION,
  status: 'active',
  createdAt: NOW,
  updatedAt: NOW,
}

const runtime: HrcRuntimeSnapshot = {
  runtimeId: 'rt-retained-timeline',
  hostSessionId: HOST_SESSION_ID,
  scopeRef: SCOPE_REF,
  laneRef: 'main',
  generation: GENERATION,
  transport: 'tmux',
  harness: 'codex-cli',
  provider: 'openai',
  status: 'running',
  supportsInflightInput: true,
  activeRunId: 'run-live',
  createdAt: NOW,
  updatedAt: NOW,
}

const run: HrcRunRecord = {
  runId: 'run-live',
  hostSessionId: HOST_SESSION_ID,
  runtimeId: runtime.runtimeId,
  scopeRef: SCOPE_REF,
  laneRef: 'main',
  generation: GENERATION,
  transport: 'tmux',
  status: 'running',
  acceptedAt: NOW,
  startedAt: NOW,
  updatedAt: NOW,
}

function lifecycleEvent(
  hrcSeq: number,
  eventKind: string,
  input: {
    runId?: string | undefined
    evidenceOrigin?: 'retained' | undefined
    replayed?: boolean | undefined
    payload?: Record<string, unknown> | undefined
  } = {}
): HrcLifecycleEvent {
  return {
    hrcSeq,
    streamSeq: hrcSeq,
    ts: new Date(Date.parse(NOW) + hrcSeq * 1_000).toISOString(),
    hostSessionId: HOST_SESSION_ID,
    scopeRef: SCOPE_REF,
    laneRef: 'main',
    generation: GENERATION,
    category: eventKind.startsWith('runtime.') ? 'runtime' : 'turn',
    eventKind,
    replayed: input.replayed ?? false,
    ...(input.runId !== undefined ? { runId: input.runId } : {}),
    payload:
      input.payload ??
      (eventKind === 'turn.message'
        ? {
            type: 'message_end',
            message: { role: 'assistant', content: [{ type: 'text', text: 'historical reply' }] },
          }
        : { reason: eventKind }),
    ...(input.evidenceOrigin !== undefined ? { evidenceOrigin: input.evidenceOrigin } : {}),
  } as HrcLifecycleEvent & { evidenceOrigin?: 'retained' }
}

function emptyLedger(): CollaborationLedger {
  return {
    async pageMessagesByMember() {
      return {
        ledgerIncarnationId: 'wrkq-retained-timeline',
        headMessageSeq: 0,
        hasMoreBefore: false,
        hasMoreAfter: false,
        messages: [],
      }
    },
    async listMessagesByMember() {
      return { messages: [] }
    },
    async listMessagesByRoom() {
      return { messages: [] }
    },
    async say() {
      throw new Error('timeline test does not write collaboration messages')
    },
  }
}

type TimelineSnapshot = {
  type: string
  history: {
    atoms: Array<{
      sourceSeq: number
      logicalFrameId: string
      operation: 'append' | 'replace'
      prefixState: 'complete' | 'unknown'
    }>
  }
}

type TimelineFrame = { type: string; atom?: { sourceSeq: number } }
type LiveOptions = {
  keepOpen: true
  closes?: Array<{ code: number | undefined; reason: string | undefined }>
  live?: HrcLifecycleEvent[]
}

function openTimeline(events: HrcLifecycleEvent[]): Promise<TimelineSnapshot>
function openTimeline(
  events: HrcLifecycleEvent[],
  options: LiveOptions
): Promise<{ sent: TimelineFrame[] }>
async function openTimeline(events: HrcLifecycleEvent[], options?: LiveOptions) {
  const stateStore = openAcpStateStore({ dbPath: ':memory:' })
  const hrcClient = {
    getSession: async () => session,
    listSessions: async () => [session],
    listRuntimes: async () => [runtime],
    listLatestEventBySession: async () => [events.at(-1)].filter(Boolean),
    getLatestRunForSession: async () => run,
    tailEvents: async (options: { beforeHrcSeq?: number; limit: number }) => {
      const matching = events.filter(
        (event) => options.beforeHrcSeq === undefined || event.hrcSeq < options.beforeHrcSeq
      )
      const selected = matching.slice(-options.limit)
      return {
        events: selected,
        ledgerIncarnationId: 'hrc-retained-timeline',
        headHrcSeq: events.at(-1)?.hrcSeq ?? 0,
        truncated: matching.length > selected.length,
      }
    },
    watchBoundedEvents: () =>
      (async function* () {
        if (options?.live === undefined) return
        const ledgerIncarnationId = 'hrc-retained-timeline'
        yield { type: 'ready', ledgerIncarnationId, acceptedAfterHrcSeq: 0, replayHeadHrcSeq: 0 }
        for (const event of options.live) yield { type: 'event', ledgerIncarnationId, event }
        // End the stream only after the last row has reached the client.
        const last = options.live.at(-1)?.hrcSeq
        const delivered = () => sent.some((frame) => frame.atom?.sourceSeq === last)
        while (!delivered()) await Bun.sleep(1)
      })(),
  } as unknown as AcpHrcClient
  const deps: Pick<
    ResolvedAcpServerDeps,
    'hrcClient' | 'stateStore' | 'collaborationLedger' | 'commitWaker'
  > = {
    hrcClient,
    stateStore,
    collaborationLedger: emptyLedger(),
    commitWaker: {
      token: async () => 0,
      wait: (_token, { signal } = {}) =>
        new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve())),
    },
  }
  const sent: TimelineFrame[] = []
  const ws: MobileWebSocketLike = {
    data: {
      deps: deps as ResolvedAcpServerDeps,
      url: `http://acp.test/v1/mobile/sessions/${HOST_SESSION_ID}/timeline`,
      kind: 'timeline',
      version: 1,
      hostSessionId: HOST_SESSION_ID,
      abortController: new AbortController(),
    },
    send(raw) {
      const envelope = JSON.parse(raw) as TimelineFrame
      sent.push(envelope)
      if (envelope.type === 'snapshot' && options?.keepOpen !== true) {
        this.data.abortController.abort()
      }
      return raw.length
    },
    close(code?: number, reason?: string) {
      options?.closes?.push({ code, reason })
      // Bun's server close handler aborts the socket's controller.
      this.data.abortController.abort()
    },
  }

  try {
    await openMobileWebSocket(ws)
    if (options?.keepOpen === true) return { sent }
    return sent[0] as TimelineSnapshot
  } finally {
    stateStore.close()
  }
}

function baseEvents(): HrcLifecycleEvent[] {
  return [
    lifecycleEvent(1, 'runtime.interrupted'),
    lifecycleEvent(2, 'runtime.stale'),
    lifecycleEvent(3, 'runtime.interrupted', { runId: 'run-live' }),
  ]
}

// T-08575: present-origin status remains visible as append-only history and
// cannot collide with the logical frame IDs used by current status.
describe('T-08575 mobile timeline retained-origin projection', () => {
  test('T5 retained status is append-only history with collision-proof frame identity', async () => {
    const snapshot = await openTimeline([
      ...baseEvents(),
      lifecycleEvent(4, 'runtime.interrupted', { evidenceOrigin: 'retained' }),
      lifecycleEvent(5, 'runtime.stale', { evidenceOrigin: 'retained' }),
      lifecycleEvent(6, 'turn.message', {
        runId: 'run-hist',
        evidenceOrigin: 'retained',
      }),
    ])
    const atoms = snapshot.history.atoms
    expect(atoms.find((atom) => atom.sourceSeq === 4)).toMatchObject({
      operation: 'append',
      logicalFrameId: 'hrc-4',
      prefixState: 'unknown',
    })
    expect(atoms.find((atom) => atom.sourceSeq === 5)).toMatchObject({
      operation: 'append',
      logicalFrameId: 'hrc-5',
      prefixState: 'unknown',
    })
    expect(atoms.some((atom) => atom.sourceSeq === 6)).toBe(true)
    expect(
      atoms.filter((atom) => atom.operation === 'replace').map((atom) => atom.logicalFrameId)
    ).toEqual([
      `turn-status:${HOST_SESSION_ID}`,
      `session-status:${HOST_SESSION_ID}:${GENERATION}`,
      'turn-status:run-live',
    ])
  })

  for (const control of [
    { id: 'C', replayed: false },
    { id: "C'", replayed: true },
  ]) {
    test(`T5 ${control.id} ordinary-origin status keeps today's replace semantics`, async () => {
      const snapshot = await openTimeline([
        ...baseEvents(),
        lifecycleEvent(4, 'runtime.interrupted', { replayed: control.replayed }),
        lifecycleEvent(5, 'runtime.stale', { replayed: control.replayed }),
        lifecycleEvent(6, 'turn.message', {
          runId: 'run-hist',
          replayed: control.replayed,
        }),
      ])
      const atoms = snapshot.history.atoms
      expect(atoms.find((atom) => atom.sourceSeq === 4)).toMatchObject({
        operation: 'replace',
        logicalFrameId: `turn-status:${HOST_SESSION_ID}`,
      })
      expect(atoms.find((atom) => atom.sourceSeq === 5)).toMatchObject({
        operation: 'replace',
        logicalFrameId: `session-status:${HOST_SESSION_ID}:${GENERATION}`,
      })
      expect(atoms.some((atom) => atom.sourceSeq === 6)).toBe(true)
    })
  }
})

// HRC restart ends the bounded event stream cleanly. The socket must close
// reconnectably instead of staying open and silent behind the message poll.
describe('mobile timeline HRC stream end', () => {
  test('a cleanly ended HRC event stream closes the socket with a retryable 1012', async () => {
    const closes: Array<{ code: number | undefined; reason: string | undefined }> = []
    const result = await Promise.race([
      openTimeline(baseEvents(), { keepOpen: true, closes }),
      new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 2_000)),
    ])
    expect(result).not.toBe('hung')
    if (result === 'hung') return
    expect(closes).toEqual([{ code: 1012, reason: 'timeline stream ended' }])
    expect(result.sent.at(-1)).toMatchObject({
      type: 'error',
      code: 'timeline_stream_ended',
      retryable: true,
    })
  })
})

// T-16739: HRC adds prompts it once lost with their original time and a fresh
// sequence. The timeline orders by sequence, so showing one would put an old
// message at the live end.
describe('T-16739 recovered prompts stay out of the mobile timeline', () => {
  const prompt = (hrcSeq: number, text: string, recovered: boolean) =>
    lifecycleEvent(hrcSeq, 'turn.user_prompt', {
      evidenceOrigin: 'retained',
      payload: {
        type: 'message_end',
        message: { role: 'user', content: text },
        ...(recovered ? { recovered: { rowUuid: `row-${hrcSeq}`, text } } : {}),
      },
    })
  const reply = (hrcSeq: number) => lifecycleEvent(hrcSeq, 'turn.message', { runId: 'run-live' })

  test('the snapshot omits a recovered prompt and keeps one from a retained turn', async () => {
    const { history } = await openTimeline([
      reply(1),
      prompt(2, 'retained turn', false),
      prompt(3, 'recovered', true),
    ])
    expect(history.atoms.map((atom) => atom.sourceSeq)).toEqual([1, 2])
  })

  test('a live recovered prompt is not pushed and later rows still are', async () => {
    const { sent } = await openTimeline([reply(1)], {
      keepOpen: true,
      live: [prompt(2, 'recovered', true), reply(3)],
    })
    expect(
      sent.filter((frame) => frame.type === 'atom').map((frame) => frame.atom?.sourceSeq)
    ).toEqual([3])
  })

  test('a newest page of recovered prompts still opens on the conversation', async () => {
    const recovered = Array.from({ length: 60 }, (_, index) => prompt(index + 3, 'old', true))
    const { history } = await openTimeline([reply(1), reply(2), ...recovered])
    expect(history.atoms.map((atom) => atom.sourceSeq)).toEqual([1, 2])
  })
})
