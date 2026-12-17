/** Opening a thread's seat for Lance: desktop open, mobile navigable open, Vesta companion open, proposal steer. */
import { createHash } from 'node:crypto'
import type { Receipt, Refusal, SendTarget } from '@praesidium/c2-core'
import type { WorkClient } from '@wrkq/client'
import { writeLogLine } from 'acp-core'
import type { AcpHrcClient } from '../deps.js'
import { C2_DEFAULTS } from './config.js'
import { boundedHrcCall, inputRefusal } from './hrc-call.js'
import {
  type SeatBinding,
  bindVestaCompanion,
  hasDedicatedThreadBinding,
  readSeatRecord,
  requireFixtureMark,
  resolveThreadVestaScope,
  seatRecord,
} from './thread-bindings.js'
import type { ThreadContext } from './thread-context.js'
import { type ThreadRuntimeIdentity, dedicatedThreadId, sameThreadRuntime } from './thread-hrc.js'
import { type ThreadSession, projectThreadSeats, rankedThreadSeats } from './thread-projection.js'
import {
  LANCE,
  type Thread,
  ThreadRequestError,
  knownRefusal,
  readThread,
  reason,
} from './thread-records.js'
import { liveSession, openBoundSeat, openOwnSeat } from './thread-seat-start.js'
import { coalesceOpen, sequenceThread } from './thread-sequence.js'

const OPEN_REPLAY_MS = 2 * 60 * 1000
type OpenResult =
  | {
      ok: true
      outcome: 'already_running' | 'resumed' | 'started'
      threadId: string
      seatScopeRef: string
      session: ThreadSession
      replayed?: true
    }
  | {
      ok: false
      outcome: 'seat_refused' | 'start_failed' | 'unknown_outcome'
      reason: string
      threadId: string
      seatScopeRef?: string
    }
type VestaOpenJournal = OpenResult | { initialKey: string; initialId?: string | undefined }
type Opened = Awaited<ReturnType<typeof openOwnSeat>>

function openRefusal(
  id: string,
  reason: string,
  outcome: 'seat_refused' | 'start_failed' | 'unknown_outcome' = 'seat_refused',
  scope?: string
): OpenResult {
  return { ok: false, outcome, reason, threadId: id, ...(scope ? { seatScopeRef: scope } : {}) }
}
/** A failed seat open as a navigable refusal; a refused work write still opens. */
function openedRefusal(id: string, opened: Opened, why: string, scope: string): OpenResult | null {
  if (opened.ok || opened.outcome === 'work_refused') return null
  const outcome =
    opened.outcome === 'start_failed' || opened.outcome === 'unknown_outcome'
      ? opened.outcome
      : 'seat_refused'
  return openRefusal(id, why, outcome, scope)
}
function openedOutcome(opened: Opened) {
  return opened.outcome === 'already_running' || opened.outcome === 'resumed'
    ? opened.outcome
    : 'started'
}

/** Desktop open of the thread's own seat. */
export async function openThread(ctx: ThreadContext, selector: string, requestId: string) {
  const work = await ctx.client()
  const { id } = await readThread(work, selector)
  return coalesceOpen(ctx.hrc ?? work, id, () =>
    sequenceThread(ctx.hrc ?? work, id, () => openOwnSeat(ctx, id, requestId))
  )
}

/** Mobile open: the own seat or a running bookmark, journaled for replay by request id. */
export function openMobileThread(ctx: ThreadContext, id: string, requestId: string) {
  const key = `mobile-open:${requestId}:${id}`
  const owner = ctx.deps.interfaceStore ?? ctx.deps
  return coalesceOpen(owner, key, async () => {
    const work = await ctx.client()
    const thread = await readThread(work, id)
    return sequenceThread(ctx.hrc ?? work, thread.id, () =>
      openNavigable(ctx, thread.id, requestId)
    )
  })
}

