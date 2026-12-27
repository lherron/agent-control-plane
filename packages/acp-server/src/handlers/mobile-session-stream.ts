import {
  MOBILE_TIMELINE_FALLBACK_CONTRACT_VERSION,
  MOBILE_TIMELINE_PROJECTION_CONTRACT_VERSION,
  MobileTimelineProjectionCorruptError,
} from 'acp-state-store'
import { formatScopeHandle, parseScopeRef } from 'agent-scope'
import { type HrcLifecycleEvent, splitSessionRef } from 'hrc-core'
import type { CollaborationMessage } from 'wrkq-lib'
import type { AcpHrcClient } from '../deps.js'
import type { RelayedBoundedEventRecord } from '../hrc-relay-record.js'
import { AcpHttpError } from '../http.js'
import {
  MOBILE_COLLABORATION_MATCH_WINDOW_MS,
  isCollaborationParticipant,
  pageTimelineCollaboration,
} from '../mobile-timeline-collaboration.js'
import {
  MobileTimelineCursorInvalidError,
  MobileTimelineSourceViewUnavailableError,
} from '../mobile-timeline-errors.js'
import type { createMobileTimelineProjector } from '../mobile-timeline-projector.js'
import {
  INPUT_PRESENTATION_GAP,
  type MobileTimelineProjectorIdentity,
  assertTimelineSourceContract,
  timelineSourceContract,
} from '../mobile-timeline-sources.js'
import { isRecord } from '../parsers/body.js'
import { DASHBOARD_SESSION_REFRESH_COALESCE_MS } from './dashboard-session-refresh.js'
import { withMessageFiles } from './mobile-message-files.js'
import {
  type MobileReadSession,
  type RemoteSessionItem,
  resolveMobileSessionForRead,
  sessionHomeRefusal,
} from './mobile-session-access.js'
import { readHistoryLifetime, remoteCurrentLifetime } from './mobile-session-generations.js'
import { projectRemoteSession } from './mobile-session-page.js'
import {
  type MobileSessionSummary,
  projectEvent,
  projectSession,
  sessionRef,
} from './mobile-session-projection.js'
import {
  type MobileTimelineFrame,
  type ProjectedCollaborationFrame,
  closestCollaborationMatch,
  mobileTimelineProjector,
  projectCollaborationMessage,
  projectFrame,
  projectTimelineEvent,
} from './mobile-timeline.js'
import {
  type MobileWebSocketLike,
  parseMobileEventCursor,
  parseMobileMessageCursor,
  parseMobileRawFlag,
  parseMobileSessionDetailsFlag,
  sendMobileErrorEnvelope,
  sendMobileJsonEnvelope,
} from './mobile-ws.js'
import { recordDisposition } from './session-disposition.js'

/** Events after which a seat may have started or stopped working. */
const TURN_STATE_EVENT =
  /^(?:turn\.(?:accepted|started|completed|failed|interrupted|finished|reaped)|runtime\.(?:busy|idle|interrupted|terminated|crashed|dead|stale))$/

/** The home just answered, and only a declared federated read gets here. */
function overlayRemoteSession(
  projected: MobileSessionSummary,
  item: RemoteSessionItem
): MobileSessionSummary {
  return {
    ...projected,
    ...projectRemoteSession(item, {
      peer: { state: 'healthy', checkedAt: new Date().toISOString() },
      federatedRead: true,
    }),
    // This stream's frames and cursors are in the home's ledger.
    lastHrcSeq: projected.lastHrcSeq,
    lastActivityAt: projected.lastActivityAt,
  }
}

