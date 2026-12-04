import { describe, expect, test } from 'bun:test'
import { openAcpStateStore } from 'acp-state-store'
import type {
  HrcEventTail,
  HrcInputPresentation,
  HrcInputPresentationCoverage,
  HrcLifecycleEvent,
} from 'hrc-core'
import type { CollaborationMessage, CollaborationMessagePage } from 'wrkq-lib'

import { projectTimelineEvent } from '../src/handlers/mobile-timeline.js'
import {
  MobileTimelineCursorInvalidError,
  MobileTimelineItemOversizeError,
  MobileTimelineMalformedCursorError,
  MobileTimelineSourcePositionExhaustedError,
  MobileTimelineSourceViewUnavailableError,
} from '../src/mobile-timeline-errors.js'
import { createMobileTimelineProjector } from '../src/mobile-timeline-projector.js'

const IDENTITY = {
  sessionRef: 'agent:cody:project:agent-control-plane:task:T-07718/lane:main',
  hostSessionId: 'hsid-t07718-projector',
  generation: 4,
  memberRef: 'cody@agent-control-plane:T-07718',
}

function event(hrcSeq: number, text: string, ts: string, frame = 'assistant'): HrcLifecycleEvent {
  return {
    hrcSeq,
    streamSeq: hrcSeq,
    ts,
    hostSessionId: IDENTITY.hostSessionId,
    scopeRef: 'agent:cody:project:agent-control-plane:task:T-07718',
    laneRef: 'main',
    generation: IDENTITY.generation,
    category: 'turn',
    eventKind: 'turn.message',
    replayed: false,
    payload: { text, frame },
  }
}

/** A raw HRC row that is read and consumed but projects to no public atom. */
function nonProjecting(hrcSeq: number, ts: string): HrcLifecycleEvent {
  return event(hrcSeq, `noise ${hrcSeq}`, ts, 'noise')
}

function message(messageSeq: number, body: string, createdAt: string): CollaborationMessage {
  return {
    messageId: `EN-${String(messageSeq).padStart(5, '0')}`,
    messageSeq,
    roomKey: 'T-07718',
    groupId: `EN-${String(messageSeq).padStart(5, '0')}`,
    sender: { principalRef: 'agent:lance' },
    recipient: { principalRef: 'agent:cody', scopeRef: IDENTITY.memberRef },
    obligation: 'reply_required',
    state: 'pending',
    body,
    createdAt,
    updatedAt: createdAt,
  }
}

function fixture(
  extra: Partial<
    Pick<
      Parameters<typeof createMobileTimelineProjector>[0],
      'collaborationMatchesHrc' | 'projectHrc'
    >
  > = {}
) {
  const events: HrcLifecycleEvent[] = []
  const messages: CollaborationMessage[] = []
  const reads = { hrc: 0, wrkq: 0 }
  let hrcIncarnation = 'hrc-a'
  let wrkqIncarnation = 'wrkq-a'
  let view: HrcInputPresentationCoverage | Error | undefined
  const state = openAcpStateStore({ dbPath: ':memory:' })
  const projector = createMobileTimelineProjector({
    store: state.mobileTimeline,
    hrcClient: {
      async tailEvents(options): Promise<HrcEventTail> {
        reads.hrc += 1
        if (view instanceof Error) throw view
        const matching = events.filter(
          (item) =>
            item.hostSessionId === options.hostSessionId &&
            item.generation === options.generation &&
            (options.beforeHrcSeq === undefined || item.hrcSeq < options.beforeHrcSeq)
        )
        const selected = matching.slice(-options.limit)
        return {
          events: selected,
          ledgerIncarnationId: hrcIncarnation,
          headHrcSeq: events.at(-1)?.hrcSeq ?? 0,
          truncated: matching.length > selected.length,
          ...(view !== undefined ? { inputPresentation: view } : {}),
        }
      },
    },
    collaborationLedger: {
      async pageMessagesByMember(input): Promise<CollaborationMessagePage> {
        reads.wrkq += 1
        const matching = messages.filter(
          (item) =>
            (input.beforeMessageSeq === undefined || item.messageSeq < input.beforeMessageSeq) &&
            (input.afterMessageSeq === undefined || item.messageSeq > input.afterMessageSeq)
        )
        const selected =
          input.afterMessageSeq === undefined
            ? matching.slice(-input.limit)
            : matching.slice(0, input.limit)
        return {
          ledgerIncarnationId: wrkqIncarnation,
          headMessageSeq: messages.at(-1)?.messageSeq ?? 0,
          hasMoreBefore: matching.length > selected.length && input.beforeMessageSeq !== undefined,
          hasMoreAfter: matching.length > selected.length && input.afterMessageSeq !== undefined,
          messages: selected,
        }
      },
    },
    projectHrc(item) {
      const payload = item.payload as { text: string; frame: string }
      if (payload.frame === 'noise') return undefined
      return {
        logicalFrameId: payload.frame,
        operation: 'append',
        payload: { blocks: [{ kind: 'markdown', text: payload.text }] },
        prefixState: 'unknown',
      }
    },
    projectCollaboration(item) {
      return {
        logicalFrameId: `tool:${item.messageId}`,
        operation: 'append',
        payload: { blocks: [{ kind: 'markdown', text: item.body }] },
        prefixState: 'complete',
      }
    },
    ...extra,
  })
  return {
    events,
    messages,
    setView(next: typeof view) {
      view = next
    },
    projector,
    reads,
    state,
    replaceHrc: () => {
      hrcIncarnation = 'hrc-b'
    },
    replaceWrkq: () => {
      wrkqIncarnation = 'wrkq-b'
    },
  }
}