async function openNavigable(
  ctx: ThreadContext,
  id: string,
  requestId: string
): Promise<OpenResult> {
  const journal = ctx.deps.interfaceStore?.c2ThreadRequests
  if (!journal) throw new Error('thread_open_journal_unavailable')
  const work = await ctx.client()
  const thread = await readThread(work, id)
  await requireFixtureMark(work, thread)
  if (!journal.reserve(requestId, id, Date.now())) {
    const recorded = journal.get(requestId)
    if (recorded?.thread_id !== id) throw new ThreadRequestError('request_id_conflict', 409)
    const result = recorded.session_json
      ? (JSON.parse(recorded.session_json) as OpenResult)
      : undefined
    if (result && !result.ok && result.outcome !== 'unknown_outcome') return result
    if (thread.state !== 'open') return openRefusal(id, 'thread_closed')

    if (result?.ok) {
      if (Date.now() - recorded.recorded_at >= OPEN_REPLAY_MS)
        return openRefusal(id, 'session_changed')
      const current = await liveSession(ctx, result.seatScopeRef)
      if (
        current?.hostSessionId !== result.session.hostSessionId ||
        current.generation !== result.session.generation ||
        current.runtimeId !== result.session.runtimeId
      )
        return openRefusal(id, 'session_changed')
      if (dedicatedThreadId(result.seatScopeRef) !== id) {
        const binding = await ctx.host().getSessionWork?.(result.seatScopeRef)
        if (binding?.work.kind !== 'workstream' || binding.work.workstreamId !== id)
          return openRefusal(id, 'session_changed')
      }
      return { ...result, replayed: true }
    }

    // Reconcile an interrupted Open by reading only. A reserved key never
    // authorizes another resume or initial prompt.
    const scope = await seatRecord(work, id)
    const session = scope ? await liveSession(ctx, scope) : undefined
    if (!session) return result ?? openRefusal(id, 'open_outcome_unconfirmed', 'unknown_outcome')
    const observed = {
      ok: true,
      outcome: 'already_running',
      threadId: id,
      seatScopeRef: session.scopeRef,
      session,
    } satisfies OpenResult
    journal.finish(requestId, Date.now(), JSON.stringify(observed))
    return { ...observed, replayed: true }
  }

  async function attempt(): Promise<OpenResult> {
    if (thread.state !== 'open') return openRefusal(id, 'thread_closed')
    const scope = await seatRecord(work, id)
    if (!scope) {
      if (!/^W-\d+$/.test(id)) return openRefusal(id, 'no_openable_seat')
      const bookmarks = rankedThreadSeats(
        await projectThreadSeats(ctx.host(), new Set(), new Set([id]), Date.now())
      )
      const bookmark = bookmarks.find((seat) => seat.session)
      if (!bookmark?.session)
        return openRefusal(id, bookmarks.length ? 'bookmark_not_running' : 'no_openable_seat')
      return {
        ok: true,
        outcome: 'already_running',
        threadId: id,
        seatScopeRef: bookmark.scopeRef,
        session: bookmark.session,
      }
    }
    const submitKey = createHash('sha256').update(`mobile-thread-open:${requestId}`).digest('hex')
    const opened = await openOwnSeat(ctx, id, submitKey)
    const refused = openedRefusal(
      id,
      opened,
      'reason' in opened && typeof opened.reason === 'string' ? opened.reason : opened.outcome,
      scope
    )
    if (refused) return refused
    const session = await liveSession(ctx, scope)
    if (!session) return openRefusal(id, 'session_not_ready', 'unknown_outcome', scope)
    return { ok: true, outcome: openedOutcome(opened), threadId: id, seatScopeRef: scope, session }
  }

  const result = await attempt().catch((error: unknown) =>
    openRefusal(
      id,
      knownRefusal(error) ? reason(error) : 'open_outcome_unconfirmed',
      knownRefusal(error) ? 'seat_refused' : 'unknown_outcome'
    )
  )
  journal.finish(requestId, Date.now(), JSON.stringify(result))
  return result
}

