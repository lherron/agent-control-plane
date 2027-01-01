import {
  type HrcFence,
  type HrcLifecycleEvent,
  type HrcRunRecord,
  type HrcSubmissionResponse,
  splitSessionRef,
} from 'hrc-core'
import type { AcpHrcClient } from '../deps.js'
import { isRecoveredPrompt } from '../hrc-evidence-origin.js'
import { json } from '../http.js'
import type {
  MobileImageInputStore,
  MobileInputFailure,
  StoredMobileInput,
} from '../mobile-image-input-store.js'
import { INPUT_UNCERTAIN } from '../mobile-image-input-store.js'
import { isRecord } from '../parsers/body.js'
import type { RouteHandler } from '../routing/route-context.js'
import { projectTimelineEvent } from './mobile-timeline.js'

export const INPUT_UNAVAILABLE: MobileInputFailure = {
  status: 503,
  code: 'input_unavailable',
  message: 'Mobile input storage or its local HRC connection is unavailable.',
}

export const INVALID_INPUT: MobileInputFailure = {
  status: 400,
  code: 'invalid_input',
  message: 'Invalid text, enter flag, or image attachment references.',
}
export const INVALID_IMAGE_FENCE: MobileInputFailure = {
  status: 400,
  code: 'invalid_fence',
  message: 'Image input requires an exact host session and generation fence.',
}
export const STALE_CONTEXT: MobileInputFailure = {
  status: 409,
  code: 'stale_context',
  message: 'The host session or generation fence is stale.',
}
export const INPUT_CONFLICT: MobileInputFailure = {
  status: 409,
  code: 'input_conflict',
  message: 'Input ID was used for a different request.',
}

const QUEUE_RETRY_MARGIN_MS = 30_000
// The home keeps a key for at least 14 days after its runtime last changed.
const REMOTE_RETRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

export function mobileInputKey(host: string, clientInputId: string): string {
  return `mobile-input:${host}:${clientInputId}`
}

/** The home may have forgotten this key, so the same input could now be delivered twice. */
export function remoteRetryExpired(record: StoredMobileInput): boolean {
  return (
    record.remote !== undefined &&
    Date.now() > record.remote.firstAttemptAt + REMOTE_RETRY_WINDOW_MS
  )
}

function withRemoteFinality(record: StoredMobileInput): StoredMobileInput['outcome'] {
  return record.outcome.state === 'uncertain' && remoteRetryExpired(record)
    ? { ...record.outcome, final: true }
    : record.outcome
}

export function mobileQueueKey(host: string, clientInputId: string): string {
  return `mobile-desktop:${host}:${clientInputId}`
}

export function queueUncertainOutcome(
  outcome: StoredMobileInput['outcome'],
  attemptEndedAt: number
): StoredMobileInput['outcome'] {
  return {
    ...outcome,
    state: 'uncertain',
    code: INPUT_UNCERTAIN.code,
    message: 'Check the exact input outcome before resending.',
    final: false,
    recheckAfter: new Date(attemptEndedAt + QUEUE_RETRY_MARGIN_MS).toISOString(),
  }
}

async function hasQueueRejection(
  hrc: AcpHrcClient,
  hostSessionId: string,
  generation: number,
  run: HrcRunRecord
): Promise<boolean> {
  const { runId, runtimeId, brokerSubmissionId } = run
  const { events } = await hrc.tailEvents({
    hostSessionId,
    generation,
    runId,
    eventKind: 'submission.admission',
    limit: 20,
  })
  const rejected = events.some((event) => {
    if (
      event.hostSessionId !== hostSessionId ||
      event.generation !== generation ||
      event.runId !== runId ||
      !isRecord(event.payload)
    )
      return false
    return (
      event.eventKind === 'submission.admission' &&
      event.payload['door'] === 'turns' &&
      event.payload['outcome'] === 'routed' &&
      event.payload['routeOutcome'] === 'rejected_unlanded'
    )
  })
  if (rejected) return true
  if (runtimeId === undefined || brokerSubmissionId === undefined) return false
  const event = await hrc.queryBrokerEvents?.({
    op: 'disposition',
    runtimeId,
    submissionId: brokerSubmissionId,
  })
  return (
    event?.result?.op === 'disposition' &&
    (event.result.type === 'submission.rejected' || event.result.type === 'submission.withdrawn')
  )
}