test('fresh pages check the home view with committed atoms and receipts survive until replacement', async () => {
  const fx = fixture()
  try {
    fx.events.push(
      event(1, 'older', '2026-08-30T01:00:01Z'),
      event(2, 'newest', '2026-08-30T01:00:02Z')
    )
    const first = await fx.projector.open(IDENTITY, { target: 1 })
    const cursor = first.olderCursor!
    const receipt = await fx.projector.page(IDENTITY, cursor, { target: 2 })
    const disconnected = new Error('owner transport failed')
    fx.setView(disconnected)
    const beforeReplay = { ...fx.reads }
    expect(await fx.projector.page(IDENTITY, cursor, { target: 2 })).toEqual(receipt)
    expect(fx.reads).toEqual(beforeReplay)
    await expect(fx.projector.page(IDENTITY, cursor, { target: 1 })).rejects.toBe(disconnected)
    await expect(fx.projector.open(IDENTITY)).rejects.toBe(disconnected)

    fx.setView({ version: 'v1', coverage: 'partial' })
    await expect(fx.projector.page(IDENTITY, cursor, { target: 1 })).rejects.toBeInstanceOf(
      MobileTimelineSourceViewUnavailableError
    )
    await expect(fx.projector.open(IDENTITY)).rejects.toBeInstanceOf(
      MobileTimelineSourceViewUnavailableError
    )
    expect(fx.state.mobileTimeline.getActive(IDENTITY)?.projectionEpoch).toBe(first.projectionEpoch)

    fx.setView({ version: 'v1', coverage: 'complete' })
    await expect(fx.projector.page(IDENTITY, cursor, { target: 1 })).rejects.toBeInstanceOf(
      MobileTimelineCursorInvalidError
    )
    const enriched = await fx.projector.open(IDENTITY, { target: 1 })
    expect(enriched.resetReason).toBe('input_presentation_view_changed')
    expect(enriched.projectionEpoch).not.toBe(first.projectionEpoch)
    await expect(fx.projector.page(IDENTITY, cursor, { target: 2 })).rejects.toBeInstanceOf(
      MobileTimelineCursorInvalidError
    )
    const enrichedCursor = enriched.olderCursor!
    const enrichedReceipt = await fx.projector.page(IDENTITY, enrichedCursor, { target: 1 })

    fx.setView(undefined)
    expect(await fx.projector.page(IDENTITY, enrichedCursor, { target: 1 })).toEqual(
      enrichedReceipt
    )
    await expect(fx.projector.page(IDENTITY, enrichedCursor, { target: 2 })).rejects.toBeInstanceOf(
      MobileTimelineCursorInvalidError
    )
    const classic = await fx.projector.open(IDENTITY)
    expect(classic.resetReason).toBe('input_presentation_view_changed')
    expect(classic.projectionEpoch).not.toBe(enriched.projectionEpoch)
  } finally {
    fx.state.close()
  }
})

test('uses the same exact thought selector at admission and proof and preserves prompt identity', () => {
  const ts = '2026-08-30T01:00:01Z'
  const thought =
    '[c2] Lance added a thought to W-15485 (C-44102): First line\n\nImage ref ATT-00221'
  const payload = {
    type: 'message_end',
    message: { role: 'user', content: thought },
  }
  const context = {
    invocationId: 'invocation',
    runId: 'input-run',
    inputId: 'input',
    originKind: 'human',
    originActor: 'agent:lance',
    dispatchKeyClass: 'hex64',
  } as const
  const source: HrcLifecycleEvent = {
    ...event(10, '', ts),
    scopeRef: 'agent:vesta:project:c2:task:W-15485',
    eventKind: 'turn.user_prompt',
    runId: context.runId,
    payload,
    inputPresentation: { ...context, kind: 'admission' },
  }
  const proof = {
    ...context,
    kind: 'absorbed',
    turnId: 'carrier-turn',
    carrierRunId: 'carrier-run',
    source: { hrcSeq: source.hrcSeq, runId: context.runId, payload },
    proof: { eventKind: 'submission.absorbed', seq: 5 },
  } satisfies HrcInputPresentation
  const anchor: HrcLifecycleEvent = {
    ...source,
    hrcSeq: 13,
    eventKind: 'broker.submission.milestone',
    payload: { milestone: 'handed_to_harness' },
    inputPresentation: proof,
  }
  expect(projectTimelineEvent(source)).toBeUndefined()
  expect(projectTimelineEvent(anchor)).toMatchObject({
    frameKind: 'user_prompt',
    runId: context.runId,
    turnId: proof.turnId,
    lastHrcSeq: 13,
    sourceEvents: [
      { hrcSeq: 10, eventKind: 'turn.user_prompt' },
      { hrcSeq: 13, eventKind: 'broker.submission.milestone' },
    ],
    blocks: [
      {
        kind: 'markdown',
        text: thought,
        payload: {
          ...payload,
          inputPresentation: { inputId: context.inputId, carrierRunId: proof.carrierRunId },
        },
      },
    ],
  })
  const mobileContext = { ...context, dispatchKeyClass: 'mobile-input' } as const
  expect(
    projectTimelineEvent({
      ...source,
      inputPresentation: { ...mobileContext, kind: 'admission' },
    })
  ).toMatchObject({
    runId: context.runId,
    lastHrcSeq: source.hrcSeq,
    sourceEvents: [{ hrcSeq: source.hrcSeq, eventKind: source.eventKind }],
    blocks: [{ text: thought, payload }],
  })
  expect(
    projectTimelineEvent({
      ...anchor,
      inputPresentation: { ...proof, ...mobileContext },
    })
  ).toBeUndefined()
  for (const mismatch of [
    { scopeRef: 'agent:vesta:project:c2:task:W-15486' },
    { laneRef: 'side' },
  ]) {
    expect(projectTimelineEvent({ ...source, ...mismatch })?.frameKind).toBe('user_prompt')
    expect(projectTimelineEvent({ ...anchor, ...mismatch })).toBeUndefined()
  }
})