export async function openMobileSessionWebSocket(
  ws: MobileWebSocketLike,
  hrcClient: AcpHrcClient,
  parsedURL: URL,
  pathHostSessionId: string,
  requestedSessionRef: string | undefined
): Promise<void> {
  const { deps, kind, abortController } = ws.data
  let fromMessageSeq = parseMobileMessageCursor(parsedURL)
  const raw = parseMobileRawFlag(parsedURL)
  const includeSessionDetails = parseMobileSessionDetailsFlag(parsedURL)
  const cursor = parseMobileEventCursor(parsedURL)
  const options = {
    ...cursor,
    // Path-derived hostSessionId takes precedence over any query value.
    hostSessionId: pathHostSessionId,
    follow: true,
    signal: abortController.signal,
  }
  let remote = false
  let liveFrameSeq = 1
  let sessionRefValue: string | undefined
  let activeTimelineProjector: ReturnType<typeof createMobileTimelineProjector> | undefined
  let expectedProjectionEpoch: string | undefined
  let timelineHrcLedgerIncarnationId: string | undefined
  let timelineContractVersion: number | undefined
  let timelineWrkqLedgerIncarnationId: string | undefined
  let timelineIdentity: MobileTimelineProjectorIdentity | undefined
  let lastDeliveredOrdinal: string | null = null
  let snapshotTimeline: ((fallbackIncarnation?: string) => Promise<void>) | undefined
  let readRemoteSession:
    | ((lastHrcSeq: number) => Promise<MobileSessionSummary | undefined>)
    | undefined

  const closeFailedStream = (error: unknown): void => {
    if (abortController.signal.aborted) return
    const message = error instanceof Error ? error.message : String(error)
    const refusal = sessionHomeRefusal(error)
    if (
      error instanceof MobileTimelineCursorInvalidError ||
      error instanceof MobileTimelineProjectionCorruptError
    ) {
      sendMobileErrorEnvelope(ws, 'timeline_reset_required', message)
      ws.close(1012, 'timeline reset required')
    } else if (refusal !== undefined || error instanceof MobileTimelineSourceViewUnavailableError) {
      sendMobileJsonEnvelope(ws, {
        type: 'error',
        ...(refusal ?? { code: 'timeline_unavailable', message }),
        retryable: refusal !== undefined,
      })
      ws.close(1013, 'timeline unavailable')
    } else {
      sendMobileErrorEnvelope(ws, 'mobile_stream_failed', message)
      ws.close(1011, 'mobile stream failed')
    }
    abortController.abort()
  }

  if (kind === 'timeline') {
    let resolved: MobileReadSession
    try {
      resolved = await resolveMobileSessionForRead(hrcClient, {
        hostSessionId: pathHostSessionId,
        sessionRef: requestedSessionRef,
      })
    } catch (error) {
      const refusal = sessionHomeRefusal(error)
      if (refusal !== undefined) {
        sendMobileJsonEnvelope(ws, { type: 'error', ...refusal, retryable: true })
        ws.close(1013, 'session home unavailable')
        return
      }
      sendMobileErrorEnvelope(
        ws,
        'session_not_found',
        error instanceof Error ? error.message : String(error)
      )
      ws.close(1008, 'session not found')
      return
    }
    remote = resolved.remote
    const { record, runtime } = resolved
    sessionRefValue = sessionRef(record.scopeRef, record.laneRef)
    // T-10418 §5.5: a remote record's snapshot reads the home by its exact
    // scope, lane, host and generation; never local by hostSessionId alone.
    const exact = {
      scopeRef: record.scopeRef,
      laneRef: record.laneRef,
      hostSessionId: record.hostSessionId,
      generation: record.generation,
    }
    const [lastEvent, latestRun] = resolved.remote
      ? await Promise.all([
          hrcClient.tailEvents({ ...exact, limit: 1 }).then((tail) => tail.events.at(-1)),
          hrcClient.listRuns({ ...exact, limit: 1 }).then((runs) => runs[0]),
        ])
      : await Promise.all([
          hrcClient
            .listLatestEventBySession({
              hostSessionId: record.hostSessionId,
              generation: record.generation,
            })
            .then((events) => events[0]),
          hrcClient.getLatestRunForSession({
            hostSessionId: record.hostSessionId,
            generation: record.generation,
          }),
        ])
    const projectedSession = projectSession({
      record,
      runtime,
      run: latestRun ?? undefined,
      lastEvent,
      raw,
      includeSessionDetails,
    })
    const session = resolved.remote
      ? overlayRemoteSession(projectedSession, resolved.item)
      : {
          ...projectedSession,
          ...(await recordDisposition(hrcClient, record, projectedSession, runtime)),
        }
    if (resolved.remote) {
      readRemoteSession = async (lastHrcSeq) => {
        let current: MobileReadSession
        try {
          current = await resolveMobileSessionForRead(hrcClient, {
            hostSessionId: pathHostSessionId,
            sessionRef: requestedSessionRef,
          })
        } catch (error) {
          // The seat moved on to a newer conversation; this timeline keeps its last state.
          if (error instanceof AcpHttpError) return undefined
          throw error
        }
        if (!current.remote) return undefined
        const [run] = await hrcClient.listRuns({ ...exact, limit: 1 })
        const projected = projectSession({
          record: current.record,
          run,
          raw,
          includeSessionDetails,
        })
        return {
          ...overlayRemoteSession(projected, current.item),
          // The phone keeps the highest; an update must not fall behind its snapshot.
          lastHrcSeq: Math.max(lastHrcSeq, session.lastHrcSeq),
        }
      }
    }
    if (deps.stateStore === undefined || deps.collaborationLedger === undefined) {
      sendMobileErrorEnvelope(ws, 'timeline_unavailable', 'timeline projection is not configured')
      ws.close(1011, 'timeline unavailable')
      return
    }
    const memberRef = formatScopeHandle(parseScopeRef(record.scopeRef))
    const timelineExact = {
      sessionRef: sessionRefValue,
      hostSessionId: record.hostSessionId,
      generation: record.generation,
    }
    timelineIdentity = {
      ...timelineExact,
      memberRef,
      async readCollaborationLifetime() {
        if (!resolved.remote) return readHistoryLifetime(hrcClient, timelineExact, false)
        const target = { scopeRef: record.scopeRef, laneRef: record.laneRef }
        const current = await hrcClient.getSessionByContinuity?.(target)
        if (
          current?.generation.hostSessionId !== record.hostSessionId ||
          current.generation.generation !== record.generation
        ) {
          throw new MobileTimelineCursorInvalidError('remote timeline generation rolled')
        }
        return remoteCurrentLifetime(hrcClient, target, current.generation)
      },
    }
    const projector = mobileTimelineProjector(deps, hrcClient)
    const identity = timelineIdentity
    const store = deps.stateStore.mobileTimeline
    activeTimelineProjector = projector
    snapshotTimeline = async (fallbackIncarnation) => {
      const projected =
        fallbackIncarnation === undefined
          ? await projector.open(identity, { target: 50 })
          : await projector.openFallback(identity, fallbackIncarnation)
      if (abortController.signal.aborted) return
      const activeProjection = store.getActive(identity)
      if (activeProjection?.projectionEpoch !== projected.projectionEpoch) {
        throw new MobileTimelineCursorInvalidError('timeline epoch changed before snapshot')
      }
      expectedProjectionEpoch = projected.projectionEpoch
      timelineHrcLedgerIncarnationId = activeProjection.hrcLedgerIncarnationId
      timelineContractVersion = activeProjection.contractVersion
      timelineWrkqLedgerIncarnationId = activeProjection.wrkqLedgerIncarnationId
      const atoms = await withMessageFiles(
        projected.atoms,
        hrcClient,
        identity,
        remote,
        deps.workClient
      )
      if (abortController.signal.aborted) return
      const frames = atoms
        .map((atom) => atom.payload['frame'])
        .filter((frame): frame is MobileTimelineFrame => isRecord(frame))
        .map((frame, index) => ({ ...frame, frameSeq: index + 1, sessionRef: sessionRefValue }))
      const history = {
        projectionEpoch: projected.projectionEpoch,
        atoms,
        frames,
        olderCursor: projected.olderCursor,
        hasMoreBefore: projected.hasMoreBefore,
        oldestCursor: {
          hrcSeq: projected.atoms.find((atom) => atom.sourceKind === 'hrc')?.sourceSeq ?? 0,
          messageSeq: projected.atoms.find((atom) => atom.sourceKind === 'wrkq')?.sourceSeq ?? 0,
        },
        newestCursor: projected.highWater,
        ...(projected.resetReason !== undefined ? { resetReason: projected.resetReason } : {}),
        ...(projected.inputPresentationGap !== undefined
          ? { inputPresentationGap: projected.inputPresentationGap }
          : {}),
      }
      liveFrameSeq = (history.frames.at(-1)?.frameSeq ?? 0) + 1
      lastDeliveredOrdinal = projected.atoms.at(-1)?.timelineOrdinal ?? null
      // Continue after the snapshot high-water. Client hints can advance the
      // initial follow only; a replacement snapshot supplies its own baseline.
      options.fromSeq =
        fallbackIncarnation === undefined
          ? Math.max(options.fromSeq ?? 0, history.newestCursor.hrcSeq)
          : history.newestCursor.hrcSeq
      fromMessageSeq =
        fallbackIncarnation === undefined
          ? Math.max(
              Number.isFinite(fromMessageSeq) ? fromMessageSeq : 0,
              history.newestCursor.messageSeq
            )
          : history.newestCursor.messageSeq
      const sent = sendMobileJsonEnvelope(ws, {
        type: 'snapshot',
        session,
        snapshotHighWater: history.newestCursor,
        projectionEpoch: projected.projectionEpoch,
        ...(projected.resetReason !== undefined ? { resetReason: projected.resetReason } : {}),
        history,
      })
      if (sent) ws.data.onTimelineReady?.()
    }
  }

  async function followTimeline(): Promise<string | undefined> {
    const cycle = new AbortController()
    const signal = AbortSignal.any([abortController.signal, cycle.signal])
    const sendFrame = (frame: MobileTimelineFrame | undefined): void => {
      if (frame === undefined || signal.aborted) return
      sendMobileJsonEnvelope(ws, {
        type: 'frame',
        frame: { ...frame, frameSeq: liveFrameSeq++ },
      })
    }

    const drain = async (): Promise<void> => {
      if (
        activeTimelineProjector === undefined ||
        timelineIdentity === undefined ||
        expectedProjectionEpoch === undefined ||
        signal.aborted
      )
        return
      for (const source of activeTimelineProjector.readLiveAtoms(
        expectedProjectionEpoch,
        lastDeliveredOrdinal
      )) {
        const atom =
          (
            await withMessageFiles([source], hrcClient, timelineIdentity, remote, deps.workClient)
          )[0] ?? source
        if (signal.aborted) return
        sendMobileJsonEnvelope(ws, {
          type: 'atom',
          projectionEpoch: atom.projectionEpoch,
          atom,
        })
        lastDeliveredOrdinal = atom.timelineOrdinal
        const frame = atom.payload['frame']
        if (!raw && isRecord(frame)) sendFrame(frame as MobileTimelineFrame)
      }
    }

    let drains = Promise.resolve()
    const drainLiveAtoms = () => {
      drains = drains.then(drain)
      return drains
    }
    const memberRef = timelineIdentity?.memberRef
    const liveMessageFloor = Number.isFinite(fromMessageSeq) ? fromMessageSeq : 0
    const handledMessageIds = new Set<string>()
    const pendingCollaborations = new Map<
      string,
      ProjectedCollaborationFrame & { timer: ReturnType<typeof setTimeout> }
    >()
    let liveMergeQueue = Promise.resolve()

    const queueLiveMerge = (operation: () => void | Promise<void>): Promise<void> => {
      const queued = liveMergeQueue.then(operation)
      liveMergeQueue = queued.catch(() => undefined)
      return queued
    }

    const clearPendingCollaboration = (messageId: string): void => {
      const pending = pendingCollaborations.get(messageId)
      if (pending !== undefined) clearTimeout(pending.timer)
      pendingCollaborations.delete(messageId)
    }

    const admitStandaloneCollaboration = async (projected: ProjectedCollaborationFrame) => {
      if (activeTimelineProjector === undefined || timelineIdentity === undefined) return
      const atoms = await activeTimelineProjector.admitLiveCollaboration(
        timelineIdentity,
        projected.message,
        { expectedProjectionEpoch }
      )
      if (raw && atoms.length > 0) {
        await drainLiveAtoms()
        sendFrame(projected.frame)
      }
    }

    const flushPendingCollaboration = async (messageId: string): Promise<void> => {
      const pending = pendingCollaborations.get(messageId)
      if (pending === undefined || handledMessageIds.has(messageId)) return
      pendingCollaborations.delete(messageId)
      handledMessageIds.add(messageId)
      await admitStandaloneCollaboration(pending)
    }

    const recentLiveCollaborations = async (): Promise<ProjectedCollaborationFrame[]> => {
      if (
        sessionRefValue === undefined ||
        memberRef === undefined ||
        deps.collaborationLedger === undefined ||
        timelineWrkqLedgerIncarnationId === undefined
      ) {
        return []
      }
      const messages: CollaborationMessage[] = []
      let afterMessageSeq = liveMessageFloor
      while (!signal.aborted) {
        const page = await pageTimelineCollaboration(
          deps.collaborationLedger,
          {
            memberRef,
            afterMessageSeq,
            expectedLedgerIncarnationId: timelineWrkqLedgerIncarnationId,
            limit: 500,
          },
          signal
        )
        messages.push(...page.messages)
        afterMessageSeq = page.messages.at(-1)?.messageSeq ?? afterMessageSeq
        if (!page.hasMoreAfter) break
      }
      return messages
        .filter(
          (message) =>
            message.messageSeq > liveMessageFloor && !handledMessageIds.has(message.messageId)
        )
        .map((message) => ({
          message,
          frame: projectCollaborationMessage(message, sessionRefValue, memberRef),
        }))
    }

    const processLiveEvent = async (event: HrcLifecycleEvent): Promise<void> => {
      if (activeTimelineProjector === undefined || timelineIdentity === undefined) return
      const projector = activeTimelineProjector
      const identity = timelineIdentity
      const frame = raw ? projectFrame(event) : projectTimelineEvent(event)
      if (raw || event.eventKind !== 'turn.user_prompt' || frame?.frameKind !== 'user_prompt') {
        await projector.admitLiveHrc(identity, event, undefined, expectedProjectionEpoch)
        if (raw) {
          await drainLiveAtoms()
          sendFrame(frame)
          sendMobileJsonEnvelope(ws, projectEvent(event))
        }
        return
      }

      await queueLiveMerge(async () => {
        const candidatesById = new Map<string, ProjectedCollaborationFrame>()
        for (const pending of pendingCollaborations.values()) {
          candidatesById.set(pending.message.messageId, pending)
        }
        for (const collaboration of await recentLiveCollaborations()) {
          candidatesById.set(collaboration.message.messageId, collaboration)
        }
        const match = closestCollaborationMatch(frame, [...candidatesById.values()])
        if (match === undefined) {
          await projector.admitLiveHrc(identity, event, undefined, expectedProjectionEpoch)
          return
        }
        clearPendingCollaboration(match.message.messageId)
        handledMessageIds.add(match.message.messageId)
        await projector.admitLiveCollaboration(identity, match.message, {
          suppressAtom: true,
          expectedProjectionEpoch,
        })
        await projector.admitLiveHrc(identity, event, match.message, expectedProjectionEpoch)
      })
    }

    const processLiveMessage = async (message: CollaborationMessage): Promise<void> => {
      if (
        sessionRefValue === undefined ||
        memberRef === undefined ||
        !isCollaborationParticipant(message, memberRef)
      )
        return
      await queueLiveMerge(async () => {
        if (handledMessageIds.has(message.messageId)) return
        const frame = projectCollaborationMessage(message, sessionRefValue, memberRef)
        if (raw || frame.frameKind !== 'user_prompt') {
          handledMessageIds.add(message.messageId)
          await admitStandaloneCollaboration({ message, frame })
          return
        }
        const timer = setTimeout(() => {
          void queueLiveMerge(() => flushPendingCollaboration(message.messageId)).catch(
            closeFailedStream
          )
        }, MOBILE_COLLABORATION_MATCH_WINDOW_MS)
        pendingCollaborations.set(message.messageId, { frame, message, timer })
      })
    }

    signal.addEventListener(
      'abort',
      () => {
        for (const pending of pendingCollaborations.values()) clearTimeout(pending.timer)
        pendingCollaborations.clear()
      },
      { once: true }
    )

    // T-17581: the dashboard carries no live state for a seat on another node, so its own
    // timeline tells the phone when a turn starts or ends.
    let deliveredHrcSeq = options.fromSeq ?? 0
    let refreshTimer: ReturnType<typeof setTimeout> | undefined
    let refreshes = Promise.resolve()
    const refreshRemoteSession = (): void => {
      if (readRemoteSession === undefined || refreshTimer !== undefined || signal.aborted) return
      const read = readRemoteSession
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined
        refreshes = refreshes
          .then(async () => {
            if (signal.aborted) return
            const hrcSeq = deliveredHrcSeq
            const session = await read(hrcSeq)
            if (session === undefined || signal.aborted) return
            sendMobileJsonEnvelope(ws, {
              type: 'session_updated',
              generatedAt: new Date().toISOString(),
              hrcSeq,
              session,
            })
          })
          .catch(closeFailedStream)
      }, DASHBOARD_SESSION_REFRESH_COALESCE_MS)
    }
    signal.addEventListener('abort', () => clearTimeout(refreshTimer), { once: true })

    const followReady = Promise.withResolvers<boolean>()
    const pumpEvents = async (): Promise<string | undefined> => {
      if (
        activeTimelineProjector === undefined ||
        timelineIdentity === undefined ||
        timelineHrcLedgerIncarnationId === undefined ||
        timelineContractVersion === undefined
      )
        return
      const lane = splitSessionRef(timelineIdentity.sessionRef)
      const plain = timelineContractVersion === MOBILE_TIMELINE_FALLBACK_CONTRACT_VERSION
      let ready = false
      for await (const streamed of hrcClient.watchBoundedEvents({
        ledgerIncarnationId: timelineHrcLedgerIncarnationId,
        afterSeq: options.fromSeq ?? 0,
        scopeRef: lane.scopeRef,
        laneRef: lane.laneRef.replace(/^lane:/, ''),
        hostSessionId: timelineIdentity.hostSessionId,
        generation: timelineIdentity.generation,
        ...(plain ? {} : { inputPresentation: 'v1' }),
        signal,
      })) {
        if (signal.aborted) break
        const record = streamed as RelayedBoundedEventRecord
        if (record.type === 'home_unreachable') {
          // T-10418 §5.6: the home relay ended; the client reconnects from its cursor.
          sendMobileJsonEnvelope(ws, {
            type: 'error',
            code: 'session_home_unreachable',
            message: `session home ${record.homeNodeId} is unreachable (${record.reason}); reconnect`,
            retryable: true,
          })
          ws.close(1013, 'session home unreachable')
          abortController.abort()
          return
        }
        if (record.type === 'ready') {
          if (
            ready ||
            !Number.isSafeInteger(record.acceptedAfterHrcSeq) ||
            !Number.isSafeInteger(record.replayHeadHrcSeq)
          ) {
            throw new MobileTimelineSourceViewUnavailableError(
              'HRC returned invalid timeline follow readiness'
            )
          }
          if (record.ledgerIncarnationId !== timelineHrcLedgerIncarnationId) {
            throw new MobileTimelineCursorInvalidError(
              'HRC event ledger changed; reopen the timeline'
            )
          }
          const contract = timelineSourceContract(record.inputPresentation)
          if (plain) {
            if (record.inputPresentation !== undefined) {
              throw new MobileTimelineSourceViewUnavailableError(
                'HRC returned input presentation on a plain timeline follow'
              )
            }
          } else {
            if (contract === MOBILE_TIMELINE_FALLBACK_CONTRACT_VERSION) {
              return timelineHrcLedgerIncarnationId
            }
            assertTimelineSourceContract(contract, timelineContractVersion)
          }
          ready = true
          const unsubscribe = activeTimelineProjector.subscribeLive(timelineIdentity, () => {
            void drainLiveAtoms().catch(closeFailedStream)
          })
          signal.addEventListener('abort', unsubscribe, { once: true })
          await drainLiveAtoms()
          // A turn may have ended between the snapshot's run read and its last event.
          refreshRemoteSession()
          followReady.resolve(true)
          continue
        }
        if (record.type === 'ledger_replaced') {
          sendMobileErrorEnvelope(
            ws,
            'cursor_invalid',
            'HRC event ledger incarnation changed; reopen the timeline'
          )
          ws.close(1012, 'timeline epoch replaced')
          abortController.abort()
          return
        }
        if (record.type === 'gap') {
          if (record.ledgerIncarnationId !== timelineHrcLedgerIncarnationId) {
            throw new MobileTimelineCursorInvalidError(
              'HRC event ledger changed; reopen the timeline'
            )
          }
          if (ready && !plain && record.reason === INPUT_PRESENTATION_GAP.reason) {
            return timelineHrcLedgerIncarnationId
          }
          sendMobileErrorEnvelope(
            ws,
            'timeline_reset_required',
            `HRC bounded delivery reported ${record.reason}; reopen the timeline`
          )
          ws.close(1012, 'timeline reset required')
          abortController.abort()
          return
        }
        if (
          !ready ||
          ((plain || timelineContractVersion === MOBILE_TIMELINE_PROJECTION_CONTRACT_VERSION) &&
            record.event.inputPresentation !== undefined)
        ) {
          throw new MobileTimelineSourceViewUnavailableError(
            'HRC sent timeline events outside the bound view'
          )
        }
        if (record.ledgerIncarnationId !== timelineHrcLedgerIncarnationId) {
          throw new MobileTimelineCursorInvalidError(
            'HRC event ledger changed; reopen the timeline'
          )
        }
        await processLiveEvent(record.event)
        deliveredHrcSeq = Math.max(deliveredHrcSeq, record.event.hrcSeq)
        if (TURN_STATE_EVENT.test(record.event.eventKind)) refreshRemoteSession()
      }
      if (signal.aborted) return
      // The HRC stream ended without our abort (e.g. HRC restarted). The message
      // poll would keep the socket open and silent; close it so the client
      // reconnects from its cursor.
      sendMobileJsonEnvelope(ws, {
        type: 'error',
        code: 'timeline_stream_ended',
        message: 'HRC event stream ended; reconnect',
        retryable: true,
      })
      ws.close(1012, 'timeline stream ended')
      abortController.abort()
    }

    const pumpMessages = async (): Promise<void> => {
      if (memberRef === undefined || deps.collaborationLedger === undefined) return
      let afterMessageSeq = Number.isFinite(fromMessageSeq) ? fromMessageSeq : 0
      let expectedLedgerIncarnationId = timelineWrkqLedgerIncarnationId
      const waker = deps.commitWaker
      if (waker === undefined) throw new Error('wrkq commit waker is not configured')
      while (!signal.aborted) {
        const token = await waker.token()
        const page = await pageTimelineCollaboration(
          deps.collaborationLedger,
          {
            memberRef,
            afterMessageSeq,
            ...(expectedLedgerIncarnationId !== undefined ? { expectedLedgerIncarnationId } : {}),
            limit: 500,
          },
          signal
        )
        expectedLedgerIncarnationId = page.ledgerIncarnationId
        for (const message of page.messages) {
          if (signal.aborted) return
          await processLiveMessage(message)
          afterMessageSeq = message.messageSeq
        }
        if (page.hasMoreAfter) continue
        afterMessageSeq = Math.max(afterMessageSeq, page.headMessageSeq)
        await waker.wait(token, { signal })
      }
    }

    try {
      const [fallbackIncarnation] = await Promise.all([
        pumpEvents().finally(() => {
          cycle.abort()
          followReady.resolve(false)
        }),
        followReady.promise.then(async (ready) => {
          if (!ready) return
          try {
            await pumpMessages()
          } catch (error) {
            if (!signal.aborted) throw error
          }
        }),
      ])
      return fallbackIncarnation
    } finally {
      cycle.abort()
      await liveMergeQueue
    }
  }

  try {
    if (kind === 'diagnostics') {
      for await (const event of hrcClient.watch(options)) {
        if (abortController.signal.aborted) break
        sendMobileJsonEnvelope(ws, projectEvent(event))
      }
      return
    }
    if (snapshotTimeline === undefined) return
    await snapshotTimeline()
    if (abortController.signal.aborted) return
    const fallbackIncarnation = await followTimeline()
    if (fallbackIncarnation === undefined || abortController.signal.aborted) return
    await snapshotTimeline(fallbackIncarnation)
    if (!abortController.signal.aborted) await followTimeline()
  } catch (error) {
    closeFailedStream(error)
  }
}
