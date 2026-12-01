import type { HrcRunRecord } from 'hrc-core'
import type { AcpHrcClient } from '../deps.js'
import { json } from '../http.js'
import type {
  MobileImageInputStore,
  MobileInputFailure,
  StoredMobileInput,
} from '../mobile-image-input-store.js'
import { INPUT_UNCERTAIN } from '../mobile-image-input-store.js'
import { isRecord } from '../parsers/body.js'
import type { RouteHandler } from '../routing/route-context.js'

export const INPUT_UNAVAILABLE: MobileInputFailure = {
  status: 503,
  code: 'input_unavailable',
  message: 'Mobile input storage or its local HRC connection is unavailable.',
}

const QUEUE_RETRY_MARGIN_MS = 30_000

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

export function inputError(failure: MobileInputFailure, clientInputId?: string): Response {
  return json(
    {
      ok: false,
      ...(clientInputId === undefined ? {} : { clientInputId }),
      code: failure.code,
      message: failure.message,
      ...(failure.reason === undefined ? {} : { reason: failure.reason }),
    },
    failure.status
  )
}

export async function findMobileTimelineIdentity(
  hrc: AcpHrcClient,
  hostSessionId: string,
  generation: number,
  runId: string
): Promise<{ runId: string; hrcSeq: number } | undefined> {
  let beforeHrcSeq: number | undefined
  let ledgerIncarnationId: string | undefined
  let firstSeq: number | undefined
  try {
    // The original input is the first canonical user event in this broker run.
    while (true) {
      const page = await hrc.tailEvents({
        hostSessionId,
        generation,
        runId,
        eventKind: 'turn.user_prompt',
        limit: 50,
        beforeHrcSeq,
        ledgerIncarnationId,
      })
      for (const event of page.events) {
        if (
          event.hostSessionId === hostSessionId &&
          event.generation === generation &&
          event.runId === runId &&
          event.eventKind === 'turn.user_prompt'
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
  const { outcome, ownerRunId } = record
  if (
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
    ownerRunId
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
