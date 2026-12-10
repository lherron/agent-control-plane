/**
 * An in-memory mobile timeline projector over fake HRC and wrkq owners, for the
 * projector's behavior tests.
 *
 * The HRC double answers `tailEvents` from `events` (newest `limit` rows below
 * `beforeHrcSeq`); the wrkq double answers `pageMessagesByMember` from
 * `messages`. Both count reads so tests can prove a receipt replay touched no
 * owner. `setView` sets the input-presentation coverage the HRC tail reports, or
 * an Error it throws. The default projectors map a `turn.message` payload
 * `{ text, frame }` to one markdown atom per row (frame `noise` projects to
 * nothing) and each envelope to a `tool:<messageId>` atom.
 */
import { openAcpStateStore } from 'acp-state-store'
import type { HrcEventTail, HrcInputPresentationCoverage, HrcLifecycleEvent } from 'hrc-core'
import type { CollaborationMessage, CollaborationMessagePage } from 'wrkq-lib'

import { createMobileTimelineProjector } from '../../src/mobile-timeline-projector.js'

export const IDENTITY = {
  sessionRef: 'agent:cody:project:agent-control-plane:task:T-07718/lane:main',
  hostSessionId: 'hsid-t07718-projector',
  generation: 4,
  memberRef: 'cody@agent-control-plane:T-07718',
}

export function event(
  hrcSeq: number,
  text: string,
  ts: string,
  frame = 'assistant'
): HrcLifecycleEvent {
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
export function nonProjecting(hrcSeq: number, ts: string): HrcLifecycleEvent {
  return event(hrcSeq, `noise ${hrcSeq}`, ts, 'noise')
}

export function message(messageSeq: number, body: string, createdAt: string): CollaborationMessage {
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

/** `count` assistant rows, seq 1..count, one second apart within `T<hour>:00`. */
export function assistantEvents(count: number, hour = '01'): HrcLifecycleEvent[] {
  return Array.from({ length: count }, (_, index) =>
    event(index + 1, `assistant ${index + 1}`, `2026-08-30T${hour}:00:0${index + 1}.000Z`)
  )
}

/** `count` envelopes, seq 1..count, one second apart within `T<hour>:00`. */
export function envelopes(count: number, hour = '01'): CollaborationMessage[] {
  return Array.from({ length: count }, (_, index) =>
    message(index + 1, `envelope ${index + 1}`, `2026-08-30T${hour}:00:0${index + 1}.000Z`)
  )
}

type ProjectorOverrides = Partial<
  Pick<
    Parameters<typeof createMobileTimelineProjector>[0],
    'collaborationMatchesHrc' | 'projectHrc'
  >
>

export type ProjectorFixture = ReturnType<typeof projectorFixture>

export function projectorFixture(overrides: ProjectorOverrides = {}) {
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
          ...(options.inputPresentation !== undefined && view !== undefined
            ? { inputPresentation: view }
            : {}),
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
    ...overrides,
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

/** Runs `body` against a fresh fixture and always closes its store. */
export async function withProjector(
  body: (fx: ProjectorFixture) => Promise<void>,
  overrides: ProjectorOverrides = {}
): Promise<void> {
  const fx = projectorFixture(overrides)
  try {
    await body(fx)
  } finally {
    fx.state.close()
  }
}

export function decodeCursor(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as Record<string, unknown>
}

export function encodeCursor(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

export function rewriteCursor(
  token: string,
  change: (value: Record<string, unknown>) => void
): string {
  const value = decodeCursor(token)
  change(value)
  return encodeCursor(value)
}

/** Walks `olderCursor` to exhaustion and returns every atom oldest-first. */
export async function walkOlder(
  fx: ProjectorFixture,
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
