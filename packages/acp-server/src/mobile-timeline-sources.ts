import type {
  MobileTimelineProjectionIdentity,
  MobileTimelineProjectionRecord,
} from 'acp-state-store'
import {
  MOBILE_TIMELINE_FALLBACK_CONTRACT_VERSION,
  MOBILE_TIMELINE_INPUT_PRESENTATION_CONTRACT_VERSION,
  MOBILE_TIMELINE_PROJECTION_CONTRACT_VERSION,
} from 'acp-state-store'
import { splitSessionRef } from 'hrc-core'
import type { HrcInputPresentationCoverage, HrcLifecycleEvent } from 'hrc-core'
import type { HrcClient, HrcEventTail } from 'hrc-sdk'
import type { CollaborationLedger, CollaborationMessage, CollaborationMessagePage } from 'wrkq-lib'

import { isRecoveredPrompt } from './hrc-evidence-origin.js'
import {
  type CollaborationLifetime,
  isCollaborationAfterLifetime,
  isCollaborationBeforeLifetime,
} from './mobile-timeline-collaboration.js'
import {
  MobileTimelineCursorInvalidError,
  MobileTimelineSourceViewUnavailableError,
} from './mobile-timeline-errors.js'

const PRODUCER_PAGE_LIMIT = 500
const FIRST_CATCH_UP_PAGE = 100

export const INPUT_PRESENTATION_GAP = {
  reason: 'input_presentation_incomplete',
  message: 'Some input details are unavailable.',
} as const

/** Partial coverage on a v1 read within an already bound epoch. */
export class MobileTimelineInputPresentationGapError extends Error {
  constructor(readonly ledgerIncarnationId: string) {
    super(INPUT_PRESENTATION_GAP.message)
  }
}

export type TimelineSourceContract =
  | typeof MOBILE_TIMELINE_PROJECTION_CONTRACT_VERSION
  | typeof MOBILE_TIMELINE_INPUT_PRESENTATION_CONTRACT_VERSION
  | typeof MOBILE_TIMELINE_FALLBACK_CONTRACT_VERSION

