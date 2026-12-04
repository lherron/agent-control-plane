import type {
  MobileTimelineProjectionIdentity,
  MobileTimelineProjectionRecord,
} from 'acp-state-store'
import {
  MOBILE_TIMELINE_INPUT_PRESENTATION_CONTRACT_VERSION,
  MOBILE_TIMELINE_PROJECTION_CONTRACT_VERSION,
} from 'acp-state-store'
import { splitSessionRef } from 'hrc-core'
import type { HrcInputPresentationCoverage, HrcLifecycleEvent } from 'hrc-core'
import type { HrcClient, HrcEventTail } from 'hrc-sdk'
import type { CollaborationLedger, CollaborationMessage, CollaborationMessagePage } from 'wrkq-lib'

import type { CollaborationLifetime } from './mobile-timeline-collaboration.js'
import {
  MobileTimelineCursorInvalidError,
  MobileTimelineSourceViewUnavailableError,
} from './mobile-timeline-errors.js'

const PRODUCER_PAGE_LIMIT = 500

export type TimelineSourceContract =
  | typeof MOBILE_TIMELINE_PROJECTION_CONTRACT_VERSION
  | typeof MOBILE_TIMELINE_INPUT_PRESENTATION_CONTRACT_VERSION

export function timelineSourceContract(
  confirmation: HrcInputPresentationCoverage | undefined
): TimelineSourceContract {
  if (confirmation === undefined) return MOBILE_TIMELINE_PROJECTION_CONTRACT_VERSION
  if (confirmation?.version === 'v1' && confirmation.coverage === 'complete') {
    return MOBILE_TIMELINE_INPUT_PRESENTATION_CONTRACT_VERSION
  }
  throw new MobileTimelineSourceViewUnavailableError(
    'HRC input presentation coverage is incomplete'
  )
}

export function assertTimelineSourceContract(
  actual: TimelineSourceContract,
  expected: number
): void {
  if (actual !== expected) {
    throw new MobileTimelineCursorInvalidError(
      'HRC input presentation view changed; reopen the timeline'
    )
  }
}

/** One exact session generation, the WRKQ member it speaks as, and its collaboration lifetime. */
export type MobileTimelineProjectorIdentity = MobileTimelineProjectionIdentity & {
  memberRef: string
  readCollaborationLifetime?: (() => Promise<CollaborationLifetime | null>) | undefined
  collaborationLifetime?: CollaborationLifetime | null | undefined
}

/** The two producers a timeline reads: HRC lifecycle events and WRKQ member mail. */
export type TimelineProducers = {
  hrcClient: {
    tailEvents(options: Parameters<HrcClient['tailEvents']>[0]): Promise<HrcEventTail>
  }
  collaborationLedger: Pick<CollaborationLedger, 'pageMessagesByMember'>
}

/** One closed read of both producers: rows oldest-first plus each producer's head and paging state. */
export type ClosedSources = {
  hrc: HrcLifecycleEvent[]
  wrkq: CollaborationMessage[]
  hrcIncarnation: string
  contractVersion: TimelineSourceContract
  wrkqIncarnation: string
  hrcHead: number
  wrkqHead: number
  hrcHasMoreBefore: boolean
  wrkqHasMoreBefore: boolean
}

/** The reverse frontier and high-waters an older read resumes from. */
export type ReverseFrontier = Pick<
  MobileTimelineProjectionRecord,
  | 'hrcLedgerIncarnationId'
  | 'wrkqLedgerIncarnationId'
  | 'hrcBeforeSeq'
  | 'hrcNewestSeq'
  | 'messageBeforeSeq'
  | 'messageNewestSeq'
  | 'hrcExhaustedBefore'
  | 'wrkqExhaustedBefore'
> & { contractVersion: TimelineSourceContract }

/**
 * T-10418 §5.6: every HRC timeline read names the scope and lane, so HRC routes
 * it to the scope's home; host session and generation stay exact filters there.
 */
function scopeFilter(identity: { sessionRef: string }): { scopeRef: string; laneRef: string } {
  const { scopeRef, laneRef } = splitSessionRef(identity.sessionRef)
  return { scopeRef, laneRef: laneRef.replace(/^lane:/, '') }
}

function generationFilter(identity: MobileTimelineProjectionIdentity) {
  return {
    ...scopeFilter(identity),
    hostSessionId: identity.hostSessionId,
    generation: identity.generation,
  }
}