export async function reconcileMobileQueueInput(
  store: MobileImageInputStore,
  record: StoredMobileInput,
  hostSessionId: string,
  hrc?: AcpHrcClient
): Promise<StoredMobileInput> {
  const { queue, outcome } = record
  const { generation, state, clientInputId } = outcome
  if (
    generation === null ||
    queue?.processId === undefined ||
    state === 'recording' ||
    state === 'accepted' ||
    state === 'not_admitted' ||
    state === 'refused' ||
    record.status === null ||
    (state === 'uncertain' && outcome.final === true)
  )
    return record

  const endedAt = queue.attemptEndedAt
  const inMargin =
    state === 'uncertain' &&
    queue.processId === store.processId &&
    endedAt !== undefined &&
    Date.now() < endedAt + QUEUE_RETRY_MARGIN_MS
  const { final, recheckAfter, code, message, ...base } = outcome
  const uncertain = (runId = record.ownerRunId) =>
    state === 'queued'
      ? record
      : store.storeQueueOutcome(
          record,
          {
            ...base,
            state: 'uncertain',
            final: true,
            code: INPUT_UNCERTAIN.code,
            message: INPUT_UNCERTAIN.message,
          },
          INPUT_UNCERTAIN.status,
          queue,
          runId
        )
  try {
    if (hrc?.readMobileQueueRun === undefined) return inMargin ? record : uncertain()
    const run = await hrc.readMobileQueueRun(
      hostSessionId,
      generation,
      mobileQueueKey(hostSessionId, clientInputId),
      record.ownerRunId ?? undefined
    )
    if (inMargin) return record
    if (run === undefined) {
      if (record.ownerRunId !== null || state === 'queued') return uncertain()
      return store.storeQueueOutcome(
        record,
        {
          ...base,
          state: 'not_admitted',
          code: 'input_not_admitted',
          message: 'The owner had no run for this input. The original refusal reason is unknown.',
        },
        409
      )
    }
    if (record.ownerRunId !== null && record.ownerRunId !== run.runId) return uncertain()
    if (run.startedAt !== undefined && run.startedAt !== null) {
      const identity = await findMobileTimelineIdentity(hrc, hostSessionId, generation, run.runId)
      if (identity === undefined) {
        if (state === 'queued') return record
        return store.storeQueueOutcome(
          record,
          { ...base, state: 'delivering' },
          202,
          queue,
          run.runId
        )
      }
      return store.storeQueueOutcome(
        record,
        {
          ...base,
          state: 'accepted',
          acceptedAt: run.startedAt,
          timelineIdentity: identity,
        },
        200,
        queue,
        run.runId
      )
    }
    if (run.completedAt != null || run.status === 'failed') {
      if (!(await hasQueueRejection(hrc, hostSessionId, generation, run))) {
        return uncertain(run.runId)
      }
      return store.storeQueueOutcome(
        record,
        {
          ...base,
          state: 'refused',
          code: run.errorCode ?? 'input_refused',
          message: run.errorMessage ?? 'The desktop broker refused this input.',
        },
        422,
        queue,
        run.runId
      )
    }
    if (run.status === 'accepted' && run.brokerSubmissionId) {
      return store.storeQueueOutcome(
        record,
        {
          ...base,
          state: 'queued',
          queuedAt: outcome.queuedAt ?? run.acceptedAt ?? new Date().toISOString(),
        },
        202,
        queue,
        run.runId
      )
    }
    if (state === 'queued') return record
    return store.storeQueueOutcome(record, { ...base, state: 'delivering' }, 202, queue, run.runId)
  } catch {
    return inMargin ? record : uncertain()
  }
}

export function inputError(
  failure: MobileInputFailure & { final?: boolean },
  clientInputId?: string
): Response {
  return json(
    {
      ok: false,
      ...(clientInputId === undefined ? {} : { clientInputId }),
      code: failure.code,
      message: failure.message,
      ...(failure.reason === undefined ? {} : { reason: failure.reason }),
      ...(failure.final === true ? { final: true } : {}),
    },
    failure.status
  )
}

export function malformedMobileText(): Response {
  return json(
    {
      error: {
        code: 'malformed_request',
        message: 'text must be a non-empty string',
        details: { field: 'text' },
      },
    },
    400
  )
}