export function timelineSourceContract(
  confirmation: HrcInputPresentationCoverage | undefined
): TimelineSourceContract {
  if (confirmation === undefined) return MOBILE_TIMELINE_PROJECTION_CONTRACT_VERSION
  if (confirmation?.version === 'v1') {
    if (confirmation.coverage === 'complete')
      return MOBILE_TIMELINE_INPUT_PRESENTATION_CONTRACT_VERSION
    if (confirmation.coverage === 'partial') return MOBILE_TIMELINE_FALLBACK_CONTRACT_VERSION
  }
  throw new MobileTimelineSourceViewUnavailableError(
    'HRC returned unknown input presentation coverage'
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

export function encodedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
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

/**
 * Ends the WRKQ scan at the generation's start. WRKQ stamps `createdAt` as it
 * assigns `messageSeq`, so once a page's lowest sequence predates the lifetime
 * no lower one can belong to it. Every row already read is still judged alone.
 */
export function endAtLifetimeStart(
  sources: ClosedSources,
  identity: MobileTimelineProjectorIdentity
): ClosedSources {
  const oldest = sources.wrkq[0]
  const lifetime = identity.collaborationLifetime
  return oldest && lifetime && isCollaborationBeforeLifetime(oldest.createdAt, lifetime)
    ? { ...sources, wrkqHasMoreBefore: false }
    : sources
}

function readWrkqBefore(
  producers: TimelineProducers,
  identity: MobileTimelineProjectorIdentity,
  ledgerIncarnationId: string,
  beforeMessageSeq: number,
  limit: number
): Promise<CollaborationMessagePage> {
  return producers.collaborationLedger.pageMessagesByMember({
    memberRef: identity.memberRef,
    beforeMessageSeq,
    expectedLedgerIncarnationId: ledgerIncarnationId,
    limit,
  })
}

/**
 * Starts the WRKQ scan of an ended generation at its end. When the newest page
 * holds only later mail, bisects `messageSeq`, which rises with `createdAt`, for
 * the page that reaches back into the lifetime. The producer heads are kept.
 */
export async function startAtLifetimeEnd(
  producers: TimelineProducers,
  identity: MobileTimelineProjectorIdentity,
  sources: ClosedSources,
  limit: number
): Promise<{ sources: ClosedSources; messageBeforeSeq: number } | undefined> {
  const isAfter = (message: CollaborationMessage | undefined) =>
    message !== undefined &&
    isCollaborationAfterLifetime(message.createdAt, identity.collaborationLifetime)
  const oldest = sources.wrkq[0]
  if (oldest === undefined || !isAfter(oldest) || !sources.wrkqHasMoreBefore) return undefined
  const read = (before: number) =>
    readWrkqBefore(producers, identity, sources.wrkqIncarnation, before, limit)
  // Member rows below `low` are not after the end; rows from `high` up all are.
  let low = 0
  let high = oldest.messageSeq
  let page: CollaborationMessagePage | undefined
  while (low < high) {
    const before = low + Math.ceil((high - low) / 2)
    page = await read(before)
    const first = page.messages[0]
    if (first !== undefined && isAfter(first)) {
      high = first.messageSeq
    } else if (isAfter(page.messages.at(-1)) || before === high) {
      high = before
      break
    } else {
      low = before
    }
    page = undefined
  }
  page ??= await read(high)
  return {
    sources: { ...sources, wrkq: page.messages, wrkqHasMoreBefore: page.hasMoreBefore },
    messageBeforeSeq: high,
  }
}

/**
 * Whether an empty stored epoch of an ended generation ran out of scan budget in
 * mail sent after the end. Scans did so before they started at the lifetime end.
 */
export async function stoppedAfterLifetimeEnd(
  producers: TimelineProducers,
  identity: MobileTimelineProjectorIdentity,
  projection: MobileTimelineProjectionRecord
): Promise<boolean> {
  if (
    !identity.collaborationLifetime?.endedAt ||
    projection.minTimelineOrdinal !== null ||
    projection.wrkqExhaustedBefore
  )
    return false
  const { messages } = await readWrkqBefore(
    producers,
    identity,
    projection.wrkqLedgerIncarnationId,
    projection.messageBeforeSeq,
    1
  )
  return messages.some((message) =>
    isCollaborationAfterLifetime(message.createdAt, identity.collaborationLifetime)
  )
}

async function readExactHrcTail(
  producers: TimelineProducers,
  identity: MobileTimelineProjectorIdentity,
  options: { limit: number; beforeHrcSeq?: number; ledgerIncarnationId?: string },
  expectedContract?: number
): Promise<{ tail: HrcEventTail; contractVersion: TimelineSourceContract }> {
  const plain = expectedContract === MOBILE_TIMELINE_FALLBACK_CONTRACT_VERSION
  const tail = await producers.hrcClient.tailEvents({
    ...generationFilter(identity),
    ...options,
    ...(plain ? {} : { inputPresentation: 'v1' }),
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
    (plain && tail.inputPresentation !== undefined) ||
    (contractVersion === MOBILE_TIMELINE_PROJECTION_CONTRACT_VERSION &&
      tail.events.some((event) => event.inputPresentation !== undefined))
  ) {
    throw new MobileTimelineSourceViewUnavailableError(
      'HRC returned input presentation without a confirmed view'
    )
  }
  if (plain) return { tail, contractVersion: MOBILE_TIMELINE_FALLBACK_CONTRACT_VERSION }
  if (expectedContract !== undefined) {
    if (contractVersion === MOBILE_TIMELINE_FALLBACK_CONTRACT_VERSION) {
      throw new MobileTimelineInputPresentationGapError(tail.ledgerIncarnationId)
    }
    assertTimelineSourceContract(contractVersion, expectedContract)
  }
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

type FallbackView = { incarnation: string; required: boolean }

async function readRecentHrc(
  producers: TimelineProducers,
  identity: MobileTimelineProjectorIdentity,
  limit: number,
  fallback: FallbackView | undefined
) {
  if (fallback !== undefined) {
    const plain = await readExactHrcTail(
      producers,
      identity,
      {
        limit,
        ...(fallback.required ? { ledgerIncarnationId: fallback.incarnation } : {}),
      },
      MOBILE_TIMELINE_FALLBACK_CONTRACT_VERSION
    )
    if (plain.tail.ledgerIncarnationId === fallback.incarnation) return plain
  }
  const recent = await readExactHrcTail(producers, identity, { limit })
  if (recent.contractVersion !== MOBILE_TIMELINE_FALLBACK_CONTRACT_VERSION) return recent
  return readExactHrcTail(
    producers,
    identity,
    { limit, ledgerIncarnationId: recent.tail.ledgerIncarnationId },
    MOBILE_TIMELINE_FALLBACK_CONTRACT_VERSION
  )
}

/** The newest rows of both producers; their heads cap every later read in the request. */
export async function readRecentSources(
  producers: TimelineProducers,
  identity: MobileTimelineProjectorIdentity,
  limit: number,
  fallback?: FallbackView
): Promise<ClosedSources> {
  const readLimit = Math.min(PRODUCER_PAGE_LIMIT, limit)
  const [{ tail, contractVersion }, wrkq] = await Promise.all([
    readRecentHrc(producers, identity, readLimit, fallback),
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
      : readWrkqBefore(
          producers,
          identity,
          frontier.wrkqLedgerIncarnationId,
          frontier.messageBeforeSeq,
          limit
        ),
  ])
  return endAtLifetimeStart(closedSources(hrc, wrkq, frontier.contractVersion), identity)
}

/**
 * HRC rows above the projection's high-water through `head`, oldest-first.
 * Reads at most one row past `maxAtoms`, and no page after the rows pass
 * `maxBytes`, so the caller can see either limit was exceeded. HRC returns full
 * tool results, images included, so pages start small: a dense gap crosses the
 * byte ceiling within a few hundred rows.
 */
export async function readHrcAfter(
  producers: TimelineProducers,
  identity: MobileTimelineProjectorIdentity,
  projection: MobileTimelineProjectionRecord,
  recent: ClosedSources,
  { maxAtoms, maxBytes }: { maxAtoms: number; maxBytes: number }
): Promise<HrcLifecycleEvent[]> {
  // The exact-generation tail already captured this head and passed the
  // incarnation and presentation checks. A reconnect usually needs only
  // those rows. A second 500-row tail can pull megabytes of old tool output.
  const floor = projection.hrcNewestSeq
  const oldestRecent = recent.hrc[0]?.hrcSeq
  const events = recent.hrc.filter((row) => row.hrcSeq > floor && row.hrcSeq <= recent.hrcHead)
  if (!recent.hrcHasMoreBefore || (oldestRecent !== undefined && oldestRecent <= floor + 1)) {
    return events
  }
  let before = oldestRecent ?? recent.hrcHead + 1
  let pageLimit = FIRST_CATCH_UP_PAGE
  let bytes = events.reduce((sum, row) => sum + encodedBytes(row), 0)
  while (before > floor + 1 && events.length <= maxAtoms && bytes <= maxBytes) {
    const { tail: page } = await readExactHrcTail(
      producers,
      identity,
      {
        limit: Math.min(pageLimit, maxAtoms + 1 - events.length),
        beforeHrcSeq: before,
        ledgerIncarnationId: projection.hrcLedgerIncarnationId,
      },
      projection.contractVersion
    )
    const newer = page.events.filter((item) => item.hrcSeq > floor)
    events.unshift(...newer)
    const oldest = page.events[0]?.hrcSeq
    if (oldest === undefined || oldest <= floor || !page.truncated) break
    before = oldest
    bytes += newer.reduce((sum, row) => sum + encodedBytes(row), 0)
    pageLimit = Math.min(PRODUCER_PAGE_LIMIT, pageLimit * 2)
  }
  return events.sort((lhs, rhs) => lhs.hrcSeq - rhs.hrcSeq)
}

/** WRKQ member messages above the projection's high-water through `head`, with the same `max` rule. */
export async function readWrkqAfter(
  producers: TimelineProducers,
  identity: MobileTimelineProjectorIdentity,
  projection: MobileTimelineProjectionRecord,
  recent: ClosedSources,
  max: number
): Promise<CollaborationMessage[]> {
  // The member page captured this head before the lifetime check. Reuse it
  // only when it proves coverage of the entire gap, including sparse rooms.
  const head = recent.wrkqHead
  const floor = projection.messageNewestSeq
  const oldest = recent.wrkq[0]?.messageSeq
  if (!recent.wrkqHasMoreBefore || (oldest !== undefined && oldest <= floor + 1)) {
    return recent.wrkq.filter((row) => row.messageSeq > floor && row.messageSeq <= head)
  }
  const messages: CollaborationMessage[] = []
  let after = floor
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
    // A recovered prompt's time says nothing about the rows below its sequence.
    const inOrder = tail.events.filter((event) => !isRecoveredPrompt(event))
    prompts.unshift(...inOrder.filter((event) => Date.parse(event.ts) >= earliestMs))
    const oldest = tail.events[0]
    const oldestInOrder = inOrder[0]
    if (
      !tail.truncated ||
      oldest === undefined ||
      (oldestInOrder !== undefined && Date.parse(oldestInOrder.ts) < earliestMs)
    )
      break
    beforeHrcSeq = oldest.hrcSeq
    ledgerIncarnationId = tail.ledgerIncarnationId
  }
  return prompts
}