test('suppresses the proved launch echo independently of the startup placement', () => {
  const ts = '2026-08-30T01:00:01Z'
  const launch = { runId: 'launch-run', invocationId: 'launch-invocation' }
  const text = 'Frozen startup prompt\n\nPreserve line breaks.'
  const echo = {
    ...event(10, text, ts),
    runId: launch.runId,
    eventKind: 'turn.user_prompt',
    inputPresentation: { ...launch, kind: 'startup_echo' } as const,
  }
  expect(projectTimelineEvent(echo)).toBeUndefined()
  expect(
    projectTimelineEvent({ ...echo, runId: 'distinct-input', inputPresentation: undefined })
  ).toMatchObject({ frameKind: 'user_prompt', runId: 'distinct-input' })
  expect(
    projectTimelineEvent({
      ...event(12, '', ts),
      eventKind: 'broker.submission.milestone',
      inputPresentation: {
        ...launch,
        kind: 'startup',
        carrierRunId: launch.runId,
        text,
        turnId: 'launch-turn',
        submissionId: 'launch-submission',
        proof: { eventKind: 'submission.executed', seq: 7 },
      },
    })
  ).toMatchObject({
    frameKind: 'user_prompt',
    runId: launch.runId,
    sourceEvents: [{ hrcSeq: 12, eventKind: 'broker.submission.milestone' }],
    blocks: [{ kind: 'markdown', text: `## Startup prompt\n\n${text}` }],
  })
})

test('live proof and one-atom history pages use the same startup and thought anchors', async () => {
  const fx = fixture({
    projectHrc(row) {
      const frame = projectTimelineEvent(row)
      if (frame === undefined) return undefined
      return {
        logicalFrameId: frame.frameId,
        operation: 'append',
        payload: { frame },
        prefixState: 'complete',
      }
    },
  })
  const identity = {
    ...IDENTITY,
    sessionRef: 'agent:vesta:project:c2:task:W-15485/lane:main',
    memberRef: 'vesta@c2:W-15485',
  }
  const row = (seq: number, kind: string, text: string, runId: string): HrcLifecycleEvent => ({
    ...event(seq, text, `2026-08-30T01:00:0${seq}Z`),
    scopeRef: 'agent:vesta:project:c2:task:W-15485',
    eventKind: kind,
    runId,
  })
  const launch = { invocationId: 'invocation', runId: 'startup-run' }
  const input = {
    invocationId: launch.invocationId,
    runId: 'thought-run',
    inputId: 'thought-input',
    originKind: 'human',
    originActor: 'agent:lance',
    dispatchKeyClass: 'hex64',
  } as const
  const thoughtPayload = {
    type: 'message_end',
    message: {
      role: 'user',
      content: '[c2] Lance added a thought to W-15485 (C-44102): Thought.',
    },
  }
  try {
    fx.setView({ version: 'v1', coverage: 'complete' })
    fx.events.push(
      {
        ...row(1, 'turn.user_prompt', 'Startup.', launch.runId),
        inputPresentation: { ...launch, kind: 'startup_echo' },
      },
      {
        ...row(2, 'broker.submission.milestone', '', launch.runId),
        inputPresentation: {
          ...launch,
          kind: 'startup',
          turnId: 'startup-turn',
          carrierRunId: launch.runId,
          submissionId: 'startup-submission',
          text: 'Startup.',
          proof: { eventKind: 'submission.executed', seq: 1 },
        },
      },
      {
        ...row(3, 'turn.user_prompt', '', input.runId),
        payload: thoughtPayload,
        inputPresentation: { ...input, kind: 'admission' },
      },
      row(4, 'turn.message', 'Startup reply.', launch.runId)
    )
    const opened = await fx.projector.open(identity, { target: 1 })
    expect(opened.atoms.map((atom) => atom.sourceSeq)).toEqual([4])
    expect(opened.highWater.hrcSeq).toBe(4)
    const execution: HrcLifecycleEvent = {
      ...row(5, 'broker.turn.origin', '', input.runId),
      inputPresentation: {
        ...input,
        kind: 'executed',
        turnId: 'thought-turn',
        carrierRunId: input.runId,
        source: { hrcSeq: 3, runId: input.runId, payload: thoughtPayload },
        proof: { eventKind: 'turn.started', seq: 8 },
      },
    }
    const reply = row(6, 'turn.message', 'Thought reply.', input.runId)
    fx.events.push(execution, reply)
    const live = await fx.projector.admitLiveHrc(
      identity,
      execution,
      undefined,
      opened.projectionEpoch
    )
    expect(live.map((atom) => atom.sourceSeq)).toEqual([5])
    await fx.projector.admitLiveHrc(identity, reply, undefined, opened.projectionEpoch)

    const reopened = await fx.projector.open(identity, { target: 1 })
    expect(reopened.projectionEpoch).toBe(opened.projectionEpoch)
    const all = [...reopened.atoms]
    let cursor = reopened.olderCursor
    for (let page = 0; cursor !== null && page < 10; page++) {
      const older = await fx.projector.page(identity, cursor, { target: 1 })
      all.unshift(...older.atoms)
      cursor = older.olderCursor
    }
    expect(cursor).toBeNull()
    expect(all.map((atom) => atom.sourceSeq)).toEqual([2, 4, 5, 6])
    expect(all[2]).toEqual(live[0])
    expect(new Set(all.map((atom) => atom.atomId)).size).toBe(all.length)
  } finally {
    fx.state.close()
  }
})

function decodeCursor(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as Record<string, unknown>
}