/** Mobile open of the thread's Vesta seat: its working seat if Vesta owns it, else a companion. */
export async function openVestaThread(ctx: ThreadContext, id: string, requestId: string) {
  if (!/^W-\d+$/.test(id)) throw new ThreadRequestError('not_a_workstream_id')
  const work = await ctx.client()
  const thread = await readThread(work, id)
  if (thread.id !== id) throw new ThreadRequestError('not_a_workstream_id')
  await requireFixtureMark(work, thread)
  return sequenceThread(ctx.hrc ?? work, id, () => openVestaNavigable(ctx, work, id, requestId))
}

async function vestaInitialSession(ctx: ThreadContext, scope: string, initialKey: string) {
  const runs = await ctx.host().listRuns({ scopeRef: scope, laneRef: 'main', generation: 1 })
  const run = runs.find((run) => run.dispatchIdempotencyKey === initialKey)
  const session = run?.runtimeId ? await liveSession(ctx, scope) : undefined
  return run && session && sameThreadRuntime(run, session) ? session : undefined
}

async function openVestaNavigable(
  ctx: ThreadContext,
  work: WorkClient,
  id: string,
  requestId: string
): Promise<OpenResult> {
  const thread = await readThread(work, id)
  await requireFixtureMark(work, thread)
  if (thread.state !== 'open') return openRefusal(id, 'thread_closed')

  const journal = ctx.deps.interfaceStore?.c2ThreadRequests
  if (!journal) throw new Error('thread_open_journal_unavailable')
  const key = `vesta-open:${requestId}`
  const scope = await resolveThreadVestaScope(work, id)
  const unknown = openRefusal(id, 'open_outcome_unconfirmed', 'unknown_outcome', scope)
  const save = (entry: VestaOpenJournal) => journal.finish(key, Date.now(), JSON.stringify(entry))
  if (!journal.reserve(key, id, Date.now())) {
    const recorded = journal.get(key)
    if (recorded?.thread_id !== id) throw new ThreadRequestError('request_id_conflict', 409)
    if (!recorded.session_json) return unknown
    const entry = JSON.parse(recorded.session_json) as VestaOpenJournal
    if ('initialKey' in entry) {
      if (!(await hasDedicatedThreadBinding(work, id, scope).catch(() => false))) return unknown
      const session = await vestaInitialSession(ctx, scope, entry.initialKey).catch(() => undefined)
      if (!session) return unknown
      const result = {
        ok: true,
        outcome: 'started',
        threadId: id,
        seatScopeRef: scope,
        session,
      } as const
      if (entry.initialId) journal.admitInitialStart(entry.initialId)
      save(result)
      return { ...result, replayed: true }
    }
    if (!entry.ok) return entry
    const current = await liveSession(ctx, scope).catch(() => null)
    if (current === null) return unknown
    const bound = await hasDedicatedThreadBinding(work, id, scope).catch(() => null)
    if (bound === null) return unknown
    if (
      entry.seatScopeRef !== scope ||
      !current ||
      !sameThreadRuntime(entry.session, current) ||
      !bound
    )
      return openRefusal(id, 'session_changed', 'seat_refused', scope)
    return { ...entry, replayed: true }
  }

  let result: OpenResult
  try {
    const working = await readSeatRecord(work, id)
    let binding: SeatBinding
    if (working?.scope === scope) binding = working
    else {
      await bindVestaCompanion(work, id, scope)
      binding = { scope, companion: true, mobileInitial: true, coverageFromOwner: false }
    }
    let initialKey: string | undefined
    let identity: ThreadRuntimeIdentity | undefined
    const submitKey = createHash('sha256').update(key).digest('hex')
    const opened = await openBoundSeat(ctx, thread, binding, submitKey, {
      evidence: {
        initial(key, initialId) {
          save({ initialKey: key, initialId })
          initialKey = key
        },
        rejected(why) {
          save(openRefusal(id, why, 'start_failed', scope))
        },
        runtime(value) {
          identity = value
        },
      },
    })
    const refused = openedRefusal(
      id,
      opened,
      String(('reason' in opened && opened.reason) || opened.outcome),
      scope
    )
    if (refused) result = refused
    else {
      const session = await (initialKey
        ? vestaInitialSession(ctx, scope, initialKey)
        : identity
          ? liveSession(ctx, scope)
          : undefined
      )?.catch(() => undefined)
      if (!session || (identity && !sameThreadRuntime(identity, session))) return unknown
      result = {
        ok: true,
        outcome: openedOutcome(opened),
        threadId: id,
        seatScopeRef: scope,
        session,
      }
    }
  } catch (error) {
    result =
      knownRefusal(error) || error instanceof ThreadRequestError
        ? openRefusal(
            id,
            error instanceof ThreadRequestError ? error.message : reason(error),
            'seat_refused',
            scope
          )
        : unknown
  }
  if (result.ok || result.outcome !== 'unknown_outcome') save(result)
  return result
}

