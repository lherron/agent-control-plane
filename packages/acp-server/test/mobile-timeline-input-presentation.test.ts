/**
 * Input presentation in the mobile timeline: how projectTimelineEvent turns
 * admission, proof and startup rows into one user prompt, and how the projector
 * keeps those anchors and the HRC input-presentation view consistent across
 * fresh pages, receipts and live admission.
 */
import { expect, test } from 'bun:test'
import type { HrcInputPresentation, HrcLifecycleEvent } from 'hrc-core'

import { projectTimelineEvent } from '../src/handlers/mobile-timeline.js'
import { MobileTimelineCursorInvalidError } from '../src/mobile-timeline-errors.js'
import { IDENTITY, event, withProjector } from './fixtures/mobile-timeline-projector.js'

test('fresh pages check the home view with committed atoms and receipts survive until replacement', () =>
  withProjector(async (fx) => {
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
  }))

test('partial history replaces the bound epoch and replays the same coverage notice', () =>
  withProjector(async (fx) => {
    fx.events.push(
      event(1, 'older', '2026-08-30T01:00:01Z'),
      event(2, 'newest', '2026-08-30T01:00:02Z')
    )
    fx.setView({ version: 'v1', coverage: 'complete' })
    const complete = await fx.projector.open(IDENTITY, { target: 1 })
    const oldCursor = complete.olderCursor!
    expect(complete.inputPresentationGap).toBeUndefined()

    fx.setView({ version: 'v1', coverage: 'partial' })
    await expect(fx.projector.page(IDENTITY, oldCursor, { target: 1 })).rejects.toBeInstanceOf(
      MobileTimelineCursorInvalidError
    )
    const fallback = await fx.projector.open(IDENTITY, { target: 1 })
    expect(fallback.projectionEpoch).not.toBe(complete.projectionEpoch)
    expect(fallback.inputPresentationGap?.reason).toBe('input_presentation_incomplete')
    expect(fallback.atoms.map((atom) => atom.sourceSeq)).toEqual([2])
    const cursor = fallback.olderCursor!
    const page = await fx.projector.page(IDENTITY, cursor, { target: 1 })
    expect(page.inputPresentationGap).toEqual(fallback.inputPresentationGap)
    expect(page.atoms.map((atom) => atom.sourceSeq)).toEqual([1])
    const reads = { ...fx.reads }
    expect(await fx.projector.page(IDENTITY, cursor, { target: 1 })).toEqual(page)
    expect(fx.reads).toEqual(reads)

    fx.setView({ version: 'v1', coverage: 'complete' })
    const stillFallback = await fx.projector.open(IDENTITY, { target: 1 })
    expect(stillFallback.projectionEpoch).toBe(fallback.projectionEpoch)
    expect(stillFallback.inputPresentationGap).toEqual(fallback.inputPresentationGap)
    fx.replaceHrc()
    const recovered = await fx.projector.open(IDENTITY, { target: 1 })
    expect(recovered.projectionEpoch).not.toBe(fallback.projectionEpoch)
    expect(recovered.inputPresentationGap).toBeUndefined()
  }))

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
    sourceEvents: [
      { hrcSeq: 12, eventKind: 'broker.submission.milestone' },
      { hrcSeq: 12, eventKind: 'turn.user_prompt' },
    ],
    blocks: [{ kind: 'markdown', text: `## Startup prompt\n\n${text}` }],
  })
})

test('shows a thought that started its own stopped Vesta seat without the startup heading', () => {
  const startup = (text: string, scopeRef = 'agent:vesta:project:c2:task:W-15485') =>
    projectTimelineEvent({
      ...event(12, '', '2026-08-30T01:00:01Z'),
      scopeRef,
      eventKind: 'broker.submission.milestone',
      inputPresentation: {
        kind: 'startup',
        runId: 'launch-run',
        invocationId: 'launch-invocation',
        carrierRunId: 'launch-run',
        text,
        turnId: 'launch-turn',
        submissionId: 'launch-submission',
        proof: { eventKind: 'submission.executed', seq: 7 },
      },
    })?.blocks[0]?.text
  const thought = '[c2] Lance added a thought to W-15485 (C-44102): Line one.\nLine two.'
  for (const text of [
    thought,
    thought.replace('added a thought to', 'edited a thought on'),
    thought.replace('added a thought to', 'added to a thought on'),
  ])
    expect(startup(text)).toBe(text)
  const headed = (text: string) => `## Startup prompt\n\n${text}`
  expect(startup(`Priming.\n\n${thought}`)).toBe(headed(`Priming.\n\n${thought}`))
  expect(startup(thought, 'agent:vesta:project:c2:task:W-15486')).toBe(headed(thought))
  expect(startup(thought, 'agent:clod:project:c2:task:W-15485')).toBe(headed(thought))
})

test('live proof and one-atom history pages use the same startup and thought anchors', () => {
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
  return withProjector(
    async (fx) => {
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
    },
    {
      projectHrc(source) {
        const frame = projectTimelineEvent(source)
        if (frame === undefined) return undefined
        return {
          logicalFrameId: frame.frameId,
          operation: 'append',
          payload: { frame },
          prefixState: 'complete',
        }
      },
    }
  )
})
