import type {
  MobileTimelineAtomInput,
  MobileTimelineAtomRecord,
  MobileTimelinePageReceipt,
  MobileTimelineProjectionIdentity,
  MobileTimelineProjectionRecord,
  MobileTimelineProjectionRepo,
} from 'acp-state-store'
import {
  MOBILE_TIMELINE_FALLBACK_CONTRACT_VERSION,
  MobileTimelineProjectionCorruptError,
  isEmptiedToolRow,
  isOpenableTimeline,
} from 'acp-state-store'
import type { HrcLifecycleEvent } from 'hrc-core'
import type { CollaborationMessage } from 'wrkq-lib'

import { isRecoveredPrompt } from './hrc-evidence-origin.js'
import {
  isCollaborationInLifetime,
  isCollaborationParticipant,
} from './mobile-timeline-collaboration.js'
import {
  type CursorPayload,
  cursorDigest,
  cursorFor,
  parseCursor,
} from './mobile-timeline-cursor.js'
import {
  MobileTimelineCursorInvalidError,
  MobileTimelineItemOversizeError,
} from './mobile-timeline-errors.js'
import {
  type ScanBudget,
  type ScanLimits,
  type TimelineRowProjection,
  frontierAboveHead,
  mergeClosed,
  predecessorMatches,
  reverseProgress,
  selectOlder,
  stampHrcAtom,
  stampWrkqAtom,
} from './mobile-timeline-scan.js'
import {
  type ClosedSources,
  INPUT_PRESENTATION_GAP,
  MobileTimelineInputPresentationGapError,
  type MobileTimelineProjectorIdentity,
  type TimelineProducers,
  type TimelineSourceContract,
  checkHistoryHrcView,
  encodedBytes,
  endAtLifetimeStart,
  readHrcAfter,
  readOlderSources,
  readRecentSources,
  readWrkqAfter,
  startAtLifetimeEnd,
  stoppedAfterLifetimeEnd,
} from './mobile-timeline-sources.js'

const DEFAULT_TARGET = 50
const MAX_TARGET = 100
const DEFAULT_MAX_ATOMS = 2_048
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024
const LIVE_ATOM_BATCH_LIMIT = 128

/**
 * Response-contract version. It is part of page-receipt identity so a receipt
 * minted under one response shape can never satisfy a later one.
 */
const MOBILE_HISTORY_RESPONSE_CONTRACT_VERSION = 3

type MobileTimelinePage = {
  projectionEpoch: string
  atoms: MobileTimelineAtomRecord[]
  olderCursor: string | null
  hasMoreBefore: boolean
  highWater: { hrcSeq: number; messageSeq: number }
  resetReason?: string | undefined
  inputPresentationGap?: typeof INPUT_PRESENTATION_GAP | undefined
}

type ProjectorDeps = TimelineProducers &
  TimelineRowProjection & {
    store: MobileTimelineProjectionRepo
  }

type BoundProjection = MobileTimelineProjectionRecord & { contractVersion: TimelineSourceContract }

function options(input: Partial<ScanLimits> = {}): ScanLimits {
  const target = input.target ?? DEFAULT_TARGET
  const maxAtoms = input.maxAtoms ?? DEFAULT_MAX_ATOMS
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_BYTES
  if (!Number.isSafeInteger(target) || target < 1 || target > MAX_TARGET) {
    throw new RangeError(`timeline target must be an integer from 1 through ${MAX_TARGET}`)
  }
  if (!Number.isSafeInteger(maxAtoms) || maxAtoms < 1 || maxAtoms > DEFAULT_MAX_ATOMS) {
    throw new RangeError(`timeline atom ceiling must be from 1 through ${DEFAULT_MAX_ATOMS}`)
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > DEFAULT_MAX_BYTES) {
    throw new RangeError(`timeline byte ceiling must be from 1 through ${DEFAULT_MAX_BYTES}`)
  }
  return { target, maxAtoms, maxBytes }
}

