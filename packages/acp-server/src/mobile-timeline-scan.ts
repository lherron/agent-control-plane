import type { MobileTimelineAtomInput, MobileTimelineProjectionRecord } from 'acp-state-store'
import { isEmptiedToolRow, withoutExpiredToolContent } from 'acp-state-store'
import type { HrcLifecycleEvent } from 'hrc-core'
import type { CollaborationMessage } from 'wrkq-lib'

import {
  MOBILE_COLLABORATION_MATCH_WINDOW_MS,
  isCollaborationInLifetime,
  isCollaborationParticipant,
} from './mobile-timeline-collaboration.js'
import {
  MobileTimelineItemOversizeError,
  MobileTimelineSourcePositionExhaustedError,
} from './mobile-timeline-errors.js'
import {
  type ClosedSources,
  type MobileTimelineProjectorIdentity,
  type TimelineProducers,
  encodedBytes,
  readPredecessorPrompts,
} from './mobile-timeline-sources.js'

export type MobileTimelineProjectionTemplate = Omit<
  MobileTimelineAtomInput,
  'atomId' | 'sourceKind' | 'sourceSeq' | 'sourceTs'
>

/** How raw producer rows become public atoms, and how a delivered prompt matches its envelope. */
export type TimelineRowProjection = Pick<TimelineProducers, 'hrcClient'> & {
  projectHrc(
    event: HrcLifecycleEvent,
    ledgerIncarnationId: string,
    matchedCollaboration?: CollaborationMessage | undefined
  ): MobileTimelineProjectionTemplate | undefined
  projectCollaboration(
    message: CollaborationMessage,
    identity: MobileTimelineProjectorIdentity
  ): MobileTimelineProjectionTemplate | undefined
  collaborationMatchesHrc?:
    | ((
        event: HrcLifecycleEvent,
        message: CollaborationMessage,
        identity: MobileTimelineProjectorIdentity
      ) => boolean)
    | undefined
}

export type ScanLimits = { target: number; maxAtoms: number; maxBytes: number }

/** Records and bytes consumed so far by one request, across every refill round. */
export type ScanBudget = { records: number; bytes: number }

/**
 * One raw source row in cross-producer merge order, carrying the atom it
 * projects to when it projects to one. Selection walks raw rows rather than
 * atoms so reverse frontiers can advance past rows that project away,
 * deduplicate, or are intentionally suppressed.
 */
type MergedRow = {
  source: 'hrc' | 'wrkq'
  seq: number
  rawBytes: number
  atom: MobileTimelineAtomInput | undefined
}

type Selection = {
  atoms: MobileTimelineAtomInput[]
  hrcConsumed: number
  wrkqConsumed: number
  hrcLowestConsumedSeq: number | undefined
  wrkqLowestConsumedSeq: number | undefined
  ceilingReached: boolean
}

type SourceItem =
  | { source: 'hrc'; value: HrcLifecycleEvent }
  | { source: 'wrkq'; value: CollaborationMessage }

export function stampHrcAtom(
  projected: MobileTimelineProjectionTemplate | undefined,
  incarnation: string,
  event: HrcLifecycleEvent
): MobileTimelineAtomInput | undefined {
  return projected === undefined
    ? undefined
    : withoutExpiredToolContent({
        ...projected,
        atomId: `hrc:${incarnation}:${event.hrcSeq}`,
        sourceKind: 'hrc',
        sourceSeq: event.hrcSeq,
        sourceTs: event.ts,
      })
}

export function stampWrkqAtom(
  projected: MobileTimelineProjectionTemplate | undefined,
  incarnation: string,
  message: CollaborationMessage
): MobileTimelineAtomInput | undefined {
  return projected === undefined
    ? undefined
    : {
        ...projected,
        atomId: `wrkq:${incarnation}:${message.messageId}:${message.messageSeq}`,
        sourceKind: 'wrkq',
        sourceSeq: message.messageSeq,
        sourceTs: message.createdAt,
      }
}

/** Cross-producer order is by timestamp; a tie goes to HRC. */
function precedes(event: HrcLifecycleEvent, message: CollaborationMessage): boolean {
  return Date.parse(event.ts) - Date.parse(message.createdAt) <= 0
}

