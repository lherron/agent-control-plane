import { expect, test } from 'bun:test'
import { AsyncLocalStorage } from 'node:async_hooks'
import { openAcpStateStore } from 'acp-state-store'
import type { HrcLifecycleEvent } from 'hrc-core'
import type { CollaborationMessage } from 'wrkq-lib'

import type { AcpHrcClient, ResolvedAcpServerDeps } from '../src/deps.js'
import { handleMobileHistory } from '../src/handlers/mobile-timeline.js'
import type { MobileWebSocketLike } from '../src/handlers/mobile-ws.js'
import { openMobileWebSocket } from '../src/handlers/mobile.js'

const scopeRef = 'agent:cody:project:agent-control-plane:task:T-15483'
const hostSessionId = 'hsid-fanout'
const generation = 1
const ts = '2026-12-04T12:00:00.000Z'
const session = {
  scopeRef,
  hostSessionId,
  generation,
  laneRef: 'main',
  status: 'ready',
  createdAt: ts,
}
const event: HrcLifecycleEvent = {
  ...session,
  category: 'turn',
  hrcSeq: 1,
  streamSeq: 1,
  eventKind: 'turn.message',
  replayed: false,
  payload: { text: 'assistant response' },
  ts,
}
const message: CollaborationMessage = {
  messageId: 'EN-00101',
  messageSeq: 1,
  groupId: 'EN-00101',
  roomKey: 'T-15483',
  sender: { principalRef: 'agent:cody', scopeRef: 'cody@agent-control-plane:T-15483' },
  recipient: { principalRef: 'agent:lance' },
  obligation: 'fyi',
  state: 'pending',
  body: 'outbound collaboration',
  createdAt: ts,
  updatedAt: ts,
}

function observer() {
  return {
    hrc: Promise.withResolvers<void>(),
    wrkq: Promise.withResolvers<void>(),
    followed: Promise.withResolvers<void>(),
    hrcDone: Promise.withResolvers<void>(),
    wrkqDone: Promise.withResolvers<void>(),
    abort: new AbortController(),
    envelopes: [] as Array<Record<string, unknown>>,
  }
}

function idle(signal: AbortSignal) {
  return signal.aborted
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
}