function closedSources(
  hrc: HrcEventTail,
  wrkq: CollaborationMessagePage,
  contractVersion: TimelineSourceContract
): ClosedSources {
  return {
    hrc: hrc.events,
    wrkq: wrkq.messages,
    hrcIncarnation: hrc.ledgerIncarnationId,
    contractVersion,
    wrkqIncarnation: wrkq.ledgerIncarnationId,
    hrcHead: hrc.headHrcSeq,
    wrkqHead: wrkq.headMessageSeq,
    hrcHasMoreBefore: hrc.truncated,
    wrkqHasMoreBefore: wrkq.hasMoreBefore,
  }
}

async function readExactHrcTail(
  producers: TimelineProducers,
  identity: MobileTimelineProjectorIdentity,
  options: { limit: number; beforeHrcSeq?: number; ledgerIncarnationId?: string },
  expectedContract?: number
): Promise<{ tail: HrcEventTail; contractVersion: TimelineSourceContract }> {
  const tail = await producers.hrcClient.tailEvents({
    ...generationFilter(identity),
    ...options,
    inputPresentation: 'v1',
  })
  if (
    !Array.isArray(tail?.events) ||
    typeof tail.ledgerIncarnationId !== 'string' ||
    tail.ledgerIncarnationId.length === 0 ||
    !Number.isSafeInteger(tail.headHrcSeq) ||
    tail.headHrcSeq < 0 ||
    typeof tail.truncated !== 'boolean'
  ) {
    throw new MobileTimelineSourceViewUnavailableError('HRC returned an invalid timeline tail')
  }
  if (
    options.ledgerIncarnationId !== undefined &&
    options.ledgerIncarnationId !== tail.ledgerIncarnationId
  ) {
    throw new MobileTimelineCursorInvalidError('HRC event ledger changed; reopen the timeline')
  }
  const contractVersion = timelineSourceContract(tail.inputPresentation)
  if (
    contractVersion === MOBILE_TIMELINE_PROJECTION_CONTRACT_VERSION &&
    tail.events.some((event) => event.inputPresentation !== undefined)
  ) {
    throw new MobileTimelineSourceViewUnavailableError(
      'HRC returned input presentation without a confirmed view'
    )
  }
  if (expectedContract !== undefined)
    assertTimelineSourceContract(contractVersion, expectedContract)
  return { tail, contractVersion }
}

/** An empty read confirms the exact home view without consuming the page's raw-row budget. */
export async function checkHistoryHrcView(
  producers: TimelineProducers,
  identity: MobileTimelineProjectorIdentity,
  projection: MobileTimelineProjectionRecord
): Promise<void> {
  await readExactHrcTail(
    producers,
    identity,
    { limit: 1, beforeHrcSeq: 1, ledgerIncarnationId: projection.hrcLedgerIncarnationId },
    projection.contractVersion
  )
}

/** The newest rows of both producers; their heads cap every later read in the request. */
export async function readRecentSources(
  producers: TimelineProducers,
  identity: MobileTimelineProjectorIdentity,
  limit: number
): Promise<ClosedSources> {
  const readLimit = Math.min(PRODUCER_PAGE_LIMIT, limit)
  const [{ tail, contractVersion }, wrkq] = await Promise.all([
    readExactHrcTail(producers, identity, { limit: readLimit }),
    producers.collaborationLedger.pageMessagesByMember({
      memberRef: identity.memberRef,
      beforeMessageSeq: Number.MAX_SAFE_INTEGER,
      limit: readLimit,
    }),
  ])
  return closedSources(tail, wrkq, contractVersion)
}