export function canonicalRequest(body: Record<string, unknown>): string {
  return JSON.stringify(body, (_key: string, value: unknown) =>
    isRecord(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value
  )
}

export function savedInputResponse(record: StoredMobileInput): Response {
  const { status } = record
  const outcome = withRemoteFinality(record)
  const { clientInputId, state, acceptedAt } = outcome
  if (state === 'recording' || state === 'delivering') {
    return json({ ok: false, clientInputId, state }, 202)
  }
  if (state === 'queued') {
    return json({ ok: true, clientInputId, state, queuedAt: outcome.queuedAt }, 202)
  }
  if (state === 'accepted') return json({ ok: true, clientInputId, acceptedAt })
  if (outcome.code === 'malformed_request') return malformedMobileText()
  return inputError(
    {
      status: status ?? INPUT_UNCERTAIN.status,
      code: outcome.code ?? INPUT_UNCERTAIN.code,
      message: outcome.message ?? INPUT_UNCERTAIN.message,
      ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
      ...(outcome.final === true ? { final: true } : {}),
    },
    clientInputId
  )
}

export function exactInputFence(rawFence: unknown): HrcFence | undefined {
  if (!isRecord(rawFence)) return undefined
  const expectedHostSessionId = rawFence['expectedHostSessionId']
  const expectedGeneration = rawFence['expectedGeneration']
  if (
    typeof expectedHostSessionId !== 'string' ||
    expectedHostSessionId.length === 0 ||
    typeof expectedGeneration !== 'number' ||
    !Number.isSafeInteger(expectedGeneration) ||
    expectedGeneration < 0 ||
    (rawFence['followLatest'] !== undefined && rawFence['followLatest'] !== false)
  ) {
    return undefined
  }
  return { expectedHostSessionId, expectedGeneration }
}

/** What a steer reply means for the input that asked for it. */
export function steerReceipt(
  reply: HrcSubmissionResponse,
  hostSessionId: string,
  generation: number
): { runId?: string } | (MobileInputFailure & { final?: boolean }) {
  const disposition = reply.disposition
  const type = disposition?.type
  const reason =
    reply.reason ??
    (disposition?.type === 'rejected'
      ? disposition.reason
      : type === 'expired' || type === 'cancelled'
        ? type
        : undefined)
  // The broker went away before it confirmed, so the text may have landed. The
  // receipt is recorded, so asking again gives the same answer.
  if (disposition?.type === 'lost') {
    return { ...INPUT_UNCERTAIN, reason: disposition.reason, final: true }
  }
  if (
    reply.admission === 'rejected' ||
    type === 'rejected' ||
    type === 'expired' ||
    type === 'cancelled'
  ) {
    return {
      status: 422,
      code: 'input_refused',
      message: reason ?? 'HRC refused this input.',
      ...(reason === undefined ? {} : { reason }),
    }
  }
  if (reply.admission !== 'admitted') return INPUT_UNCERTAIN
  // The fence pre-check can race with rotation. The receipt still acknowledges
  // delivery, but a successor's run cannot identify a frame on the requested host.
  if (
    'runId' in reply &&
    reply.hostSessionId === hostSessionId &&
    reply.generation === generation &&
    typeof reply.runId === 'string'
  ) {
    return { runId: reply.runId }
  }
  return {}
}

/**
 * The rows that can show a start's first message. HRC marks a `startup` row for
 * some launches, and the timeline then shows the message there and hides the
 * harness's own prompt row, which comes later.
 */
function startSelection(startedSessionRef: string) {
  const { scopeRef, laneRef } = splitSessionRef(startedSessionRef)
  return {
    scopeRef,
    laneRef: laneRef.replace(/^lane:/, ''),
    eventKind: ['turn.user_prompt', 'broker.submission.milestone'],
    inputPresentation: 'v1' as const,
  }
}

/** Whether the timeline shows a prompt at this row, under this row's own number. */
function showsPrompt(event: HrcLifecycleEvent): boolean {
  const frame = projectTimelineEvent(event)
  return (
    frame?.frameKind === 'user_prompt' &&
    frame.sourceEvents.some(
      (source) => source.eventKind === 'turn.user_prompt' && source.hrcSeq === event.hrcSeq
    )
  )
}

export async function findMobileTimelineIdentity(
  hrc: AcpHrcClient,
  hostSessionId: string,
  generation: number,
  runId: string,
  startedSessionRef?: string
): Promise<{ runId: string; hrcSeq: number } | undefined> {
  let beforeHrcSeq: number | undefined
  let ledgerIncarnationId: string | undefined
  let firstSeq: number | undefined
  try {
    // The original input is the first canonical user event in this broker run.
    const start = startedSessionRef === undefined ? undefined : startSelection(startedSessionRef)
    while (true) {
      const page = await hrc.tailEvents({
        hostSessionId,
        generation,
        runId,
        ...(start ?? { eventKind: 'turn.user_prompt' }),
        limit: 50,
        beforeHrcSeq,
        ledgerIncarnationId,
      })
      // The timeline then reads this generation without presentation.
      if (page.inputPresentation?.coverage === 'partial') {
        return await findMobileTimelineIdentity(hrc, hostSessionId, generation, runId)
      }
      for (const event of page.events) {
        if (
          event.hostSessionId === hostSessionId &&
          event.generation === generation &&
          event.runId === runId &&
          (start === undefined
            ? event.eventKind === 'turn.user_prompt' && !isRecoveredPrompt(event)
            : showsPrompt(event))
        ) {
          firstSeq = Math.min(firstSeq ?? event.hrcSeq, event.hrcSeq)
        }
      }
      if (!page.truncated) return firstSeq === undefined ? undefined : { runId, hrcSeq: firstSeq }
      const oldest = page.events[0]?.hrcSeq
      if (oldest === undefined || (beforeHrcSeq !== undefined && oldest >= beforeHrcSeq)) {
        return undefined
      }
      beforeHrcSeq = oldest
      ledgerIncarnationId = page.ledgerIncarnationId
    }
  } catch {
    // The acceptance receipt remains valid. A read can retry joining its canonical frame.
    return undefined
  }
}

async function readOutcome(
  store: MobileImageInputStore,
  record: StoredMobileInput,
  hostSessionId: string,
  hrc?: AcpHrcClient
) {
  if (record.queue !== undefined) {
    return (await reconcileMobileQueueInput(store, record, hostSessionId, hrc)).outcome
  }
  const { ownerRunId } = record
  const outcome = withRemoteFinality(record)
  if (
    record.remote !== undefined ||
    outcome.state !== 'accepted' ||
    outcome.timelineIdentity !== undefined ||
    hrc === undefined ||
    ownerRunId === null ||
    outcome.generation === null
  ) {
    return outcome
  }
  const identity = await findMobileTimelineIdentity(
    hrc,
    hostSessionId,
    outcome.generation,
    ownerRunId,
    record.startedSessionRef
  )
  if (identity === undefined) return outcome
  store.saveTimelineIdentity(record.id, identity)
  return { ...outcome, timelineIdentity: identity }
}

export const handleMobileInputLookup: RouteHandler = async ({ deps, params }) => {
  const store = deps.mobileImageInputStore
  if (store === undefined) return inputError(INPUT_UNAVAILABLE)
  const host = params['hostSessionId'] ?? ''
  const clientInputId = params['clientInputId'] ?? ''
  try {
    const record = store.lookup(host, clientInputId)
    if (record === undefined) {
      return inputError(
        { status: 404, code: 'input_not_found', message: 'Input not found.' },
        clientInputId
      )
    }
    return json(await readOutcome(store, record, host, deps.hrcClient))
  } catch {
    return inputError(INPUT_UNAVAILABLE)
  }
}

function cursorBefore(
  cursor: string | null,
  host: string,
  imagesOnly: boolean
): number | undefined {
  if (cursor === null) return Number.MAX_SAFE_INTEGER
  if (!/^[A-Za-z0-9_-]{1,1024}$/.test(cursor)) return undefined
  try {
    const decoded: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (!isRecord(decoded) || decoded['host'] !== host || decoded['imagesOnly'] !== imagesOnly)
      return undefined
    const id = decoded['before']
    if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) return id
  } catch {
    return undefined
  }
}