function presentationGap(projection: MobileTimelineProjectionRecord) {
  return projection.contractVersion === MOBILE_TIMELINE_FALLBACK_CONTRACT_VERSION
    ? { inputPresentationGap: INPUT_PRESENTATION_GAP }
    : {}
}

export function createMobileTimelineProjector(deps: ProjectorDeps) {
  const queues = new Map<string, Promise<unknown>>()
  const liveListeners = new Map<string, Set<() => void>>()
  const pendingLiveWakes = new Set<string>()

  function sessionKey(identity: MobileTimelineProjectionIdentity): string {
    return `${identity.sessionRef}\u0000${identity.hostSessionId}\u0000${identity.generation}`
  }

  function wakeLiveListeners(identity: MobileTimelineProjectionIdentity): void {
    const key = sessionKey(identity)
    if (!liveListeners.has(key) || pendingLiveWakes.has(key)) return
    pendingLiveWakes.add(key)
    queueMicrotask(() => {
      pendingLiveWakes.delete(key)
      for (const listener of liveListeners.get(key) ?? []) listener()
    })
  }

  function serialize<T>(
    identity: MobileTimelineProjectionIdentity,
    work: () => Promise<T>
  ): Promise<T> {
    const key = sessionKey(identity)
    const previous = queues.get(key) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(work)
    queues.set(key, current)
    return current.finally(() => {
      if (queues.get(key) === current) queues.delete(key)
    })
  }

  async function refreshLifetime(identity: MobileTimelineProjectorIdentity) {
    return identity.readCollaborationLifetime === undefined
      ? identity
      : { ...identity, collaborationLifetime: await identity.readCollaborationLifetime() }
  }

  function crossedLifetime(
    identity: MobileTimelineProjectorIdentity,
    projection: MobileTimelineProjectionRecord
  ): boolean {
    const endedAt = identity.collaborationLifetime?.endedAt
    return (
      endedAt !== undefined &&
      deps.store.hasCollaborationAtomAtOrAfter(projection.projectionEpoch, endedAt)
    )
  }

  /**
   * `boundary` is the exclusive epoch coordinate this response was read at. It
   * survives a zero-atom page, so an initial cohort that projected nothing
   * still mints a valid origin-anchored older cursor.
   */
  function response(
    projection: MobileTimelineProjectionRecord,
    atoms: MobileTimelineAtomRecord[],
    boundary: string,
    resetReason?: string
  ): MobileTimelinePage {
    const nextBoundary = atoms[0]?.timelineOrdinal ?? boundary
    const committedOlder = deps.store.listBefore(projection.projectionEpoch, nextBoundary, 1)
    const hasMoreBefore =
      committedOlder.length > 0 || !projection.hrcExhaustedBefore || !projection.wrkqExhaustedBefore
    return {
      projectionEpoch: projection.projectionEpoch,
      atoms,
      olderCursor: hasMoreBefore ? cursorFor(projection, nextBoundary) : null,
      hasMoreBefore,
      highWater: { hrcSeq: projection.hrcNewestSeq, messageSeq: projection.messageNewestSeq },
      ...presentationGap(projection),
      ...(resetReason !== undefined ? { resetReason } : {}),
    }
  }

  async function replaceFromRecent(
    identity: MobileTimelineProjectorIdentity,
    config: ScanLimits,
    sources: ClosedSources,
    resetReason?: string
  ): Promise<MobileTimelinePage> {
    const budget = { records: 0, bytes: 0 }
    const atoms: MobileTimelineAtomInput[] = []
    const refill =
      sources.hrc.some(isRecoveredPrompt) ||
      sources.wrkq.some(
        (message) =>
          !isCollaborationParticipant(message, identity.memberRef) ||
          !isCollaborationInLifetime(message.createdAt, identity.collaborationLifetime)
      )
    const ended = await startAtLifetimeEnd(
      deps,
      identity,
      sources,
      Math.min(config.target, config.maxAtoms)
    )
    let frontier = {
      contractVersion: sources.contractVersion,
      hrcLedgerIncarnationId: sources.hrcIncarnation,
      wrkqLedgerIncarnationId: sources.wrkqIncarnation,
      hrcBeforeSeq: frontierAboveHead(sources.hrcHead, 'hrc'),
      messageBeforeSeq: ended?.messageBeforeSeq ?? frontierAboveHead(sources.wrkqHead, 'wrkq'),
      hrcNewestSeq: sources.hrcHead,
      messageNewestSeq: sources.wrkqHead,
      hrcExhaustedBefore: false,
      wrkqExhaustedBefore: false,
    }
    let served = 0
    let batch = endAtLifetimeStart(ended?.sources ?? sources, identity)
    while (true) {
      const selection = await selectOlder(deps, identity, batch, config, served, budget)
      atoms.unshift(...selection.atoms)
      served = atoms.filter((atom) => !isEmptiedToolRow(atom)).length
      frontier = { ...frontier, ...reverseProgress(batch, selection, frontier) }
      if (
        (!refill && served === atoms.length) ||
        served >= config.target ||
        (frontier.hrcExhaustedBefore && frontier.wrkqExhaustedBefore) ||
        selection.ceilingReached ||
        budget.records >= config.maxAtoms ||
        budget.bytes >= config.maxBytes ||
        selection.hrcConsumed + selection.wrkqConsumed === 0
      )
        break
      batch = await readOlderSources(
        deps,
        identity,
        frontier,
        Math.min(config.target, config.maxAtoms - budget.records)
      )
    }
    const replaced = deps.store.replaceEpoch({
      identity,
      ...frontier,
      ...(resetReason !== undefined ? { resetReason } : {}),
      atoms,
    })
    wakeLiveListeners(identity)
    return response(
      replaced.projection,
      replaced.atoms,
      replaced.projection.originTimelineOrdinal,
      resetReason
    )
  }

  /** Reads older rows into the epoch until `list` returns a full page or a limit ends the request. */
  async function fillFromOlder(
    identity: MobileTimelineProjectorIdentity,
    bound: BoundProjection,
    config: ScanLimits,
    list: (projectionEpoch: string) => MobileTimelineAtomRecord[]
  ): Promise<{ projection: MobileTimelineProjectionRecord; atoms: MobileTimelineAtomRecord[] }> {
    let projection: MobileTimelineProjectionRecord = bound
    let atoms = list(projection.projectionEpoch)
    const budget: ScanBudget = { records: 0, bytes: 0 }
    while (
      atoms.length < config.target &&
      (!projection.hrcExhaustedBefore || !projection.wrkqExhaustedBefore) &&
      budget.records < config.maxAtoms &&
      budget.bytes < config.maxBytes
    ) {
      const readLimit = Math.min(config.target, config.maxAtoms - budget.records)
      const sources = await readOlderSources(
        deps,
        identity,
        { ...projection, contractVersion: bound.contractVersion },
        readLimit
      )
      const selection = await selectOlder(deps, identity, sources, config, atoms.length, budget)
      const prepended = deps.store.prependAtoms({
        projectionEpoch: projection.projectionEpoch,
        atoms: selection.atoms,
        ...reverseProgress(sources, selection, projection),
      })
      projection = prepended.projection
      atoms = list(projection.projectionEpoch)
      if (selection.ceilingReached) break
      // No raw row was consumable this round; another identical read would only
      // repeat it, so the request ends bounded rather than looping.
      if (selection.hrcConsumed === 0 && selection.wrkqConsumed === 0) break
    }
    return { projection, atoms }
  }

  /**
   * The newest rows to open on. Emptied tool rows can leave a cached timeline with
   * too few to fill the screen, so those timelines read on into older rows.
   */
  async function newestPage(
    identity: MobileTimelineProjectorIdentity,
    bound: BoundProjection,
    config: ScanLimits
  ): Promise<MobileTimelinePage> {
    const newest = (epoch: string) => deps.store.listNewest(epoch, config.target)
    let projection: MobileTimelineProjectionRecord = bound
    let atoms = newest(bound.projectionEpoch)
    if (atoms.length < config.target && hasEmptiedRows(bound, atoms.length)) {
      try {
        ;({ projection, atoms } = await fillFromOlder(identity, bound, config, newest))
      } catch (error) {
        // An open never replaces the timeline just to fill the screen.
        if (!(error instanceof MobileTimelineInputPresentationGapError)) throw error
      }
    }
    return response(projection, atoms, projection.originTimelineOrdinal)
  }

  /** Ordinals have no gaps, so an epoch longer than all its served rows holds emptied ones. */
  function hasEmptiedRows(projection: MobileTimelineProjectionRecord, served: number): boolean {
    const { minTimelineOrdinal: min, maxTimelineOrdinal: max } = projection
    return min !== null && max !== null && BigInt(max) - BigInt(min) + 1n > BigInt(served)
  }

  async function openUnlocked(
    request: MobileTimelineProjectorIdentity,
    config: ScanLimits,
    requiredFallbackIncarnation?: string
  ): Promise<MobileTimelinePage> {
    let active: MobileTimelineProjectionRecord | undefined
    let corrupt = false
    try {
      active = deps.store.getActive(request)
    } catch (error) {
      if (!(error instanceof MobileTimelineProjectionCorruptError)) throw error
      corrupt = true
    }
    const fallbackIncarnation =
      requiredFallbackIncarnation ??
      (active?.contractVersion === MOBILE_TIMELINE_FALLBACK_CONTRACT_VERSION
        ? active.hrcLedgerIncarnationId
        : undefined)
    const sources = await readRecentSources(
      deps,
      request,
      Math.min(config.maxAtoms, config.target),
      fallbackIncarnation === undefined
        ? undefined
        : { incarnation: fallbackIncarnation, required: requiredFallbackIncarnation !== undefined }
    )
    // Fetch bounds after capturing the WRKQ head that caps all reads below.
    const identity = await refreshLifetime(request)
    if (corrupt) return replaceFromRecent(identity, config, sources, 'projection_corrupt')
    if (active === undefined) return replaceFromRecent(identity, config, sources)
    if (!isOpenableTimeline(active)) {
      return replaceFromRecent(identity, config, sources, 'projection_version_changed')
    }
    if (active.contractVersion !== sources.contractVersion) {
      return replaceFromRecent(identity, config, sources, 'input_presentation_view_changed')
    }
    if (crossedLifetime(identity, active)) {
      return replaceFromRecent(identity, config, sources, 'generation_lifetime_changed')
    }
    if (
      active.hrcLedgerIncarnationId !== sources.hrcIncarnation ||
      active.wrkqLedgerIncarnationId !== sources.wrkqIncarnation
    ) {
      return replaceFromRecent(identity, config, sources, 'producer_incarnation_changed')
    }
    if (await stoppedAfterLifetimeEnd(deps, identity, active)) {
      return replaceFromRecent(identity, config, sources, 'archived_scan_incomplete')
    }
    const [hrc, wrkq] = await Promise.all([
      readHrcAfter(deps, identity, active, sources, config),
      readWrkqAfter(deps, identity, active, sources, config.maxAtoms),
    ])
    const staged = await mergeClosed(deps, identity, { ...sources, hrc, wrkq })
    const atoms = staged.flatMap(({ atom }) => (atom === undefined ? [] : [atom]))
    const projectedBytes = atoms.reduce((sum, item) => {
      const size = encodedBytes(item)
      if (size > config.maxBytes)
        throw new MobileTimelineItemOversizeError('timeline atom is oversize')
      return sum + size
    }, 0)
    const sourceBytes = staged.reduce((sum, item) => sum + item.rawBytes, 0)
    if (
      hrc.length + wrkq.length > config.maxAtoms ||
      atoms.length > config.maxAtoms ||
      sourceBytes + projectedBytes > config.maxBytes
    ) {
      return replaceFromRecent(identity, config, sources, 'catch_up_limit_exceeded')
    }
    // Forward admission moves only the producer high-waters; a reverse frontier
    // and the epoch origin are untouched, so a pending historical head stays
    // eligible for the next older scan.
    const appended = deps.store.appendAtoms({
      projectionEpoch: active.projectionEpoch,
      atoms,
      hrcNewestSeq: sources.hrcHead,
      messageNewestSeq: sources.wrkqHead,
    })
    if (appended.inserted.length > 0) wakeLiveListeners(identity)
    return newestPage(
      identity,
      { ...appended.projection, contractVersion: active.contractVersion },
      config
    )
  }

  function decodeAndValidateCursor(
    token: string,
    identity: MobileTimelineProjectorIdentity
  ): { cursor: CursorPayload; projection: BoundProjection } {
    const payload = parseCursor(token)
    let active: MobileTimelineProjectionRecord | undefined
    try {
      active = deps.store.getActive(identity)
    } catch (error) {
      if (error instanceof MobileTimelineProjectionCorruptError) {
        throw new MobileTimelineCursorInvalidError('history projection is corrupt and must reset')
      }
      throw error
    }
    if (
      payload.sessionRef !== identity.sessionRef ||
      payload.hostSessionId !== identity.hostSessionId ||
      payload.generation !== identity.generation ||
      active === undefined ||
      !isOpenableTimeline(active) ||
      payload.projectionEpoch !== active.projectionEpoch ||
      payload.hrcLedgerIncarnationId !== active.hrcLedgerIncarnationId ||
      payload.wrkqLedgerIncarnationId !== active.wrkqLedgerIncarnationId ||
      payload.originTimelineOrdinal !== active.originTimelineOrdinal ||
      !isBoundary(active, payload.beforeTimelineOrdinal) ||
      // Reverse frontiers only ever move older, so a live cursor never sits
      // below the epoch's current frontier; the exclusive upper sentinel is
      // the canonical no-row-consumed state at the producer head.
      payload.beforeHrcSeq < active.hrcBeforeSeq ||
      payload.beforeHrcSeq > active.hrcNewestSeq + 1 ||
      payload.beforeMessageSeq < active.messageBeforeSeq ||
      payload.beforeMessageSeq > active.messageNewestSeq + 1
    ) {
      throw new MobileTimelineCursorInvalidError('history cursor fence is no longer current')
    }
    return { cursor: payload, projection: active }
  }

  /** A boundary names either the persisted epoch origin or a committed atom. */
  function isBoundary(active: MobileTimelineProjectionRecord, value: string): boolean {
    if (value === active.originTimelineOrdinal) return true
    if (active.minTimelineOrdinal === null || active.maxTimelineOrdinal === null) return false
    const candidate = BigInt(value)
    if (
      candidate < BigInt(active.minTimelineOrdinal) ||
      candidate > BigInt(active.maxTimelineOrdinal)
    ) {
      return false
    }
    return deps.store.hasOrdinal(active.projectionEpoch, value)
  }

  function replayReceipt(
    receipt: MobileTimelinePageReceipt,
    projection: BoundProjection
  ): MobileTimelinePage {
    const atoms = deps.store.listByAtomIds(receipt.projectionEpoch, receipt.atomIds)
    atoms.forEach((atom, index) => {
      if (atom.timelineOrdinal !== receipt.timelineOrdinals[index]) {
        throw new MobileTimelineProjectionCorruptError(
          `page receipt atom ${atom.atomId} renumbered from ${receipt.timelineOrdinals[index]} to ${atom.timelineOrdinal}`
        )
      }
    })
    return {
      projectionEpoch: receipt.projectionEpoch,
      atoms,
      olderCursor: receipt.olderCursor,
      hasMoreBefore: receipt.hasMoreBefore,
      highWater: {
        hrcSeq: receipt.highWaterHrcSeq,
        messageSeq: receipt.highWaterMessageSeq,
      },
      ...presentationGap(projection),
      ...(receipt.resetReason !== null ? { resetReason: receipt.resetReason } : {}),
    }
  }

  async function pageUnlocked(
    request: MobileTimelineProjectorIdentity,
    token: string,
    config: ScanLimits
  ): Promise<MobileTimelinePage> {
    const { cursor, projection: active } = decodeAndValidateCursor(token, request)
    const receiptKey = {
      projectionEpoch: active.projectionEpoch,
      requestDigest: cursorDigest(token),
      requestedLimit: config.target,
      responseContractVersion: MOBILE_HISTORY_RESPONSE_CONTRACT_VERSION,
    }
    const recorded = deps.store.getPageReceipt(receiptKey)
    if (recorded !== undefined) return replayReceipt(recorded, active)

    const identity = await refreshLifetime(request)
    if (crossedLifetime(identity, active)) {
      throw new MobileTimelineCursorInvalidError(
        'history generation lifetime changed; reopen history'
      )
    }
    await checkHistoryHrcView(deps, identity, active)
    const boundary = cursor.beforeTimelineOrdinal
    const { projection, atoms } = await fillFromOlder(identity, active, config, (epoch) =>
      deps.store.listBefore(epoch, boundary, config.target)
    )

    const page = response(projection, atoms, boundary)
    deps.store.putPageReceipt({
      ...receiptKey,
      boundaryTimelineOrdinal: boundary,
      atomIds: page.atoms.map((atom) => atom.atomId),
      timelineOrdinals: page.atoms.map((atom) => atom.timelineOrdinal),
      olderCursor: page.olderCursor,
      hasMoreBefore: page.hasMoreBefore,
      highWaterHrcSeq: page.highWater.hrcSeq,
      highWaterMessageSeq: page.highWater.messageSeq,
      resetReason: page.resetReason ?? null,
    })
    return page
  }

  function requireLiveProjection(
    identity: MobileTimelineProjectorIdentity,
    expectedProjectionEpoch: string | undefined
  ): MobileTimelineProjectionRecord {
    const projection = deps.store.getActive(identity)
    if (
      projection === undefined ||
      !isOpenableTimeline(projection) ||
      (expectedProjectionEpoch !== undefined &&
        projection.projectionEpoch !== expectedProjectionEpoch)
    ) {
      throw new MobileTimelineCursorInvalidError(
        'live timeline projection epoch is no longer current'
      )
    }
    return projection
  }

  async function admitLiveHrcUnlocked(
    identity: MobileTimelineProjectorIdentity,
    event: HrcLifecycleEvent,
    matchedCollaboration: CollaborationMessage | undefined,
    expectedProjectionEpoch: string | undefined
  ): Promise<MobileTimelineAtomRecord[]> {
    const projection = requireLiveProjection(identity, expectedProjectionEpoch)
    const matched =
      matchedCollaboration !== undefined &&
      isCollaborationParticipant(matchedCollaboration, identity.memberRef)
        ? matchedCollaboration
        : undefined
    const atom = stampHrcAtom(
      deps.projectHrc(event, projection.hrcLedgerIncarnationId, matched),
      projection.hrcLedgerIncarnationId,
      event
    )
    const { inserted } = deps.store.appendAtoms({
      projectionEpoch: projection.projectionEpoch,
      atoms: atom === undefined ? [] : [atom],
      hrcNewestSeq: Math.max(projection.hrcNewestSeq, event.hrcSeq),
      messageNewestSeq: projection.messageNewestSeq,
    })
    if (inserted.length > 0) wakeLiveListeners(identity)
    return inserted
  }

  async function admitLiveCollaborationUnlocked(
    request: MobileTimelineProjectorIdentity,
    message: CollaborationMessage,
    suppressAtom: boolean,
    expectedProjectionEpoch: string | undefined
  ): Promise<MobileTimelineAtomRecord[]> {
    if (!isCollaborationParticipant(message, request.memberRef)) return []
    const identity = suppressAtom ? request : await refreshLifetime(request)
    const projection = requireLiveProjection(identity, expectedProjectionEpoch)
    if (crossedLifetime(identity, projection)) {
      throw new MobileTimelineCursorInvalidError('live timeline generation lifetime changed')
    }
    const projected =
      suppressAtom ||
      !isCollaborationInLifetime(message.createdAt, identity.collaborationLifetime) ||
      (await predecessorMatches(deps, identity, [message])).has(message.messageId)
        ? undefined
        : deps.projectCollaboration(message, identity)
    const atom = stampWrkqAtom(projected, projection.wrkqLedgerIncarnationId, message)
    const { inserted } = deps.store.appendAtoms({
      projectionEpoch: projection.projectionEpoch,
      atoms: atom === undefined ? [] : [atom],
      hrcNewestSeq: projection.hrcNewestSeq,
      messageNewestSeq: Math.max(projection.messageNewestSeq, message.messageSeq),
    })
    if (inserted.length > 0) wakeLiveListeners(identity)
    return inserted
  }

  return {
    open(identity: MobileTimelineProjectorIdentity, input: Partial<ScanLimits> = {}) {
      const config = options(input)
      return serialize(identity, async () => {
        try {
          return await openUnlocked(identity, config)
        } catch (error) {
          if (!(error instanceof MobileTimelineInputPresentationGapError)) throw error
          return openUnlocked(identity, config, error.ledgerIncarnationId)
        }
      })
    },

    openFallback(identity: MobileTimelineProjectorIdentity, ledgerIncarnationId: string) {
      return serialize(identity, () => openUnlocked(identity, options(), ledgerIncarnationId))
    },

    page(
      identity: MobileTimelineProjectorIdentity,
      token: string,
      input: Partial<ScanLimits> = {}
    ) {
      const config = options(input)
      return serialize(identity, async () => {
        try {
          return await pageUnlocked(identity, token, config)
        } catch (error) {
          if (!(error instanceof MobileTimelineInputPresentationGapError)) throw error
          await openUnlocked(identity, config, error.ledgerIncarnationId)
          throw new MobileTimelineCursorInvalidError(
            'HRC input presentation coverage changed; reopen the timeline'
          )
        }
      })
    },

    decodeAndValidateCursor(token: string, identity: MobileTimelineProjectorIdentity) {
      return decodeAndValidateCursor(token, identity).cursor
    },

    subscribeLive(identity: MobileTimelineProjectionIdentity, listener: () => void) {
      const key = sessionKey(identity)
      const listeners = liveListeners.get(key) ?? new Set<() => void>()
      listeners.add(listener)
      liveListeners.set(key, listeners)
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0 && liveListeners.get(key) === listeners) liveListeners.delete(key)
      }
    },

    *readLiveAtoms(
      projectionEpoch: string,
      afterOrdinal: string | null
    ): Generator<MobileTimelineAtomRecord> {
      let after = afterOrdinal
      let upper: string | undefined
      while (true) {
        const page = deps.store.readForwardAtoms(
          projectionEpoch,
          after,
          upper,
          LIVE_ATOM_BATCH_LIMIT
        )
        if (page === undefined) {
          throw new MobileTimelineCursorInvalidError(
            'live timeline projection epoch is no longer current'
          )
        }
        const last = page.atoms.at(-1)
        if (last === undefined) return
        yield* page.atoms.filter((atom) => !isEmptiedToolRow(atom))
        if (last.timelineOrdinal === page.throughOrdinal) return
        after = last.timelineOrdinal
        upper = page.throughOrdinal ?? undefined
      }
    },

    admitLiveHrc(
      identity: MobileTimelineProjectorIdentity,
      event: HrcLifecycleEvent,
      matchedCollaboration?: CollaborationMessage | undefined,
      expectedProjectionEpoch?: string | undefined
    ) {
      return serialize(identity, () =>
        admitLiveHrcUnlocked(identity, event, matchedCollaboration, expectedProjectionEpoch)
      )
    },

    admitLiveCollaboration(
      identity: MobileTimelineProjectorIdentity,
      message: CollaborationMessage,
      input: {
        suppressAtom?: boolean | undefined
        expectedProjectionEpoch?: string | undefined
      } = {}
    ) {
      return serialize(identity, () =>
        admitLiveCollaborationUnlocked(
          identity,
          message,
          input.suppressAtom === true,
          input.expectedProjectionEpoch
        )
      )
    },
  }
}