/** The rows just below the reverse frontier; an exhausted producer reads as empty. */
export async function readOlderSources(
  producers: TimelineProducers,
  identity: MobileTimelineProjectorIdentity,
  frontier: ReverseFrontier,
  limit: number
): Promise<ClosedSources> {
  const [hrc, wrkq] = await Promise.all([
    frontier.hrcExhaustedBefore
      ? Promise.resolve<HrcEventTail>({
          events: [],
          ledgerIncarnationId: frontier.hrcLedgerIncarnationId,
          headHrcSeq: frontier.hrcNewestSeq,
          truncated: false,
        })
      : readExactHrcTail(
          producers,
          identity,
          {
            limit,
            beforeHrcSeq: frontier.hrcBeforeSeq,
            ledgerIncarnationId: frontier.hrcLedgerIncarnationId,
          },
          frontier.contractVersion
        ).then(({ tail }) => tail),
    frontier.wrkqExhaustedBefore
      ? Promise.resolve<CollaborationMessagePage>({
          ledgerIncarnationId: frontier.wrkqLedgerIncarnationId,
          headMessageSeq: frontier.messageNewestSeq,
          hasMoreBefore: false,
          hasMoreAfter: false,
          messages: [],
        })
      : producers.collaborationLedger.pageMessagesByMember({
          memberRef: identity.memberRef,
          beforeMessageSeq: frontier.messageBeforeSeq,
          expectedLedgerIncarnationId: frontier.wrkqLedgerIncarnationId,
          limit,
        }),
  ])
  return closedSources(hrc, wrkq, frontier.contractVersion)
}

/**
 * HRC rows above the projection's high-water through `head`, oldest-first.
 * Reads at most one row past `max` so the caller can see the limit was exceeded.
 */
export async function readHrcAfter(
  producers: TimelineProducers,
  identity: MobileTimelineProjectorIdentity,
  projection: MobileTimelineProjectionRecord,
  head: number,
  max: number
): Promise<HrcLifecycleEvent[]> {
  const events: HrcLifecycleEvent[] = []
  let before = head + 1
  while (before > projection.hrcNewestSeq + 1 && events.length <= max) {
    const { tail: page } = await readExactHrcTail(
      producers,
      identity,
      {
        limit: Math.min(PRODUCER_PAGE_LIMIT, max + 1 - events.length),
        beforeHrcSeq: before,
        ledgerIncarnationId: projection.hrcLedgerIncarnationId,
      },
      projection.contractVersion
    )
    const newer = page.events.filter((item) => item.hrcSeq > projection.hrcNewestSeq)
    events.unshift(...newer)
    const oldest = page.events[0]?.hrcSeq
    if (oldest === undefined || oldest <= projection.hrcNewestSeq || !page.truncated) break
    before = oldest
  }
  return events.sort((lhs, rhs) => lhs.hrcSeq - rhs.hrcSeq)
}

/** WRKQ member messages above the projection's high-water through `head`, with the same `max` rule. */
export async function readWrkqAfter(
  producers: TimelineProducers,
  identity: MobileTimelineProjectorIdentity,
  projection: MobileTimelineProjectionRecord,
  head: number,
  max: number
): Promise<CollaborationMessage[]> {
  const messages: CollaborationMessage[] = []
  let after = projection.messageNewestSeq
  while (after < head && messages.length <= max) {
    const page = await producers.collaborationLedger.pageMessagesByMember({
      memberRef: identity.memberRef,
      afterMessageSeq: after,
      expectedLedgerIncarnationId: projection.wrkqLedgerIncarnationId,
      limit: Math.min(PRODUCER_PAGE_LIMIT, max + 1 - messages.length),
    })
    messages.push(...page.messages.filter((message) => message.messageSeq <= head))
    const newest = page.messages.at(-1)?.messageSeq
    if (newest === undefined || newest >= head || !page.hasMoreAfter) break
    after = newest
  }
  return messages
}

/** The predecessor generation's user prompts at or after `earliestMs`, oldest-first. */
export async function readPredecessorPrompts(
  producers: Pick<TimelineProducers, 'hrcClient'>,
  identity: MobileTimelineProjectorIdentity,
  predecessor: { hostSessionId: string; generation: number },
  earliestMs: number
): Promise<HrcLifecycleEvent[]> {
  let beforeHrcSeq: number | undefined
  let ledgerIncarnationId: string | undefined
  const prompts: HrcLifecycleEvent[] = []
  while (true) {
    const tail = await producers.hrcClient.tailEvents({
      ...scopeFilter(identity),
      ...predecessor,
      eventKind: 'turn.user_prompt',
      limit: PRODUCER_PAGE_LIMIT,
      beforeHrcSeq,
      ledgerIncarnationId,
    })
    prompts.unshift(...tail.events.filter((event) => Date.parse(event.ts) >= earliestMs))
    const oldest = tail.events[0]
    if (!tail.truncated || oldest === undefined || Date.parse(oldest.ts) < earliestMs) break
    beforeHrcSeq = oldest.hrcSeq
    ledgerIncarnationId = tail.ledgerIncarnationId
  }
  return prompts
}