export const handleMobileInputList: RouteHandler = async ({ deps, params, url }) => {
  const store = deps.mobileImageInputStore
  if (store === undefined) return inputError(INPUT_UNAVAILABLE)
  const host = params['hostSessionId'] ?? ''
  const filter = url.searchParams.get('attachments')
  const imagesOnly = filter === 'only'
  const before = cursorBefore(url.searchParams.get('cursor'), host, imagesOnly)
  const limit = Number(url.searchParams.get('limit') ?? '50')
  if (
    before === undefined ||
    (filter !== null && !imagesOnly) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100
  ) {
    return inputError({
      status: 400,
      code: 'invalid_page',
      message: 'Invalid limit, cursor or attachment filter.',
    })
  }
  try {
    const records = store.list(host, before, limit + 1, imagesOnly)
    const page = records.slice(0, limit)
    const last = page.at(-1)
    const nextCursor =
      records.length > limit && last !== undefined
        ? Buffer.from(JSON.stringify({ host, imagesOnly, before: last.id })).toString('base64url')
        : null
    const inputs = []
    for (const record of page) inputs.push(await readOutcome(store, record, host, deps.hrcClient))
    return json({ inputs, nextCursor })
  } catch {
    return inputError(INPUT_UNAVAILABLE)
  }
}