test('two timeline readers see identical forward atoms when their HRC and WRKQ deliveries cross', async () => {
  const left = observer()
  const right = observer()
  const local = new AsyncLocalStorage<ReturnType<typeof observer>>()
  const stateStore = openAcpStateStore({ dbPath: ':memory:' })
  let hrcIncarnation = 'hrc-fanout'
  let hrcHistory: HrcLifecycleEvent[] = []
  let wrkqHistory: CollaborationMessage[] = []
  const hrcClient = {
    getSession: async () => session,
    listSessions: async () => [session],
    listRuntimes: async () => [],
    listLatestEventBySession: async () => [],
    getLatestRunForSession: async () => undefined,
    tailEvents: async (options: { beforeHrcSeq?: number }) => ({
      events: hrcHistory.filter(
        (row) => options.beforeHrcSeq === undefined || row.hrcSeq < options.beforeHrcSeq
      ),
      ledgerIncarnationId: hrcIncarnation,
      headHrcSeq: hrcHistory.at(-1)?.hrcSeq ?? 0,
      truncated: false,
    }),
    async *watchBoundedEvents() {
      const reader = local.getStore()!
      yield {
        type: 'ready',
        ledgerIncarnationId: 'hrc-fanout',
        acceptedAfterHrcSeq: 0,
        replayHeadHrcSeq: 0,
      }
      reader.followed.resolve()
      await reader.hrc.promise
      yield { type: 'event', ledgerIncarnationId: 'hrc-fanout', event }
      reader.hrcDone.resolve()
      await idle(reader.abort.signal)
    },
  } as unknown as AcpHrcClient
  const deps = {
    hrcClient,
    stateStore,
    collaborationLedger: {
      async pageMessagesByMember(input: { afterMessageSeq?: number }) {
        const reader = local.getStore()!
        const liveFirstRead = reader !== undefined && input.afterMessageSeq === 0
        if (liveFirstRead) await reader.wrkq.promise
        const messages = liveFirstRead
          ? [message]
          : wrkqHistory.filter(
              (row) => input.afterMessageSeq === undefined || row.messageSeq > input.afterMessageSeq
            )
        return {
          messages,
          ledgerIncarnationId: 'wrkq-fanout',
          headMessageSeq: liveFirstRead ? 1 : (wrkqHistory.at(-1)?.messageSeq ?? 0),
          hasMoreBefore: false,
          hasMoreAfter: false,
        }
      },
    },
    commitWaker: {
      token: async () => 0,
      async wait() {
        const reader = local.getStore()!
        reader.wrkqDone.resolve()
        await idle(reader.abort.signal)
      },
    },
  } as ResolvedAcpServerDeps
  const connect = (reader: ReturnType<typeof observer>) => {
    const ws: MobileWebSocketLike = {
      data: {
        deps,
        version: 1,
        kind: 'timeline',
        hostSessionId,
        url: `http://acp.test/v1/mobile/sessions/${hostSessionId}/timeline`,
        abortController: reader.abort,
      },
      send(body) {
        reader.envelopes.push(JSON.parse(body) as Record<string, unknown>)
        return body.length
      },
      close() {
        reader.abort.abort()
      },
    }
    return local.run(reader, () => openMobileWebSocket(ws))
  }
  const openHistory = () =>
    handleMobileHistory({
      deps: { ...deps },
      url: new URL(
        `http://acp.test/v1/mobile/history?sessionRef=${encodeURIComponent(`${scopeRef}/lane:main`)}&hostSessionId=${hostSessionId}&generation=${generation}`
      ),
    } as Parameters<typeof handleMobileHistory>[0])
  const atoms = ({ envelopes }: ReturnType<typeof observer>) =>
    envelopes
      .filter((envelope) => envelope['type'] === 'atom')
      .map((envelope) => {
        const atom = envelope['atom'] as { sourceKind: string; timelineOrdinal: string }
        return [atom.sourceKind, atom.timelineOrdinal]
      })
  const waitForAtoms = async (count: number) => {
    for (let attempt = 0; attempt < 50; attempt++) {
      if ([left, right].every((reader) => atoms(reader).length === count)) return
      await Bun.sleep(10)
    }
  }
  const sockets = [connect(left), connect(right)]
  try {
    await Promise.all([left.followed.promise, right.followed.promise])
    const identity = { sessionRef: `${scopeRef}/lane:main`, hostSessionId, generation }
    const active = stateStore.mobileTimeline.getActive(identity)!
    expect(active.maxTimelineOrdinal).toBeNull()
    stateStore.mobileTimeline.prependAtoms({
      projectionEpoch: active.projectionEpoch,
      hrcBeforeSeq: active.hrcBeforeSeq,
      messageBeforeSeq: active.messageBeforeSeq,
      hrcExhaustedBefore: true,
      wrkqExhaustedBefore: true,
      atoms: [
        {
          atomId: 'historical-only',
          logicalFrameId: 'historical-only',
          operation: 'append',
          sourceKind: 'hrc',
          sourceSeq: 0,
          sourceTs: ts,
          payload: {},
          prefixState: 'complete',
        },
      ],
    })
    expect(
      stateStore.mobileTimeline.listNewest(active.projectionEpoch, 1)[0]?.timelineOrdinal
    ).toBe('-1')
    left.hrc.resolve()
    await left.hrcDone.promise
    right.wrkq.resolve()
    await right.wrkqDone.promise
    await waitForAtoms(2)
    // Neither socket has received its second producer row yet.
    expect([atoms(left), atoms(right)]).toEqual([
      [
        ['hrc', '0'],
        ['wrkq', '1'],
      ],
      [
        ['hrc', '0'],
        ['wrkq', '1'],
      ],
    ])
    right.hrc.resolve()
    left.wrkq.resolve()
    await Promise.all([right.hrcDone.promise, left.wrkqDone.promise])
    expect([atoms(left), atoms(right)]).toEqual([
      [
        ['hrc', '0'],
        ['wrkq', '1'],
      ],
      [
        ['hrc', '0'],
        ['wrkq', '1'],
      ],
    ])
    for (const reader of [left, right]) {
      const frameIds = reader.envelopes
        .filter((envelope) => envelope['type'] === 'frame')
        .map((envelope) => (envelope['frame'] as { frameId: string }).frameId)
      expect(frameIds).toEqual(['hrc-1', 'msg-EN-00101'])
    }

    // Production HTTP resolves a distinct dependency object over the same store.
    hrcHistory = [event, { ...event, hrcSeq: 2, streamSeq: 2, payload: { text: 'HTTP catch-up' } }]
    wrkqHistory = [message]
    expect((await openHistory()).status).toBe(200)
    await waitForAtoms(3)
    for (const reader of [left, right]) {
      expect(atoms(reader)).toEqual([
        ['hrc', '0'],
        ['wrkq', '1'],
        ['hrc', '2'],
      ])
    }

    hrcIncarnation = 'hrc-fanout-replaced'
    expect((await openHistory()).status).toBe(200)
    await Promise.all(sockets)
    for (const reader of [left, right]) {
      expect(atoms(reader)).toEqual([
        ['hrc', '0'],
        ['wrkq', '1'],
        ['hrc', '2'],
      ])
      expect(reader.envelopes.at(-1)).toMatchObject({
        type: 'error',
        code: 'timeline_reset_required',
      })
    }
  } finally {
    for (const reader of [left, right]) {
      reader.abort.abort()
      reader.hrc.resolve()
      reader.wrkq.resolve()
    }
    await Promise.allSettled(sockets)
    stateStore.close()
  }
})