function rewriteCursor(token: string, change: (value: Record<string, unknown>) => void): string {
  const value = decodeCursor(token)
  change(value)
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

/** Walks `olderCursor` to exhaustion and returns every atom oldest-first. */
async function walkOlder(
  fx: ReturnType<typeof fixture>,
  page: { atoms: Array<{ sourceKind: string; sourceSeq: number }>; olderCursor: string | null },
  target: number
) {
  const walked: Array<{ sourceKind: string; sourceSeq: number }> = [...page.atoms]
  let cursor = page.olderCursor
  for (let guard = 0; cursor !== null && guard < 50; guard += 1) {
    const older = await fx.projector.page(IDENTITY, cursor, { target })
    walked.unshift(...older.atoms)
    cursor = older.olderCursor
  }
  return walked.map((atom) => `${atom.sourceKind}:${atom.sourceSeq}`)
}

describe('mobile timeline projector', () => {
  test('admits direct envelopes through sparse reverse and forward room pages', async () => {
    const fx = fixture()
    const bystander = {
      ...IDENTITY,
      sessionRef: 'agent:stella:project:agent-control-plane:task:T-07718/lane:main',
      hostSessionId: 'hsid-bystander',
      memberRef: 'stella@agent-control-plane:T-07718',
    }
    const unrelated = (seq: number): CollaborationMessage => ({
      ...message(seq, 'room traffic', '2026-08-30T01:00:05Z'),
      recipient: { principalRef: 'agent:mable', scopeRef: 'mable@agent-control-plane:primary' },
    })
    try {
      const direct = message(1, 'direct recipient', '2026-08-30T01:00:01Z')
      fx.messages.push(direct, unrelated(2), unrelated(3))
      const recipient = await fx.projector.open(IDENTITY, { target: 1 })
      expect(recipient.atoms.map((atom) => atom.sourceSeq)).toEqual([1])
      expect(recipient.highWater.messageSeq).toBe(3)
      expect((await fx.projector.open(bystander, { target: 1 })).atoms).toEqual([])
      expect(await fx.projector.admitLiveCollaboration(bystander, direct)).toEqual([])

      const sent = {
        ...unrelated(5),
        sender: { principalRef: 'agent:cody', scopeRef: IDENTITY.memberRef },
      }
      fx.messages.push(unrelated(4), sent, unrelated(6))
      const caughtUp = await fx.projector.open(IDENTITY, { target: 2, maxAtoms: 3 })
      expect(caughtUp.atoms.map((atom) => atom.sourceSeq)).toEqual([1, 5])
      expect(caughtUp.projectionEpoch).toBe(recipient.projectionEpoch)
      expect(caughtUp.highWater.messageSeq).toBe(6)
    } finally {
      fx.state.close()
    }
  })

  test('checks lifetime on fresh reads and replays receipts without owner reads until retirement', async () => {
    const fx = fixture()
    const startedAt = '2026-08-30T01:00:00.000Z'
    const boundary = '2026-08-30T01:00:02.123Z'
    let endedAt: string | undefined
    let lifetimeUnavailable = false
    const readCountAtLifetime: number[] = []
    const identity = {
      ...IDENTITY,
      async readCollaborationLifetime() {
        if (lifetimeUnavailable) throw new Error('lifetime owner unavailable')
        readCountAtLifetime.push(fx.reads.wrkq)
        return { startedAt, endedAt }
      },
    }
    try {
      fx.messages.push(
        message(1, 'inside', '2026-08-30T01:00:01Z'),
        message(2, 'in the rollover second', '2026-08-30T01:00:02Z')
      )
      const open = await fx.projector.open(identity, { target: 1 })
      expect(readCountAtLifetime).toEqual([1])
      expect(open.atoms.map((atom) => atom.sourceSeq)).toEqual([2])
      const cursor = open.olderCursor
      if (cursor === null) throw new Error('expected older history')
      const receipt = await fx.projector.page(identity, cursor, { target: 1 })
      expect(receipt.atoms.map((atom) => atom.sourceSeq)).toEqual([1])

      endedAt = boundary
      const readsBeforeReplay = { ...fx.reads }
      lifetimeUnavailable = true
      expect(await fx.projector.page(identity, cursor, { target: 1 })).toEqual(receipt)
      expect(fx.reads).toEqual(readsBeforeReplay)
      lifetimeUnavailable = false
      await expect(fx.projector.page(identity, cursor, { target: 2 })).rejects.toBeInstanceOf(
        MobileTimelineCursorInvalidError
      )
      expect(fx.reads).toEqual(readsBeforeReplay)
      const postRollover = message(3, 'after rollover', '2026-08-30T01:00:03Z')
      fx.messages.push(postRollover)
      const rebuilt = await fx.projector.open(identity)
      expect(rebuilt.resetReason).toBe('generation_lifetime_changed')
      await expect(fx.projector.page(identity, cursor, { target: 1 })).rejects.toBeInstanceOf(
        MobileTimelineCursorInvalidError
      )
      expect(rebuilt.atoms.map((atom) => atom.sourceSeq)).toEqual([1])
      expect(rebuilt.highWater.messageSeq).toBe(3)
      expect(await fx.projector.admitLiveCollaboration(identity, postRollover)).toEqual([])
      expect((await fx.projector.open(identity)).projectionEpoch).toBe(rebuilt.projectionEpoch)
    } finally {
      fx.state.close()
    }
  })

  test('orders whole-second envelopes before later fractional HRC timestamps on catch-up', async () => {
    const fx = fixture()
    try {
      fx.events.push(event(1, 'seed', '2026-08-30T01:00:00.000Z'))
      await fx.projector.open(IDENTITY)
      fx.events.push(event(2, 'later', '2026-08-30T01:00:01.100Z'))
      fx.messages.push(message(5, 'earlier', '2026-08-30T01:00:01Z'))
      const caughtUp = await fx.projector.open(IDENTITY)
      expect(caughtUp.atoms.map((atom) => [atom.sourceKind, atom.sourceSeq])).toEqual([
        ['hrc', 1],
        ['wrkq', 5],
        ['hrc', 2],
      ])
    } finally {
      fx.state.close()
    }
  })

  test.each(['live', 'catch-up'])('appends an older envelope during %s admission', async (mode) => {
    const fx = fixture()
    try {
      fx.events.push(
        event(1, 'older history', '2026-08-30T01:00:00Z'),
        event(2, 'already committed', '2026-08-30T01:00:02.100Z')
      )
      const initial = await fx.projector.open(IDENTITY, { target: 1 })
      const cursor = initial.olderCursor
      if (cursor === null) throw new Error('expected a cursor for older history')
      const options = { expectedProjectionEpoch: initial.projectionEpoch }
      const late = message(1, 'delayed envelope', '2026-08-30T01:00:01Z')
      fx.messages.push(late)
      if (mode === 'live') {
        const admitted = await fx.projector.admitLiveCollaboration(IDENTITY, late, options)
        expect(admitted.map((atom) => atom.timelineOrdinal)).toEqual(['1'])
      }
      const opened = await fx.projector.open(IDENTITY)
      expect(opened.projectionEpoch).toBe(initial.projectionEpoch)
      expect(opened.atoms).toEqual([
        ...initial.atoms,
        expect.objectContaining({
          sourceKind: 'wrkq',
          sourceSeq: 1,
          timelineOrdinal: '1',
          payload: { blocks: [{ kind: 'markdown', text: late.body }] },
        }),
      ])
      expect(opened.highWater).toEqual({ hrcSeq: 2, messageSeq: 1 })
      expect(await fx.projector.admitLiveCollaboration(IDENTITY, late, options)).toEqual([])
      expect(await fx.projector.open(IDENTITY)).toEqual(opened)
      const older = await fx.projector.page(IDENTITY, cursor)
      expect(older.atoms.map((atom) => [atom.sourceSeq, atom.timelineOrdinal])).toEqual([[1, '-1']])
      expect(await fx.projector.page(IDENTITY, cursor)).toEqual(older)

      fx.replaceHrc()
      const rebuilt = await fx.projector.open(IDENTITY)
      expect(rebuilt.resetReason).toBe('producer_incarnation_changed')
      await expect(
        fx.projector.admitLiveHrc(
          IDENTITY,
          event(3, 'stale', '2026-08-30T01:00:03Z'),
          undefined,
          initial.projectionEpoch
        )
      ).rejects.toBeInstanceOf(MobileTimelineCursorInvalidError)
    } finally {
      fx.state.close()
    }
  })

  test('admits one closed recent cohort with distinct A1/tool/A2 atom ordinals', async () => {
    const fx = fixture()
    try {
      fx.events.push(
        event(1, 'A1', '2026-08-30T01:00:01.000Z'),
        event(2, 'A2', '2026-08-30T01:00:03.000Z')
      )
      fx.messages.push(message(1, 'tool T', '2026-08-30T01:00:02.000Z'))

      const opened = await fx.projector.open(IDENTITY)
      expect(opened.atoms.map((item) => [item.payload.blocks, item.timelineOrdinal])).toEqual([
        [[{ kind: 'markdown', text: 'A1' }], '0'],
        [[{ kind: 'markdown', text: 'tool T' }], '1'],
        [[{ kind: 'markdown', text: 'A2' }], '2'],
      ])
      expect(opened.atoms.map((item) => item.logicalFrameId)).toEqual([
        'assistant',
        'tool:EN-00001',
        'assistant',
      ])
      expect(opened.resetReason).toBeUndefined()
    } finally {
      fx.state.close()
    }
  })

  // ── T-07728 ────────────────────────────────────────────────────────────────

  test('delivers the HRC head a wrkq-only first cohort selected none of', async () => {
    const fx = fixture()
    try {
      for (let seq = 1; seq <= 4; seq += 1) {
        fx.events.push(event(seq, `assistant ${seq}`, `2026-08-30T00:00:0${seq}.000Z`))
      }
      for (let seq = 1; seq <= 5; seq += 1) {
        fx.messages.push(message(seq, `envelope ${seq}`, `2026-08-30T01:00:0${seq}.000Z`))
      }

      const opened = await fx.projector.open(IDENTITY, { target: 3 })
      // The bounded newest window is entirely collaboration, so no HRC row was
      // consumed and the frontier must sit one above the captured head.
      expect(opened.atoms.map((atom) => atom.sourceKind)).toEqual(['wrkq', 'wrkq', 'wrkq'])
      expect(fx.state.mobileTimeline.getActive(IDENTITY)?.hrcBeforeSeq).toBe(5)

      expect(await walkOlder(fx, opened, 3)).toEqual([
        'hrc:1',
        'hrc:2',
        'hrc:3',
        'hrc:4',
        'wrkq:1',
        'wrkq:2',
        'wrkq:3',
        'wrkq:4',
        'wrkq:5',
      ])
    } finally {
      fx.state.close()
    }
  })

  test('delivers the collaboration head an HRC-only first cohort selected none of', async () => {
    const fx = fixture()
    try {
      for (let seq = 1; seq <= 4; seq += 1) {
        fx.messages.push(message(seq, `envelope ${seq}`, `2026-08-30T00:00:0${seq}.000Z`))
      }
      for (let seq = 1; seq <= 5; seq += 1) {
        fx.events.push(event(seq, `assistant ${seq}`, `2026-08-30T01:00:0${seq}.000Z`))
      }

      const opened = await fx.projector.open(IDENTITY, { target: 3 })
      expect(opened.atoms.map((atom) => atom.sourceKind)).toEqual(['hrc', 'hrc', 'hrc'])
      expect(fx.state.mobileTimeline.getActive(IDENTITY)?.messageBeforeSeq).toBe(5)

      expect(await walkOlder(fx, opened, 3)).toEqual([
        'wrkq:1',
        'wrkq:2',
        'wrkq:3',
        'wrkq:4',
        'hrc:1',
        'hrc:2',
        'hrc:3',
        'hrc:4',
        'hrc:5',
      ])
    } finally {
      fx.state.close()
    }
  })

  test('mints an origin-anchored cursor for an all-producers-zero-atom first cohort', async () => {
    const fx = fixture()
    try {
      fx.events.push(
        event(1, 'A1', '2026-08-30T01:00:01.000Z'),
        event(2, 'A2', '2026-08-30T01:00:02.000Z'),
        nonProjecting(3, '2026-08-30T01:00:03.000Z'),
        nonProjecting(4, '2026-08-30T01:00:04.000Z')
      )

      const opened = await fx.projector.open(IDENTITY, { target: 2 })
      expect(opened.atoms).toEqual([])
      expect(opened.hasMoreBefore).toBe(true)
      expect(opened.olderCursor).not.toBeNull()
      const fence = decodeCursor(opened.olderCursor as string)
      expect([fence['beforeTimelineOrdinal'], fence['originTimelineOrdinal']]).toEqual(['0', '0'])
      const active = fx.state.mobileTimeline.getActive(IDENTITY)
      expect(active?.minTimelineOrdinal).toBeNull()
      expect(active?.hrcBeforeSeq).toBe(3)

      const older = await fx.projector.page(IDENTITY, opened.olderCursor as string, { target: 2 })
      expect(older.atoms.map((atom) => [atom.sourceSeq, atom.timelineOrdinal])).toEqual([
        [1, '-2'],
        [2, '-1'],
      ])
      expect(older.resetReason).toBeUndefined()
    } finally {
      fx.state.close()
    }
  })

  test('advances frontiers through non-projecting rows and replays the zero-atom page', async () => {
    const fx = fixture()
    try {
      fx.events.push(event(1, 'A1', '2026-08-30T01:00:00.000Z'))
      for (let seq = 2; seq <= 20; seq += 1) {
        fx.events.push(nonProjecting(seq, `2026-08-30T01:00:${String(seq).padStart(2, '0')}.000Z`))
      }

      const opened = await fx.projector.open(IDENTITY, { target: 2, maxAtoms: 3 })
      expect(opened.atoms).toEqual([])
      const cursor = opened.olderCursor as string
      expect(decodeCursor(cursor)['beforeHrcSeq']).toBe(19)

      const continued = await fx.projector.page(IDENTITY, cursor, { target: 2, maxAtoms: 3 })
      // The record ceiling stops the scan before any atom is presentable: the
      // page is empty but the source vector moved and paging can continue.
      expect(continued.atoms).toEqual([])
      expect(continued.hasMoreBefore).toBe(true)
      expect(decodeCursor(continued.olderCursor as string)['beforeHrcSeq']).toBe(16)
      expect(decodeCursor(continued.olderCursor as string)['beforeTimelineOrdinal']).toBe('0')

      const readsAfterFirst = { ...fx.reads }
      const replay = await fx.projector.page(IDENTITY, cursor, { target: 2, maxAtoms: 3 })
      expect(replay).toEqual(continued)
      expect(fx.reads).toEqual(readsAfterFirst)
      expect(fx.state.mobileTimeline.getActive(IDENTITY)?.hrcBeforeSeq).toBe(16)
    } finally {
      fx.state.close()
    }
  })

  test('keeps one cursor at two limits on separate receipts, each within its own bound', async () => {
    for (const order of [
      [100, 1],
      [1, 100],
    ]) {
      const fx = fixture()
      try {
        for (let seq = 1; seq <= 6; seq += 1) {
          fx.events.push(event(seq, `assistant ${seq}`, `2026-08-30T01:00:0${seq}.000Z`))
        }
        const opened = await fx.projector.open(IDENTITY, { target: 2 })
        const cursor = opened.olderCursor as string
        const [firstLimit, secondLimit] = order as [number, number]

        const first = await fx.projector.page(IDENTITY, cursor, { target: firstLimit })
        expect(first.atoms.length).toBeLessThanOrEqual(firstLimit)
        const second = await fx.projector.page(IDENTITY, cursor, { target: secondLimit })
        expect(second.atoms.length).toBeLessThanOrEqual(secondLimit)
        expect(second.atoms.length).not.toBe(first.atoms.length)

        const readsAfter = { ...fx.reads }
        expect(await fx.projector.page(IDENTITY, cursor, { target: firstLimit })).toEqual(first)
        expect(await fx.projector.page(IDENTITY, cursor, { target: secondLimit })).toEqual(second)
        expect(fx.reads).toEqual(readsAfter)
      } finally {
        fx.state.close()
      }
    }
  })

  test('suppresses predecessor-matched boundary envelopes in open and live admission', async () => {
    const fx = fixture({
      collaborationMatchesHrc: (hrc, envelope) =>
        (hrc.payload as { text: string }).text === envelope.body,
    })
    const predecessor = { hostSessionId: 'hsid-t07718-previous', generation: 3 }
    const identity = {
      ...IDENTITY,
      collaborationLifetime: { startedAt: '2026-08-30T01:00:00.700Z', predecessor },
    }
    try {
      fx.events.push({
        ...event(1, 'delivered before restart', '2026-08-30T01:00:00.400Z'),
        ...predecessor,
        eventKind: 'turn.user_prompt',
      })
      fx.messages.push(
        message(1, 'delivered before restart', '2026-08-30T01:00:00Z'),
        message(2, 'boundary for successor', '2026-08-30T01:00:00Z')
      )
      const opened = await fx.projector.open(identity, { target: 10 })
      expect(opened.atoms.map((atom) => atom.atomId)).toEqual(['wrkq:wrkq-a:EN-00002:2'])

      const matched = message(3, 'delivered before restart', '2026-08-30T01:00:00Z')
      const unmatched = message(4, 'boundary live', '2026-08-30T01:00:00Z')
      fx.messages.push(matched, unmatched)
      expect(await fx.projector.admitLiveCollaboration(identity, matched)).toEqual([])
      const admitted = await fx.projector.admitLiveCollaboration(identity, unmatched)
      expect(admitted.map((atom) => atom.atomId)).toEqual(['wrkq:wrkq-a:EN-00004:4'])
      expect(fx.state.mobileTimeline.getActive(identity)?.messageNewestSeq).toBe(4)
    } finally {
      fx.state.close()
    }
  })

  test('leaves reverse frontiers and pre-live receipts untouched by live arrivals', async () => {
    const fx = fixture()
    try {
      for (let seq = 1; seq <= 6; seq += 1) {
        fx.events.push(event(seq, `assistant ${seq}`, `2026-08-30T01:00:0${seq}.000Z`))
      }
      const opened = await fx.projector.open(IDENTITY, { target: 2 })
      const cursor = opened.olderCursor as string
      const paged = await fx.projector.page(IDENTITY, cursor, { target: 2 })
      const frontierBefore = fx.state.mobileTimeline.getActive(IDENTITY)

      const live = event(7, 'live', '2026-08-30T01:00:07.000Z')
      fx.events.push(live)
      const admitted = await fx.projector.admitLiveHrc(IDENTITY, live)
      expect(admitted.map((atom) => atom.sourceSeq)).toEqual([7])

      const after = fx.state.mobileTimeline.getActive(IDENTITY)
      expect(after?.hrcBeforeSeq).toBe(frontierBefore?.hrcBeforeSeq)
      expect(after?.messageBeforeSeq).toBe(frontierBefore?.messageBeforeSeq)
      expect(after?.originTimelineOrdinal).toBe(frontierBefore?.originTimelineOrdinal)
      expect(after?.hrcNewestSeq).toBe(7)

      const replay = await fx.projector.page(IDENTITY, cursor, { target: 2 })
      expect(replay).toEqual(paged)
      expect(replay.atoms.some((atom) => atom.sourceSeq === 7)).toBe(false)
    } finally {
      fx.state.close()
    }
  })

  test('refuses retired v1 cursors and source positions outside the frontier range', async () => {
    const fx = fixture()
    try {
      for (let seq = 1; seq <= 4; seq += 1) {
        fx.events.push(event(seq, `assistant ${seq}`, `2026-08-30T01:00:0${seq}.000Z`))
      }
      const opened = await fx.projector.open(IDENTITY, { target: 2 })
      const cursor = opened.olderCursor as string
      const payload = decodeCursor(cursor)

      const { originTimelineOrdinal: _retired, ...withoutOrigin } = payload
      const legacy = { ...withoutOrigin, v: 1 }
      expect(() =>
        fx.projector.decodeAndValidateCursor(
          Buffer.from(JSON.stringify(legacy), 'utf8').toString('base64url'),
          IDENTITY
        )
      ).toThrow(MobileTimelineCursorInvalidError)

      // The canonical no-row-consumed sentinel is head + 1 and is accepted; one
      // past it is not, and neither is a position below the current frontier.
      expect(() =>
        fx.projector.decodeAndValidateCursor(
          rewriteCursor(cursor, (value) => {
            value['beforeHrcSeq'] = 5
          }),
          IDENTITY
        )
      ).not.toThrow()
      expect(() =>
        fx.projector.decodeAndValidateCursor(
          rewriteCursor(cursor, (value) => {
            value['beforeHrcSeq'] = 6
          }),
          IDENTITY
        )
      ).toThrow(MobileTimelineCursorInvalidError)
      expect(() =>
        fx.projector.decodeAndValidateCursor(
          rewriteCursor(cursor, (value) => {
            value['beforeHrcSeq'] = 2
          }),
          IDENTITY
        )
      ).toThrow(MobileTimelineCursorInvalidError)
      expect(() =>
        fx.projector.decodeAndValidateCursor(
          rewriteCursor(cursor, (value) => {
            value['originTimelineOrdinal'] = '-1'
          }),
          IDENTITY
        )
      ).toThrow(MobileTimelineCursorInvalidError)
    } finally {
      fx.state.close()
    }
  })

  test('fails explicitly when a captured head leaves no representable frontier', async () => {
    const fx = fixture()
    try {
      fx.messages.push(
        message(Number.MAX_SAFE_INTEGER, 'ledger ceiling', '2026-08-30T00:00:01.000Z')
      )
      fx.events.push(event(1, 'A1', '2026-08-30T01:00:01.000Z'))

      await expect(fx.projector.open(IDENTITY, { target: 1 })).rejects.toBeInstanceOf(
        MobileTimelineSourcePositionExhaustedError
      )
      expect(fx.state.mobileTimeline.getActive(IDENTITY)).toBeUndefined()
    } finally {
      fx.state.close()
    }
  })

  // ── T-07718 contract, unchanged ────────────────────────────────────────────

  test('commits complete bounded catch-up but resets all-or-nothing when one more atom remains', async () => {
    const fx = fixture()
    try {
      fx.events.push(
        event(1, 'one', '2026-08-30T01:00:01.000Z'),
        event(2, 'two', '2026-08-30T01:00:02.000Z')
      )
      const first = await fx.projector.open(IDENTITY, { maxAtoms: 2, target: 1 })
      fx.events.push(
        event(3, 'three', '2026-08-30T01:00:03.000Z'),
        event(4, 'four', '2026-08-30T01:00:04.000Z')
      )
      const caughtUp = await fx.projector.open(IDENTITY, { maxAtoms: 2 })
      expect(caughtUp.projectionEpoch).toBe(first.projectionEpoch)
      expect(caughtUp.atoms.map((item) => item.sourceSeq)).toEqual([2, 3, 4])

      fx.events.push(
        event(5, 'five', '2026-08-30T01:00:05.000Z'),
        event(6, 'six', '2026-08-30T01:00:06.000Z'),
        event(7, 'seven', '2026-08-30T01:00:07.000Z')
      )
      const reset = await fx.projector.open(IDENTITY, { maxAtoms: 2 })
      expect(reset.projectionEpoch).not.toBe(first.projectionEpoch)
      expect(reset.resetReason).toBe('catch_up_limit_exceeded')
      expect(reset.atoms.map((item) => item.sourceSeq)).toEqual([6, 7])
      expect(() => fx.projector.decodeAndValidateCursor(first.olderCursor!, IDENTITY)).toThrow(
        MobileTimelineCursorInvalidError
      )
    } finally {
      fx.state.close()
    }
  })

  test('replays the same older cursor idempotently and invalidates either producer replacement', async () => {
    const fx = fixture()
    try {
      for (let seq = 1; seq <= 5; seq += 1) {
        fx.events.push(event(seq, String(seq), `2026-08-30T01:00:0${seq}.000Z`))
      }
      const opened = await fx.projector.open(IDENTITY, { target: 2 })
      const first = await fx.projector.page(IDENTITY, opened.olderCursor!, { target: 2 })
      const replay = await fx.projector.page(IDENTITY, opened.olderCursor!, { target: 2 })
      expect(replay).toEqual(first)
      expect(first.atoms.map((item) => item.sourceSeq)).toEqual([2, 3])

      fx.replaceWrkq()
      const wrkqReset = await fx.projector.open(IDENTITY, { target: 2 })
      await expect(
        fx.projector.page(IDENTITY, first.olderCursor!, { target: 2 })
      ).rejects.toBeInstanceOf(MobileTimelineCursorInvalidError)

      fx.replaceHrc()
      await fx.projector.open(IDENTITY, { target: 2 })
      await expect(
        fx.projector.page(IDENTITY, wrkqReset.olderCursor!, { target: 2 })
      ).rejects.toBeInstanceOf(MobileTimelineCursorInvalidError)
    } finally {
      fx.state.close()
    }
  })

  test('rejects malformed, wrong-type, wrong-identity, and future cursor positions', async () => {
    const fx = fixture()
    try {
      fx.events.push(
        event(1, 'one', '2026-08-30T01:00:01.000Z'),
        event(2, 'two', '2026-08-30T01:00:02.000Z')
      )
      const opened = await fx.projector.open(IDENTITY, { target: 1 })
      const cursor = opened.olderCursor!

      expect(() => fx.projector.decodeAndValidateCursor('not+base64', IDENTITY)).toThrow(
        MobileTimelineMalformedCursorError
      )
      expect(() =>
        fx.projector.decodeAndValidateCursor(
          rewriteCursor(cursor, (value) => {
            value['type'] = 'live_replay'
          }),
          IDENTITY
        )
      ).toThrow(MobileTimelineCursorInvalidError)
      expect(() =>
        fx.projector.decodeAndValidateCursor(cursor, { ...IDENTITY, generation: 5 })
      ).toThrow(MobileTimelineCursorInvalidError)
      expect(() =>
        fx.projector.decodeAndValidateCursor(
          rewriteCursor(cursor, (value) => {
            value['beforeHrcSeq'] = 99
          }),
          IDENTITY
        )
      ).toThrow(MobileTimelineCursorInvalidError)
      expect(() =>
        fx.projector.decodeAndValidateCursor(
          rewriteCursor(cursor, (value) => {
            value['beforeTimelineOrdinal'] = '1000000'
          }),
          IDENTITY
        )
      ).toThrow(MobileTimelineCursorInvalidError)
    } finally {
      fx.state.close()
    }
  })

  test('uses byte-gated all-or-nothing reset and fails one oversize atom without advancing', async () => {
    const fx = fixture()
    try {
      fx.events.push(event(1, 'seed', '2026-08-30T01:00:01.000Z'))
      const first = await fx.projector.open(IDENTITY, { target: 1, maxBytes: 2_000 })
      fx.events.push(
        event(2, 'x'.repeat(350), '2026-08-30T01:00:02.000Z'),
        event(3, 'y'.repeat(350), '2026-08-30T01:00:03.000Z')
      )
      // The closed-cohort ceiling now charges staged raw rows as well as
      // projected atoms, matching the catch-up path it is compared against.
      const reset = await fx.projector.open(IDENTITY, { target: 1, maxBytes: 1_500 })
      expect(reset.projectionEpoch).not.toBe(first.projectionEpoch)
      expect(reset.resetReason).toBe('catch_up_limit_exceeded')
      expect(reset.atoms.map((atom) => atom.sourceSeq)).toEqual([3])
    } finally {
      fx.state.close()
    }

    const oversize = fixture()
    try {
      oversize.events.push(event(1, 'z'.repeat(2_000), '2026-08-30T01:00:01.000Z'))
      await expect(
        oversize.projector.open(IDENTITY, { target: 1, maxBytes: 500 })
      ).rejects.toBeInstanceOf(MobileTimelineItemOversizeError)
      expect(oversize.state.mobileTimeline.getActive(IDENTITY)).toBeUndefined()
    } finally {
      oversize.state.close()
    }
  })

  test('drains wrkq catch-up beyond 500 exactly once and ignores regressing live timestamps', async () => {
    const fx = fixture()
    try {
      fx.messages.push(message(1, 'seed', '2026-08-30T01:00:01.000Z'))
      const first = await fx.projector.open(IDENTITY, { target: 1, maxAtoms: 1_000 })
      for (let seq = 2; seq <= 502; seq += 1) {
        fx.messages.push(message(seq, `message-${seq}`, '2026-08-30T01:00:02.000Z'))
      }
      const caughtUp = await fx.projector.open(IDENTITY, { target: 100, maxAtoms: 1_000 })
      expect(caughtUp.projectionEpoch).toBe(first.projectionEpoch)
      expect(fx.state.mobileTimeline.getActive(IDENTITY)?.messageNewestSeq).toBe(502)
      expect(fx.state.mobileTimeline.listNewest(first.projectionEpoch, 1_000)).toHaveLength(502)

      const replay = await fx.projector.open(IDENTITY, { target: 100, maxAtoms: 1_000 })
      expect(fx.state.mobileTimeline.listNewest(first.projectionEpoch, 1_000)).toHaveLength(502)
      expect(replay.atoms).toEqual(caughtUp.atoms)

      const admitted = await fx.projector.admitLiveHrc(
        IDENTITY,
        event(503, 'clock regressed', '2020-01-01T00:00:00.000Z')
      )
      expect(admitted[0]?.timelineOrdinal).toBe('502')
    } finally {
      fx.state.close()
    }
  })

  test('retires an epoch with an internal ordinal gap instead of mixing around it', async () => {
    const fx = fixture()
    try {
      fx.events.push(
        event(1, 'one', '2026-08-30T01:00:01.000Z'),
        event(2, 'two', '2026-08-30T01:00:02.000Z'),
        event(3, 'three', '2026-08-30T01:00:03.000Z')
      )
      const first = await fx.projector.open(IDENTITY, { target: 3 })
      fx.state.sqlite
        .prepare(
          'DELETE FROM mobile_timeline_atoms WHERE projection_epoch = ? AND timeline_ordinal = 1'
        )
        .run(first.projectionEpoch)

      const reset = await fx.projector.open(IDENTITY, { target: 3 })
      expect(reset.projectionEpoch).not.toBe(first.projectionEpoch)
      expect(reset.resetReason).toBe('projection_corrupt')
      expect(reset.atoms.map((item) => item.timelineOrdinal)).toEqual(['0', '1', '2'])
      const retired = fx.state.sqlite
        .prepare('SELECT active FROM mobile_timeline_projection_epochs WHERE projection_epoch = ?')
        .get(first.projectionEpoch) as { active: number }
      expect(retired.active).toBe(0)
    } finally {
      fx.state.close()
    }
  })
})