type VestaWake = { ok: true; runId: string } | { ok: false; reason: string }
type VestaWakeResult = VestaWake & { replayed?: true }

const unconfirmedVestaWake = { ok: false, reason: 'vesta_wake_unconfirmed' } as const

export const pendingVestaWake = { status: 'pending', ok: false, reason: 'pending' } as const

export function deferVestaWake(
  data: {
    threadId: string
    requestId: string
    operation: 'thought' | 'thought-edit' | 'close'
    commentId?: string
  },
  wake: () => Promise<VestaWakeResult>
) {
  // Let the request handler return its committed response before touching HRC.
  setImmediate(async () => {
    const startedAt = performance.now()
    const result: VestaWakeResult = await Promise.resolve()
      .then(wake)
      .catch(() => unconfirmedVestaWake)
    const outcome = result.replayed
      ? 'replayed'
      : result.ok
        ? 'admitted'
        : result.reason === unconfirmedVestaWake.reason
          ? 'unconfirmed'
          : 'refused'
    writeLogLine(
      {
        level: result.ok ? 'info' : 'warn',
        component: 'acp-c2',
        event: 'thread.vesta_wake',
        data: {
          ...data,
          durationMs: Math.round(performance.now() - startedAt),
          outcome,
          ...(result.ok
            ? { runId: result.runId }
            : {
                reason: /^[a-zA-Z0-9_]+$/.test(result.reason)
                  ? result.reason
                  : 'vesta_wake_refused',
              }),
        },
      },
      'stdout'
    )
  })
}

/** Reserve before touching HRC, and replay the reported admission across process restarts. */
async function wakeVestaOnce(
  ctx: ThreadContext,
  id: string,
  key: string,
  admit: (submitKey: string) => Promise<VestaWake>
): Promise<VestaWakeResult> {
  const journal = ctx.deps.interfaceStore?.c2ThreadRequests
  if (!journal) return { ok: false, reason: 'vesta_wake_journal_unavailable' }
  try {
    if (!journal.reserve(key, id, Date.now())) {
      const saved = journal.get(key)?.session_json
      return saved ? { ...(JSON.parse(saved) as VestaWake), replayed: true } : unconfirmedVestaWake
    }
    const wake = await admit(createHash('sha256').update(key).digest('hex')).catch(
      (error: unknown): VestaWake =>
        error instanceof ThreadRequestError
          ? { ok: false, reason: error.message }
          : knownRefusal(error)
            ? { ok: false, reason: reason(error) }
            : unconfirmedVestaWake
    )
    journal.finish(key, Date.now(), JSON.stringify(wake))
    return wake
  } catch {
    return unconfirmedVestaWake
  }
}