function stableClosedMerge(hrc: HrcLifecycleEvent[], wrkq: CollaborationMessage[]): SourceItem[] {
  const result: SourceItem[] = []
  let hi = 0
  let wi = 0
  while (hi < hrc.length || wi < wrkq.length) {
    const he = hrc[hi]
    const wm = wrkq[wi]
    if (he !== undefined && (wm === undefined || precedes(he, wm))) {
      result.push({ source: 'hrc', value: he })
      hi += 1
    } else {
      result.push({ source: 'wrkq', value: wm as CollaborationMessage })
      wi += 1
    }
  }
  return result
}

/**
 * Envelopes in the lifetime's boundary second that the predecessor generation
 * already delivered as a prompt; the successor suppresses them.
 */
export async function predecessorMatches(
  deps: TimelineRowProjection,
  identity: MobileTimelineProjectorIdentity,
  messages: CollaborationMessage[]
): Promise<Set<string>> {
  const lifetime = identity.collaborationLifetime
  const matches = new Set<string>()
  const matchPrompt = deps.collaborationMatchesHrc
  if (!lifetime || !matchPrompt || (!lifetime.predecessor && !lifetime.readPredecessor))
    return matches
  const boundarySecond = Math.floor(Date.parse(lifetime.startedAt) / 1_000)
  const candidates = messages.filter(
    (message) =>
      Math.floor(Date.parse(message.createdAt) / 1_000) === boundarySecond &&
      isCollaborationInLifetime(message.createdAt, lifetime) &&
      isCollaborationParticipant(message, identity.memberRef)
  )
  if (candidates.length === 0) return matches
  const predecessor = lifetime.predecessor ?? (await lifetime.readPredecessor?.())
  if (predecessor === undefined) return matches
  const earliest =
    Math.min(...candidates.map(({ createdAt }) => Date.parse(createdAt))) -
    MOBILE_COLLABORATION_MATCH_WINDOW_MS
  const prompts = await readPredecessorPrompts(deps, identity, predecessor, earliest)
  for (const event of prompts) {
    const matched = candidates.find(
      (message) => !matches.has(message.messageId) && matchPrompt(event, message, identity)
    )
    if (matched !== undefined) matches.add(matched.messageId)
  }
  return matches
}

/**
 * Merges one closed read into raw rows. An envelope matched to an HRC prompt
 * rides on that prompt's atom; it and predecessor-delivered, non-participant
 * and out-of-lifetime envelopes project to nothing.
 */
export async function mergeClosed(
  deps: TimelineRowProjection,
  identity: MobileTimelineProjectorIdentity,
  sources: Pick<ClosedSources, 'hrc' | 'wrkq' | 'hrcIncarnation' | 'wrkqIncarnation'>
): Promise<MergedRow[]> {
  const matchedByHrcSeq = new Map<number, CollaborationMessage>()
  const suppressedMessageIds = new Set<string>()
  if (deps.collaborationMatchesHrc !== undefined) {
    for (const event of sources.hrc) {
      const match = sources.wrkq.find(
        (message) =>
          !suppressedMessageIds.has(message.messageId) &&
          isCollaborationParticipant(message, identity.memberRef) &&
          deps.collaborationMatchesHrc?.(event, message, identity) === true
      )
      if (match !== undefined) {
        matchedByHrcSeq.set(event.hrcSeq, match)
        suppressedMessageIds.add(match.messageId)
      }
    }
  }
  const previousMatches = await predecessorMatches(
    deps,
    identity,
    sources.wrkq.filter((message) => !suppressedMessageIds.has(message.messageId))
  )
  return stableClosedMerge(sources.hrc, sources.wrkq).map((item): MergedRow => {
    if (item.source === 'hrc') {
      const event = item.value
      return {
        source: 'hrc',
        seq: event.hrcSeq,
        rawBytes: encodedBytes(event),
        atom: stampHrcAtom(
          deps.projectHrc(event, sources.hrcIncarnation, matchedByHrcSeq.get(event.hrcSeq)),
          sources.hrcIncarnation,
          event
        ),
      }
    }
    const message = item.value
    const projected =
      suppressedMessageIds.has(message.messageId) ||
      previousMatches.has(message.messageId) ||
      !isCollaborationParticipant(message, identity.memberRef) ||
      !isCollaborationInLifetime(message.createdAt, identity.collaborationLifetime)
        ? undefined
        : deps.projectCollaboration(message, identity)
    return {
      source: 'wrkq',
      seq: message.messageSeq,
      rawBytes: encodedBytes(message),
      atom: stampWrkqAtom(projected, sources.wrkqIncarnation, message),
    }
  })
}