async function steerVesta(
  ctx: ThreadContext,
  session: ThreadSession,
  text: string,
  submitKey: string
): Promise<VestaWake> {
  const receipt = await steerC2Admission(
    ctx.host(),
    session,
    text,
    LANCE,
    submitKey,
    async () => session.nodeId,
    C2_DEFAULTS.literalInputTimeoutMs
  )
  if ('code' in receipt) {
    const { detail } = receipt
    const why = detail && typeof detail === 'object' && 'reason' in detail && detail.reason
    return { ok: false, reason: typeof why === 'string' ? why : receipt.code }
  }
  return receipt.runId ? { ok: true, runId: receipt.runId } : unconfirmedVestaWake
}

/** A committed mobile thought admits one steer to the exact thread Vesta seat. */
export async function wakeVestaForThought(
  ctx: ThreadContext,
  work: WorkClient,
  id: string,
  requestId: string,
  comment: { id: string; body: string; refs: { id: string }[] }
): Promise<VestaWakeResult> {
  return steerThought(
    ctx,
    work,
    id,
    `vesta-thought:${id}:${requestId}`,
    `[c2] Lance added a thought to ${id} (${comment.id}): ${comment.body}`,
    comment.refs.map((ref) => ref.id)
  )
}

/** A committed edit admits one steer that says what changed. */
export async function wakeVestaForThoughtEdit(
  ctx: ThreadContext,
  work: WorkClient,
  id: string,
  requestId: string,
  { text, images }: { text: string; images: string[] }
): Promise<VestaWakeResult> {
  return steerThought(ctx, work, id, `vesta-thought-edit:${id}:${requestId}`, text, images)
}

function steerThought(
  ctx: ThreadContext,
  work: WorkClient,
  id: string,
  key: string,
  text: string,
  images: string[]
): Promise<VestaWakeResult> {
  const attachments = images.length
    ? `\nImage attachments (fetch with prae task attachment get <id> --output-file <path>): ${images.join(', ')}`
    : ''
  return sequenceThread(ctx.hrc ?? work, id, () =>
    wakeVestaOnce(ctx, id, key, async (submitKey) => {
      const opened = await openVestaNavigable(ctx, work, id, key)
      if (!opened.ok) return { ok: false, reason: opened.reason }
      return steerVesta(ctx, opened.session, `${text}${attachments}`, submitKey)
    })
  )
}

/** Called inside the close sequence, after wrkq commits the closed state. */
export function wakeVestaForClose(
  ctx: ThreadContext,
  work: WorkClient,
  committed: Thread,
  requestId: string,
  surface: 'desktop' | 'mobile',
  currentClose: () => Promise<boolean>
): Promise<VestaWakeResult> {
  const { id } = committed
  const key = `vesta-close:${id}:${requestId}`
  return wakeVestaOnce(ctx, id, key, async (submitKey) => {
    await requireFixtureMark(work, committed)
    const scope = await resolveThreadVestaScope(work, id)
    const working = await readSeatRecord(work, id)
    if (!(await currentClose())) return { ok: false, reason: 'close_state_changed' }
    const binding: SeatBinding =
      working?.scope === scope
        ? working
        : { scope, companion: true, mobileInitial: true, coverageFromOwner: false }
    if (binding.companion) await bindVestaCompanion(work, id, scope)

    const text = `[c2] Lance completed ${id} from ${surface}; outcome: ${committed.outcome || 'none'}. Document the closure: record what came of the thread, what was spawned and what is still open as a thread comment. Do not reopen it or close it again.`
    const opened = await openBoundSeat(ctx, committed, binding, submitKey, { firstPrompt: text })
    const firstRun = 'receipt' in opened ? opened.receipt : undefined
    if (
      (opened.ok || opened.outcome === 'work_refused') &&
      firstRun &&
      'runId' in firstRun &&
      firstRun.runId
    )
      return { ok: true, runId: firstRun.runId }
    if (!opened.ok)
      return { ok: false, reason: String(('reason' in opened && opened.reason) || opened.outcome) }
    if (opened.outcome !== 'already_running' && opened.outcome !== 'resumed')
      return unconfirmedVestaWake
    const session = await liveSession(ctx, scope)
    return session ? steerVesta(ctx, session, text, submitKey) : unconfirmedVestaWake
  })
}