/**
 * Consumes raw rows newest-first under the record/byte ceilings until the
 * target atom count is met. Every consumed row counts as scan progress,
 * whether or not it produced an atom.
 */
function selectNewest(
  rows: MergedRow[],
  sources: ClosedSources,
  limits: ScanLimits,
  budget: ScanBudget
): Selection {
  const atoms: MobileTimelineAtomInput[] = []
  let served = 0
  let hrcConsumed = 0
  let wrkqConsumed = 0
  let hrcLowestConsumedSeq: number | undefined
  let wrkqLowestConsumedSeq: number | undefined
  let ceilingReached = false
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    // The other source may still have a newer row than the next row here.
    // Refill the unresolved frontier before assigning any older ordinal.
    if (
      (sources.hrcHasMoreBefore && hrcConsumed === sources.hrc.length) ||
      (sources.wrkqHasMoreBefore && wrkqConsumed === sources.wrkq.length)
    )
      break
    const row = rows[index] as MergedRow
    const atomBytes = row.atom === undefined ? 0 : encodedBytes(row.atom)
    if (atomBytes > limits.maxBytes) {
      throw new MobileTimelineItemOversizeError('timeline atom is oversize')
    }
    if (row.atom !== undefined && served >= limits.target) break
    if (
      budget.records + 1 > limits.maxAtoms ||
      budget.bytes + row.rawBytes + atomBytes > limits.maxBytes
    ) {
      ceilingReached = true
      break
    }
    budget.records += 1
    budget.bytes += row.rawBytes + atomBytes
    if (row.atom !== undefined) {
      atoms.push(row.atom)
      if (!isEmptiedToolRow(row.atom)) served += 1
    }
    if (row.source === 'hrc') {
      hrcConsumed += 1
      hrcLowestConsumedSeq = row.seq
    } else {
      wrkqConsumed += 1
      wrkqLowestConsumedSeq = row.seq
    }
  }
  return {
    atoms: atoms.reverse(),
    hrcConsumed,
    wrkqConsumed,
    hrcLowestConsumedSeq,
    wrkqLowestConsumedSeq,
    ceilingReached,
  }
}

/** One refill round: merge a closed read and select newest-first toward the atoms still wanted. */
export async function selectOlder(
  deps: TimelineRowProjection,
  identity: MobileTimelineProjectorIdentity,
  sources: ClosedSources,
  limits: ScanLimits,
  alreadySelected: number,
  budget: ScanBudget
): Promise<Selection> {
  const rows = await mergeClosed(deps, identity, sources)
  return selectNewest(rows, sources, { ...limits, target: limits.target - alreadySelected }, budget)
}

/** Moves the reverse frontier to the oldest consumed row of each producer. */
export function reverseProgress(
  sources: ClosedSources,
  selection: Selection,
  frontier: Pick<MobileTimelineProjectionRecord, 'hrcBeforeSeq' | 'messageBeforeSeq'>
) {
  return {
    hrcBeforeSeq: selection.hrcLowestConsumedSeq ?? frontier.hrcBeforeSeq,
    messageBeforeSeq: selection.wrkqLowestConsumedSeq ?? frontier.messageBeforeSeq,
    hrcExhaustedBefore: !sources.hrcHasMoreBefore && selection.hrcConsumed === sources.hrc.length,
    wrkqExhaustedBefore:
      !sources.wrkqHasMoreBefore && selection.wrkqConsumed === sources.wrkq.length,
  }
}

/**
 * The exclusive frontier that keeps a captured head reachable when a cohort
 * consumed no row from that producer. Head 0 (an empty ledger) yields 1.
 */
export function frontierAboveHead(head: number, source: 'hrc' | 'wrkq'): number {
  if (!Number.isSafeInteger(head) || head < 0) {
    throw new MobileTimelineSourcePositionExhaustedError(
      `${source} producer head ${head} is not a representable source position`
    )
  }
  if (head >= Number.MAX_SAFE_INTEGER) {
    throw new MobileTimelineSourcePositionExhaustedError(
      `${source} producer head reached the representable source-position ceiling`
    )
  }
  return head + 1
}