/** Steer an accepted proposal into the thread's own seat, opening it first. */
export async function steerProposal(
  ctx: ThreadContext,
  id: string,
  scope: string,
  requestId: string,
  text: string,
  timeoutMs: number = C2_DEFAULTS.literalInputTimeoutMs
) {
  const work = await ctx.client()
  const current = await readThread(work, id)
  if (current.state !== 'open' || (await seatRecord(work, id)) !== scope)
    return { code: 'not_submitted', detail: { reason: 'thread_binding_changed' } } as const
  const opened = await sequenceThread(ctx.host(), id, () => openOwnSeat(ctx, id, requestId))
  if (!opened.ok) {
    if (opened.outcome === 'unknown_outcome') throw new Error('thread_open_unconfirmed')
    return {
      code: 'not_submitted',
      detail: { reason: String(('reason' in opened && opened.reason) || opened.outcome) },
    } as const
  }
  const session = await liveSession(ctx, scope)
  if (!session)
    return { code: 'not_submitted', detail: { reason: 'thread_seat_unavailable' } } as const
  const fresh = await readThread(work, id)
  if (fresh.state !== 'open' || (await seatRecord(work, id)) !== scope)
    return { code: 'not_submitted', detail: { reason: 'thread_binding_changed' } } as const
  return steerC2Admission(
    ctx.host(),
    session,
    text,
    LANCE,
    requestId,
    async () => session.nodeId,
    timeoutMs
  )
}

/** Use HRC admission once. A missing run without an explicit rejection is uncertain. */
async function steerC2Admission(
  client: Pick<AcpHrcClient, 'steer'>,
  target: SendTarget,
  text: string,
  principalRef: string,
  idempotencyKey: string,
  node: () => Promise<string>,
  timeoutMs: number
): Promise<Receipt | Refusal> {
  let reply: Awaited<ReturnType<AcpHrcClient['steer']>>
  try {
    reply = await boundedHrcCall(
      client.steer({
        target: target.sessionRef,
        body: text,
        origin: { principalRef },
        idempotencyKey,
      }),
      'HRC steer',
      timeoutMs
    )
  } catch (error) {
    return inputRefusal(error)
  }
  const r = reply as Record<string, unknown> & {
    disposition?: { type?: string; reason?: string }
  }
  const runId =
    typeof r['runId'] === 'string' && r['runId'] !== '' ? (r['runId'] as string) : undefined
  if (runId === undefined) {
    const type = r.disposition?.type
    const reason = typeof r['reason'] === 'string' ? (r['reason'] as string) : r.disposition?.reason
    if (r['admission'] === 'rejected' || type === 'rejected')
      return {
        code: 'not_submitted',
        detail: { reason: reason ?? 'rejected', submissionId: r['submissionId'] },
      }
    return {
      code: 'steer_uncertain',
      detail: { disposition: type ?? null, submissionId: r['submissionId'] },
    }
  }
  const receipt: Receipt = {
    node: await node(),
    sessionRef: target.sessionRef,
    hostSessionId:
      typeof r['hostSessionId'] === 'string'
        ? (r['hostSessionId'] as string)
        : target.hostSessionId,
    generation:
      typeof r['generation'] === 'number' ? (r['generation'] as number) : target.generation,
    runtimeId: typeof r['runtimeId'] === 'string' ? (r['runtimeId'] as string) : '',
    runId,
  }
  if (typeof r['status'] === 'string') receipt.status = r['status'] as string
  const effective = r['effectiveDoor']
  if (effective === 'steer' || effective === 'enqueue') {
    receipt.door = { effective }
    if (typeof r['downgradeReason'] === 'string')
      receipt.door.downgradeReason = r['downgradeReason'] as string
  }
  return receipt
}
