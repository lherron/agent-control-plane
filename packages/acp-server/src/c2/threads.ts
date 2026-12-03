/** Lance's thread writes, with wrkq replay/fences and explicit HRC partial outcomes. */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { rowsOf } from '@praesidium/c2-core'
import { type WorkClient, WorkRpcError } from '@wrkq/client'
import { HrcDomainError, isTerminalRuntimeStatus } from 'hrc-core'
import { agentCatalogResponseSchema } from 'spaces-aspc-protocol/agent-inspection'
import type { ResolvedAcpServerDeps } from '../deps.js'
import { loadWrkqProjectRegistry } from '../handlers/agent-inspection.js'
import { sessionRef } from '../handlers/mobile-session-projection.js'
import { C2_DEFAULTS } from './config.js'
import { mapLimit, steerC2Admission } from './hrc-adapter.js'
import { threadArtifactExists } from './thread-artifacts.js'
import {
  observeVestaBusy,
  openExchangeProposals,
  readExchanges,
  vestaScope,
} from './thread-exchanges.js'
import {
  type ThreadRuntimeIdentity,
  type ThreadSeat,
  archiveThreadSeat,
  dedicatedThreadId,
  sameThreadRuntime,
  startResumedThreadSeat,
  submitThreadPrompt,
  threadSeats,
  writeThreadWork,
} from './thread-hrc.js'
import {
  type ProjectedThreadSeat,
  THREAD_WINDOW_MS,
  type ThreadSession,
  projectThreadSeats,
  rankedThreadSeats,
  standingThreadSeat,
  threadSeatState,
} from './thread-projection.js'
import {
  THREAD_FIXTURE_LABEL,
  encodeWorkspaceCursor,
  isFixtureMark,
  workspaceCursor,
  workspaceDetail,
  workspaceExtension,
} from './thread-workspace.js'

export class ThreadRequestError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message)
  }
}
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
type OpenEvidence = {
  initial: (key: string, initialId: string | undefined) => void
  rejected: (reason: string) => void
  runtime: (identity: ThreadRuntimeIdentity) => void
}
type SeatBinding = {
  scope: string
  mobileInitial: boolean
  coverageFromOwner: boolean
  companion?: true
}
type ReopenResult = { state: 'open' } & (
  | { seat: 'none' | 'no_continuation' | 'already_running' }
  | { seat: 'resumed'; session: ThreadSession }
  | { seat: 'refused' | 'unconfirmed'; reason: string }
)
type ResumeReservation = {
  scope: string
  priorHost: string
  priorGeneration: number
  successorHost?: string
  result?: ReopenResult
}
type ReopenJournal = ResumeReservation | { result: ReopenResult }

export function missingThreadRecord(error: unknown): boolean {
  return error instanceof WorkRpcError && /NOT_FOUND/.test(error.domainCode ?? '')
}
export type Thread = Awaited<ReturnType<WorkClient['wrkq']['task']['show']>>
const LANCE = 'agent:lance'
const TERMINAL = new Set(['completed', 'archived', 'cancelled', 'deleted'])
function createPath(title: string, submitSlug: string) {
  const prefix = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40)
  return `c2/threads/${prefix || 'thread'}-${submitSlug}`
}
function mobileCreateMismatch(error: unknown, key: string): boolean {
  return (
    error instanceof WorkRpcError &&
    error.method === 'wrkq.task.create' &&
    error.domainCode === 'WRKQ_CONFLICT' &&
    error.data?.['idempotencyKey'] === key
  )
}
export function reason(error: unknown): string {
  if (error instanceof HrcDomainError) return error.code
  if (error instanceof WorkRpcError) return error.domainCode ?? 'owner_protocol'
  return String(error)
}
export function knownRefusal(error: unknown): boolean {
  return (
    error instanceof HrcDomainError ||
    (error instanceof WorkRpcError && error.domainCode !== undefined)
  )
}
async function readSeatRecord(client: WorkClient, id: string): Promise<SeatBinding | null> {
  try {
    const { ext } = await client.wrkq.ext.show({
      subject: { task: id },
      ns: 'acp',
      kind: 'thread',
      id: 'seat',
    })
    const scope = ext.body['scopeRef']
    return typeof scope === 'string' && dedicatedThreadId(scope) === id
      ? {
          scope,
          mobileInitial: ext.body['mobileInitial'] === true,
          coverageFromOwner: ext.body['coverageFromOwner'] === true,
        }
      : null
  } catch (error) {
    if (error instanceof WorkRpcError && /NOT_FOUND/.test(error.domainCode ?? '')) return null
    throw error
  }
}
export async function seatRecord(client: WorkClient, id: string): Promise<string | null> {
  return (await readSeatRecord(client, id))?.scope ?? null
}
function threadVestaScope(id: string): string {
  return `agent:vesta:project:c2:task:${id}`
}
async function vestaCompanionRecord(work: WorkClient, id: string) {
  const ext = await workspaceExtension(work, id, 'vesta')
  const scope = threadVestaScope(id)
  if (!ext) return null
  if (ext.body['v'] !== 1 || ext.body['role'] !== 'companion' || ext.body['scopeRef'] !== scope)
    throw new ThreadRequestError('vesta_binding_conflict', 409)
  return scope
}
export async function hasDedicatedThreadBinding(work: WorkClient, id: string, scope: string) {
  return (
    (await seatRecord(work, id)) === scope ||
    (scope === threadVestaScope(id) && (await vestaCompanionRecord(work, id)) === scope)
  )
}
export async function readThread(client: WorkClient, id: string): Promise<Thread> {
  const thread = await client.wrkq.task.show({ task: id })
  if (thread.kind !== 'workstream') throw new ThreadRequestError('not_a_thread')
  return thread
}
export async function allThreads(client: WorkClient): Promise<Thread[]> {
  const rows: Thread[] = []
  let cursor: string | undefined
  do {
    const page = await client.wrkq.task.list({
      kind: 'workstream',
      limit: 200,
      ...(cursor ? { cursor } : {}),
    })
    rows.push(...page.items)
    cursor = page.nextCursor
  } while (cursor)
  return rows
}
type CompletedBoundary = { id: string; completedAt?: string | null }

function compareCompleted(a: CompletedBoundary, b: CompletedBoundary): number {
  if (!a.completedAt && b.completedAt) return 1
  if (!b.completedAt && a.completedAt) return -1
  return (
    (a.completedAt && b.completedAt
      ? Date.parse(b.completedAt) - Date.parse(a.completedAt) ||
        (b.completedAt.match(/\.(\d+)Z$/)?.[1] ?? '')
          .replace(/0+$/, '')
          .localeCompare((a.completedAt.match(/\.(\d+)Z$/)?.[1] ?? '').replace(/0+$/, ''))
      : 0) || b.id.localeCompare(a.id, undefined, { numeric: true })
  )
}

function completedBoundary(value: unknown): CompletedBoundary | null {
  if (!value || typeof value !== 'object' || !('id' in value) || !('completedAt' in value))
    return null
  const { id, completedAt } = value
  return typeof id === 'string' &&
    /^[TW]-\d+$/.test(id) &&
    (completedAt === null ||
      (typeof completedAt === 'string' && Number.isFinite(Date.parse(completedAt))))
    ? { id, completedAt }
    : null
}
export function threadLine(id: string, project: string): string {
  return `This seat is Lance's thread ${id}. Read it with prae workstream get ${id}. Once you know what it is about, retitle it with prae workstream update. When Lance rules something here that binds the project, mail mable@${project}:primary yourself, reply-required, at the time.`
}
function vestaThreadPrompt(thread: Thread): string {
  return [
    `This seat is Lance's thread ${thread.id}. Read it with prae workstream get ${thread.id}.`,
    'C2 is the execution home. Use the thread and its owner task links to determine which projects the work covers. Leave coverage unset until the work calls for it.',
    '',
    thread.title,
    ...(thread.description ? ['', thread.description] : []),
  ].join('\n')
}
export type ThreadsDeps = Pick<
  ResolvedAcpServerDeps,
  'adminStore' | 'hrcClient' | 'workClientForPrincipal' | 'agentInspectionAuthority'
> &
  Partial<Pick<ResolvedAcpServerDeps, 'interfaceStore' | 'c2'>>
// Routes construct short-lived services; share admission across those services and the card host.
const pendingOpens = new WeakMap<object, Map<string, Promise<unknown>>>()
const lifecycle = new WeakMap<object, Map<string, Promise<void>>>()

/** Route services and the scheduled sweep share a sequence on the C2 HRC home. */
export async function sequenceThread<T>(
  home: object,
  id: string,
  operation: () => Promise<T>
): Promise<T> {
  let pending = lifecycle.get(home)
  if (!pending) {
    pending = new Map()
    lifecycle.set(home, pending)
  }
  const result = (pending.get(id) ?? Promise.resolve()).then(operation)
  const tail = result.then(
    () => {},
    () => {}
  )
  pending.set(id, tail)
  try {
    return await result
  } finally {
    if (pending.get(id) === tail) pending.delete(id)
  }
}
function coalesceOpen<T>(host: object, id: string, operation: () => Promise<T>): Promise<T> {
  let pending = pendingOpens.get(host)
  if (!pending) {
    pending = new Map()
    pendingOpens.set(host, pending)
  }
  const existing = pending.get(id)
  if (existing) return existing as Promise<T>
  const result = operation().finally(() => pending.delete(id))
  pending.set(id, result)
  return result
}
export function createThreads(deps: ThreadsDeps) {
  const hrc = deps.hrcClient
  async function client(): Promise<WorkClient> {
    if (!deps.workClientForPrincipal) throw new Error('human_work_client_unavailable')
    return deps.workClientForPrincipal(LANCE)
  }
  function host() {
    if (!hrc) throw new Error('hrc_unavailable')
    return hrc
  }
  async function read(id: string) {
    const work = await client()
    const thread = await readThread(work, id)
    return { ...thread, note: thread.description, seatScopeRef: await seatRecord(work, id) }
  }
  async function projects() {
    const registry = await loadWrkqProjectRegistry(await client())
    const local = await mapLimit(registry, 8, async (project) => {
      const slug = project.slug
      if (!slug) return null
      const root = project.root
      if (!root || !existsSync(root.replace(/^~(?=\/)/, process.env['HOME'] ?? ''))) return null
      const location = await host().locateScope(`agent:mable:project:${slug}:task:primary`)
      if (
        location.authority.state === 'unknown' ||
        (location.authority.state === 'bound' && !location.authority.isLocal) ||
        (location.authority.state === 'unbound' &&
          (!('nodeId' in location.declared) || location.declared.nodeId !== location.localNodeId))
      )
        return null
      const admin = deps.adminStore.projects.get(slug)
      return {
        projectId: slug,
        displayName: admin?.displayName ?? project.title ?? slug,
        rootDir: root,
        defaultAgentId: admin?.defaultAgentId ?? 'mable',
      }
    })
    return local
      .filter((p): p is NonNullable<typeof p> => p !== null)
      .sort((a, b) => a.projectId.localeCompare(b.projectId))
  }
  async function agents(projectId?: string) {
    if (!deps.agentInspectionAuthority) throw new Error('agent_catalog_unavailable')
    const catalog = agentCatalogResponseSchema.parse(
      await deps.agentInspectionAuthority.catalogAgentInspection({
        ...(projectId ? { projectId } : {}),
        includeThreadCapability: true,
      })
    )
    const roster = catalog.agents
      .filter(
        (agent) =>
          agent.sourceAvailability.profile &&
          agent.errorCount === 0 &&
          agent.threadCapable !== false
      )
      .map((agent) => {
        const admin = deps.adminStore.agents.get(agent.agentId)
        return {
          agentId: agent.agentId,
          displayName: agent.displayName ?? admin?.displayName ?? agent.agentId,
          avatarUrl: agent.avatarUrl,
          role: agent.role,
          ...(admin?.profile ? { profile: admin.profile } : {}),
        }
      })
      .sort((a, b) =>
        a.agentId === 'mable' ? -1 : b.agentId === 'mable' ? 1 : a.agentId.localeCompare(b.agentId)
      )
    return {
      roster,
      reportsCapability: catalog.agents.some((agent) => agent.threadCapable !== undefined),
    }
  }
  async function bookmarks() {
    const hrc = host()
    const getWork = hrc.getSessionWork?.bind(hrc)
    if (!getWork) throw new Error('seat_work_unavailable')
    // The owner has no bounded parked-seat enumeration. Offer running standing seats;
    // never page through historical sessions to build a composer's optional field.
    const live = (await host().listRuntimes({ omitState: true })).filter(
      (runtime) =>
        runtime.laneRef === 'main' &&
        !isTerminalRuntimeStatus(runtime.status) &&
        !/:task:(?:T|W)-/.test(runtime.scopeRef)
    )
    const unique = [...new Map(live.map((runtime) => [runtime.scopeRef, runtime])).values()]
    const work = await client()
    const open = new Map<string, Promise<boolean>>()
    const seats = await mapLimit(unique, 8, async (runtime) => {
      try {
        const state = await getWork(runtime.scopeRef)
        if (state.work.kind === 'workstream') {
          const id = state.work.workstreamId
          let check = open.get(id)
          if (!check) {
            check = readThread(work, id).then((thread) => !TERMINAL.has(thread.state))
            open.set(id, check)
          }
          if (await check) return null
        }
        return {
          scopeRef: runtime.scopeRef,
          agent: runtime.scopeRef.split(':')[1],
          project: runtime.scopeRef.split(':')[3],
          status: 'active',
          disposition: null,
          work: state.work,
        }
      } catch (error) {
        if (knownRefusal(error)) return null
        throw error
      }
    })
    return seats
      .filter((s): s is NonNullable<typeof s> => s !== null)
      .sort((a, b) => a.scopeRef.localeCompare(b.scopeRef))
  }
  async function preflightSeat(scope: string, id?: string) {
    if (!standingThreadSeat(scope)) throw new ThreadRequestError('bookmark_requires_standing_seat')
    const seat = (await threadSeats(host(), scope, true))[0]
    if (!seat || (seat.status !== 'active' && seat.disposition !== 'parked'))
      throw new ThreadRequestError('seat_unavailable')
    if (seat.work?.kind === 'workstream' && seat.work.workstreamId !== id) {
      const other = await readThread(await client(), seat.work.workstreamId)
      if (!TERMINAL.has(other.state)) return { conflict: other }
    }
    return { seat }
  }
  async function mail(
    work: WorkClient,
    id: string,
    scope: string,
    text: string,
    key: string,
    note = false
  ) {
    // room.say has a collision guard, not replay. Read the durable log before retrying mail.
    try {
      const log = await work.wrkq.room.logView({ room: id, limit: 200 })
      if (log.items.some((item) => item.idempotencyKey === key)) return
    } catch (error) {
      if (!(error instanceof WorkRpcError) || !/NOT_FOUND/.test(error.domainCode ?? '')) throw error
    }
    await work.wrkq.room.say({
      ref: id,
      to: [scope],
      body: text,
      ...(note ? { note: true } : { fyi: true }),
      principalRef: LANCE,
      idempotencyKey: key,
    })
  }
  async function projectFor(thread: Thread, scope?: string | null): Promise<string> {
    if (scope) return scope.split(':')[3] ?? 'c2'
    const work = await client()
    const page = await work.wrkq.project.listView({ limit: 500 })
    const project = page.items.find(
      (p) => p.id === thread.covers?.container || p.slug === thread.covers?.container
    )
    if (!project) throw new ThreadRequestError('covered_project_missing')
    return project.slug
  }
  async function confirmFixture(work: WorkClient, thread: Thread, purpose: string) {
    const matches = (mark: Awaited<ReturnType<typeof workspaceExtension>>) =>
      isFixtureMark(mark) && mark?.body['purpose'] === purpose && mark.body['by'] === LANCE
    const current = await workspaceExtension(work, thread.id, 'fixture')
    if (current) {
      if (!matches(current)) throw new ThreadRequestError('fixture_mark_conflict', 409)
      return
    }
    try {
      const { ext } = await work.wrkq.ext.put({
        subject: { task: thread.id },
        ns: 'acp',
        kind: 'thread',
        id: 'fixture',
        body: { v: 1, purpose, by: LANCE },
        ifMatch: 0,
        principalRef: LANCE,
      })
      if (!matches(ext)) throw new Error('fixture_mark_unconfirmed')
    } catch (error) {
      if (!matches(await workspaceExtension(work, thread.id, 'fixture'))) throw error
    }
  }
  async function prepareCreatedFixture(work: WorkClient, thread: Thread, purpose: string) {
    try {
      if (!thread.labels.includes(THREAD_FIXTURE_LABEL))
        throw new Error('fixture_label_unconfirmed')
      await confirmFixture(work, thread, purpose)
      return (await readThread(work, thread.id)).state === 'open'
        ? null
        : { ok: true, created: true, outcome: 'created', threadId: thread.id }
    } catch (error) {
      return {
        ok: false,
        created: true,
        threadId: thread.id,
        outcome: 'fixture_mark_refused',
        reason: reason(error),
      }
    }
  }
  async function verifyLegacyFixture(work: WorkClient, thread: Thread, purpose: string) {
    const mark = await workspaceExtension(work, thread.id, 'fixture')
    if (!mark)
      return {
        ok: false,
        created: true,
        threadId: thread.id,
        outcome: 'fixture_mark_refused',
        reason: 'fixture_mark_unconfirmed',
      }
    if (!isFixtureMark(mark) || mark.body['purpose'] !== purpose || mark.body['by'] !== LANCE)
      throw new ThreadRequestError('fixture_mark_conflict', 409)
    return null
  }
  async function requireFixtureMark(work: WorkClient, thread: Thread) {
    if (
      thread.labels.includes(THREAD_FIXTURE_LABEL) &&
      !isFixtureMark(await workspaceExtension(work, thread.id, 'fixture'))
    )
      throw new ThreadRequestError('fixture_mark_unconfirmed', 409)
  }
  async function start(
    thread: Thread,
    scope: string,
    requestId: string,
    {
      ensure = true,
      mobileInitial = false,
      coverageFromOwner = false,
      companion = false,
      evidence,
    }: {
      ensure?: boolean
      mobileInitial?: boolean
      coverageFromOwner?: boolean
      companion?: boolean
      evidence?: OpenEvidence
    } = {}
  ) {
    const outcomes: Record<string, unknown> = {
      created: true,
      threadId: thread.id,
      seatScopeRef: scope,
    }
    const initialId = companion ? `vesta:${thread.id}` : thread.id
    const initialKey = companion
      ? `c2-thread-vesta-initial-${thread.id}`
      : mobileInitial
        ? `c2-thread-initial-${thread.id}`
        : requestId
    const journal = mobileInitial ? deps.interfaceStore?.c2ThreadRequests : undefined
    try {
      if (mobileInitial && !journal) throw new Error('thread_initial_start_journal_unavailable')
      const reserved = journal?.initialStart(initialId)
      const runs =
        journal && reserved !== 'admitted'
          ? await host().listRuns({ scopeRef: scope, laneRef: 'main', generation: 1 })
          : []
      const observed = runs.some((run) => run.dispatchIdempotencyKey === initialKey)
      if (observed && journal) {
        journal.reserveInitialStart(initialId)
        journal.admitInitialStart(initialId)
      } else if (reserved === 'pending') {
        return {
          ...outcomes,
          ok: false,
          outcome: 'unknown_outcome',
          reason: 'initial_admission_unconfirmed',
        }
      } else if (reserved !== 'admitted') {
        const text = companion
          ? [
              `You are Lance's discussion companion for ${thread.id}. Read it with prae workstream get ${thread.id}.`,
              'Discuss the thread and its related evidence with Lance. The owner working binding controls worker actions.',
              thread.title,
              thread.description,
            ]
              .filter(Boolean)
              .join('\n\n')
          : coverageFromOwner
            ? vestaThreadPrompt(thread)
            : `${threadLine(thread.id, await projectFor(thread, scope))}\n\n${thread.description}`
        const receipt = await submitThreadPrompt(
          host(),
          scope,
          initialKey,
          text,
          ensure,
          journal || evidence
            ? () => {
                if (journal && !journal.reserveInitialStart(initialId)) return false
                evidence?.initial(initialKey, journal ? initialId : undefined)
                return true
              }
            : undefined
        )
        if (!receipt)
          return {
            ...outcomes,
            ok: false,
            outcome: 'unknown_outcome',
            reason: 'initial_admission_unconfirmed',
          }
        if (receipt.admission === 'rejected') {
          // Retire this footer attempt before allowing another initial admission
          // to use the W-scoped dispatch key.
          evidence?.rejected(receipt.reason ?? 'start_failed')
          journal?.rejectInitialStart(initialId)
          return {
            ...outcomes,
            ok: false,
            outcome: 'start_failed',
            reason: receipt.reason,
            receipt,
          }
        }
        if (
          receipt.admission !== 'admitted' &&
          !('status' in receipt && (receipt.status === 'accepted' || receipt.status === 'started'))
        )
          return { ...outcomes, ok: false, outcome: 'unknown_outcome', receipt }
        journal?.admitInitialStart(initialId)
        outcomes['receipt'] = receipt
      }
      outcomes['started'] = true
    } catch (error) {
      return {
        ...outcomes,
        ok: false,
        outcome: knownRefusal(error) ? 'start_failed' : 'unknown_outcome',
        reason: reason(error),
      }
    }
    if (companion) return { ...outcomes, ok: true, outcome: 'created' }
    try {
      await writeThreadWork(host(), scope, { kind: 'workstream', workstreamId: thread.id }, 1)
    } catch (error) {
      outcomes['work_refused'] = { reason: reason(error) }
    }
    return {
      ...outcomes,
      ok: !outcomes['work_refused'],
      outcome: outcomes['work_refused'] ? 'work_refused' : 'created',
      ...(mobileInitial && outcomes['work_refused'] ? { reason: 'seat_work_write_failed' } : {}),
    }
  }
  async function finishOwnedCreate(
    work: WorkClient,
    thread: Thread,
    scope: string,
    requestKey: string,
    { mobileInitial = false, coverageFromOwner = false, fixture = false } = {}
  ) {
    const matchesBinding = async () => {
      const saved = await readSeatRecord(work, thread.id)
      return (
        saved?.scope === scope &&
        (!mobileInitial || (saved.mobileInitial && saved.coverageFromOwner === coverageFromOwner))
      )
    }
    try {
      if (!(await matchesBinding()))
        await work.wrkq.ext.put({
          subject: { task: thread.id },
          ns: 'acp',
          kind: 'thread',
          id: 'seat',
          body: {
            scopeRef: scope,
            ...(mobileInitial ? { mobileInitial: true } : {}),
            ...(coverageFromOwner ? { coverageFromOwner: true } : {}),
          },
          ifMatch: 0,
          principalRef: LANCE,
        })
    } catch (error) {
      if (!mobileInitial || !(await matchesBinding().catch(() => false))) {
        return {
          ok: false,
          created: true,
          threadId: thread.id,
          outcome: 'seat_record_refused',
          reason: reason(error),
        }
      }
    }
    if (!mobileInitial && !fixture) return start(thread, scope, requestKey)

    try {
      const current = await readThread(work, thread.id)
      if (current.state === 'open')
        return start(thread, scope, requestKey, { mobileInitial: true, coverageFromOwner })
      return {
        ok: true,
        created: true,
        outcome: 'created',
        threadId: thread.id,
        seatScopeRef: scope,
      }
    } catch (error) {
      return {
        ok: false,
        created: true,
        threadId: thread.id,
        seatScopeRef: scope,
        outcome: 'unknown_outcome',
        reason: reason(error),
      }
    }
  }
  async function openSeat(id: string, requestId: string) {
    const work = await client()
    const thread = await readThread(work, id)
    await requireFixtureMark(work, thread)
    const binding = await readSeatRecord(work, id)
    if (!binding) return { ok: false, outcome: 'seat_refused', reason: 'no_own_seat' }
    if (TERMINAL.has(thread.state))
      return { ok: false, outcome: 'seat_refused', reason: 'thread_closed' }
    return openBoundSeat(thread, binding, requestId)
  }

  async function openBoundSeat(
    thread: Thread,
    binding: SeatBinding,
    requestId: string,
    evidence?: OpenEvidence
  ) {
    const { scope, mobileInitial, coverageFromOwner, companion } = binding
    const seat = (await threadSeats(host(), scope))[0]
    if (seat?.status === 'active' && seat.runtimeId && seat.runtimeStatus) {
      evidence?.runtime(seat)
      return { ok: true, outcome: 'already_running', seatScopeRef: scope }
    }
    const history = await host().listRuntimes({ all: true, scope })
    const everRan =
      history.some((r) => r.scopeRef === scope && r.laneRef === 'main') ||
      Boolean(seat?.continuation)
    if (!everRan)
      return start(thread, scope, requestId, {
        ensure: !seat,
        mobileInitial,
        coverageFromOwner,
        ...(companion && { companion }),
        ...(evidence && { evidence }),
      })
    try {
      if (!host().resumeContinuation) throw new Error('resume_unavailable')
      // A successor without a runtime is already resumed, including after a refused start.
      const successor =
        !seat || history.some((runtime) => runtime.hostSessionId === seat.hostSessionId)
          ? await host().resumeContinuation?.({ sessionRef: `${scope}/lane:main` })
          : seat
      if (!successor) throw new Error('resume_unavailable')
      try {
        const started = await startResumedThreadSeat(
          host(),
          scope,
          successor.hostSessionId,
          !evidence
        )
        if (evidence && started.hostSessionId !== successor.hostSessionId)
          throw new Error('resume_runtime_unconfirmed')
        evidence?.runtime({
          scopeRef: successor.scopeRef,
          laneRef: successor.laneRef,
          generation: successor.generation,
          hostSessionId: started.hostSessionId,
          runtimeId: started.runtimeId,
        })
      } catch (error) {
        return {
          ok: false,
          outcome: knownRefusal(error) ? 'start_failed' : 'unknown_outcome',
          reason: reason(error),
          seatScopeRef: scope,
        }
      }
      return { ok: true, outcome: 'resumed', seatScopeRef: scope }
    } catch (error) {
      return {
        ok: false,
        outcome: knownRefusal(error) ? 'seat_refused' : 'unknown_outcome',
        reason: reason(error),
        seatScopeRef: scope,
      }
    }
  }

  async function liveSession(scopeRef: string): Promise<ThreadSession | undefined> {
    const [seats, status] = await Promise.all([
      threadSeats(host(), scopeRef),
      host().getStatus({ includeSessions: false }),
    ])
    const seat = seats[0]
    if (seat?.status !== 'active' || !seat.runtimeId) return undefined
    return {
      scopeRef: seat.scopeRef,
      laneRef: seat.laneRef,
      sessionRef: sessionRef(seat.scopeRef, seat.laneRef),
      hostSessionId: seat.hostSessionId,
      generation: seat.generation,
      runtimeId: seat.runtimeId,
      nodeId: status.node.nodeId,
    }
  }

  async function resumeReopened(
    work: WorkClient,
    committed: Thread,
    key: string,
    fresh: boolean
  ): Promise<ReopenResult> {
    const state = 'open' as const
    const unconfirmed = { state, seat: 'unconfirmed', reason: 'resume_unconfirmed' } as const
    const journal = deps.interfaceStore?.c2ThreadRequests
    const reserved = journal?.get(key)?.session_json
    const existing = reserved ? (JSON.parse(reserved) as ReopenJournal) : undefined
    if (existing?.result && existing.result.seat !== 'resumed') return existing.result
    const binding = await seatRecord(work, committed.id)
    if (!binding) return existing ? unconfirmed : { state, seat: 'none' }
    if (!journal) return { state, seat: 'refused', reason: 'reopen_journal_unavailable' }
    await requireFixtureMark(work, committed)
    const stillCurrent = async () => {
      const row = await readThread(work, committed.id)
      return (
        row.state === 'open' &&
        row.etag === committed.etag &&
        (await seatRecord(work, committed.id)) === binding
      )
    }
    const matchingSuccessor = (seat: ThreadSeat | undefined, reservation: ResumeReservation) =>
      seat?.scopeRef === reservation.scope &&
      seat.laneRef === 'main' &&
      seat.priorHostSessionId === reservation.priorHost &&
      seat.generation === reservation.priorGeneration + 1 &&
      (!reservation.successorHost || seat.hostSessionId === reservation.successorHost)
    const save = (reservation: ResumeReservation, result?: ReopenResult) =>
      journal.finish(
        key,
        Date.now(),
        JSON.stringify({ ...reservation, ...(result ? { result } : {}) })
      )
    const reconcile = async (reservation: ResumeReservation): Promise<ReopenResult> => {
      if (reservation.scope !== binding || !(await stillCurrent())) return unconfirmed
      const [seat] = await threadSeats(host(), binding)
      if (!seat || !matchingSuccessor(seat, reservation)) return unconfirmed
      const session = await liveSession(binding)
      if (
        !session ||
        session.hostSessionId !== seat.hostSessionId ||
        session.generation !== seat.generation
      )
        return unconfirmed
      return { state, seat: 'resumed', session }
    }
    if (existing) return 'scope' in existing ? reconcile(existing) : unconfirmed
    if (!fresh || !(await stillCurrent())) return unconfirmed
    const reserve = (record: ReopenJournal) =>
      journal.reserve(key, committed.id, Date.now(), JSON.stringify(record))
    const remember = (result: ReopenResult) => (reserve({ result }) ? result : unconfirmed)
    const [prior] = await threadSeats(host(), binding)
    if (prior?.runtimeId) return remember({ state, seat: 'already_running' })
    if (!prior?.continuation) return remember({ state, seat: 'no_continuation' })
    const resume = host().resumeContinuation?.bind(host())
    if (!resume) return { state, seat: 'refused', reason: 'resume_unavailable' }
    const reservation: ResumeReservation = {
      scope: binding,
      priorHost: prior.hostSessionId,
      priorGeneration: prior.generation,
    }
    if (!reserve(reservation)) return unconfirmed
    try {
      const [current] = await threadSeats(host(), binding)
      if (
        current?.hostSessionId !== reservation.priorHost ||
        current.generation !== reservation.priorGeneration ||
        !(await stillCurrent())
      ) {
        const result = { state, seat: 'refused', reason: 'reopen_target_changed' } as const
        save(reservation, result)
        return result
      }
      if (current.runtimeId) {
        const result = { state, seat: 'already_running' } as const
        save(reservation, result)
        return result
      }
      const successor = await resume({
        sessionRef: sessionRef(binding, 'main'),
        priorHostSessionId: reservation.priorHost,
      })
      if (!matchingSuccessor(successor.session, reservation)) return unconfirmed
      reservation.successorHost = successor.hostSessionId
      save(reservation)
      if (!(await stillCurrent())) return unconfirmed
      await startResumedThreadSeat(host(), binding, successor.hostSessionId, false)
      const result = await reconcile(reservation)
      if (result.seat === 'resumed') save(reservation, result)
      return result
    } catch (error) {
      if (!knownRefusal(error)) return reconcile(reservation).catch(() => unconfirmed)
      const code = reason(error)
      const result: ReopenResult =
        code === 'no_resumable_continuation'
          ? { state, seat: 'no_continuation' }
          : code === 'resume_runtime_live'
            ? { state, seat: 'already_running' }
            : { state, seat: 'refused', reason: code }
      save(reservation, result)
      return result
    }
  }

  async function visibleRows(work: WorkClient, threads: Thread[]) {
    const now = Date.now()
    const [owned, registry] = await Promise.all([
      mapLimit(threads, 8, (thread) => readSeatRecord(work, thread.id)),
      loadWrkqProjectRegistry(work),
    ])
    const seats = await projectThreadSeats(
      host(),
      new Set(owned.flatMap((binding) => (binding ? [binding.scope] : []))),
      new Set(threads.filter((_, index) => !owned[index]).map((thread) => thread.id)),
      now
    )
    const byScope = new Map(seats.map((seat) => [seat.scopeRef, seat]))
    const byProject = new Map(registry.map((project) => [project.id, project.slug]))
    for (const project of registry) byProject.set(project.slug, project.slug)

    return threads.map((thread, index) => {
      const binding = owned[index]
      const own = binding?.scope ?? null
      const assigned = own
        ? [
            byScope.get(own) ??
              ({
                scopeRef: own,
                agentId: own.split(':')[1] ?? '',
                laneRef: 'main',
                runtimeStatus: null,
              } satisfies ProjectedThreadSeat),
          ]
        : rankedThreadSeats(seats.filter((seat) => seat.workstreamId === thread.id))
      const first = assigned[0]
      const closed = thread.state !== 'open'
      const lastActivityAt = new Date(
        Math.max(
          Date.parse(thread.createdAt),
          Date.parse(thread.updatedAt),
          ...assigned.flatMap((seat) =>
            seat.lastActivityAt ? [Date.parse(seat.lastActivityAt)] : []
          )
        )
      ).toISOString()
      return {
        id: thread.id,
        title: thread.title,
        projectId:
          byProject.get(thread.covers?.container ?? '') ??
          (binding?.coverageFromOwner ? null : (own?.split(':')[3] ?? null)),
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt,
        completedAt: thread.completedAt ?? null,
        lastActivityAt,
        state: closed ? null : first ? threadSeatState(first) : 'No seat',
        closed,
        seatKind: own ? 'own' : first ? 'bookmark' : 'none',
        canOpen:
          !closed &&
          /^W-\d+$/.test(thread.id) &&
          (Boolean(own) || assigned.some((seat) => seat.session)),
        seats: assigned.map(({ scopeRef, agentId, laneRef, runtimeStatus }) => ({
          scopeRef,
          agentId,
          laneRef,
          runtimeStatus,
        })),
      }
    })
  }

  async function visibleThreads(work: WorkClient, threads: Thread[], includeFixtures: boolean) {
    if (includeFixtures) return threads
    const fixtures = await mapLimit(
      threads,
      8,
      async (thread) =>
        thread.labels.includes(THREAD_FIXTURE_LABEL) ||
        isFixtureMark(await workspaceExtension(work, thread.id, 'fixture'))
    )
    return threads.filter((_, index) => !fixtures[index])
  }

  async function readyToComplete(
    work: WorkClient,
    thread: Thread,
    scopeRef: string | null,
    dedicated: boolean
  ) {
    if (thread.state !== 'open' || !scopeRef || !hrc?.listSessionAnnotations) return null
    const isBound = async () => {
      if (dedicated) return (await seatRecord(work, thread.id)) === scopeRef
      const binding = (await hrc.getSessionWork?.(scopeRef))?.work
      return binding?.kind === 'workstream' && binding.workstreamId === thread.id
    }
    try {
      if (!dedicated && !(await isBound())) return null
      const { annotations } = await hrc.listSessionAnnotations({
        scopeRef,
        laneRef: 'main',
        subject: 'seat',
        ns: 'hrc',
        kind: 'asks',
      })
      const asks = annotations.find(
        (row) =>
          row.scopeRef === scopeRef &&
          (row.laneRef ?? 'main') === 'main' &&
          row.subject === 'seat' &&
          row.ns === 'hrc' &&
          row.kind === 'asks' &&
          row.id === 'open'
      )
      const ready = rowsOf(asks?.body).find(
        (row) => row.id === 'ready-to-complete' && row.task === thread.id && !row.sent
      )
      if (!ready?.problem || !(await isBound())) return null
      return { rowId: ready.id, draftOutcome: ready.problem }
    } catch (error) {
      if (knownRefusal(error)) return null
      throw error
    }
  }

  function openRefusal(
    id: string,
    reason: string,
    outcome: 'seat_refused' | 'start_failed' | 'unknown_outcome' = 'seat_refused',
    scope?: string
  ): OpenResult {
    return { ok: false, outcome, reason, threadId: id, ...(scope ? { seatScopeRef: scope } : {}) }
  }

  async function openNavigable(id: string, requestId: string): Promise<OpenResult> {
    const journal = deps.interfaceStore?.c2ThreadRequests
    if (!journal) throw new Error('thread_open_journal_unavailable')
    const work = await client()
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
        const current = await liveSession(result.seatScopeRef)
        if (
          current?.hostSessionId !== result.session.hostSessionId ||
          current.generation !== result.session.generation ||
          current.runtimeId !== result.session.runtimeId
        )
          return openRefusal(id, 'session_changed')
        if (dedicatedThreadId(result.seatScopeRef) !== id) {
          const binding = await host().getSessionWork?.(result.seatScopeRef)
          if (binding?.work.kind !== 'workstream' || binding.work.workstreamId !== id)
            return openRefusal(id, 'session_changed')
        }
        return { ...result, replayed: true }
      }

      // Reconcile an interrupted Open by reading only. A reserved key never
      // authorizes another resume or initial prompt.
      const scope = await seatRecord(work, id)
      const session = scope ? await liveSession(scope) : undefined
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
          await projectThreadSeats(host(), new Set(), new Set([id]), Date.now())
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
      const opened = await openSeat(id, submitKey)
      if (opened.outcome !== 'work_refused' && !opened.ok) {
        const outcome =
          opened.outcome === 'start_failed' || opened.outcome === 'unknown_outcome'
            ? opened.outcome
            : 'seat_refused'
        const why =
          'reason' in opened && typeof opened.reason === 'string' ? opened.reason : opened.outcome
        return openRefusal(id, why, outcome, scope)
      }
      const session = await liveSession(scope)
      if (!session) return openRefusal(id, 'session_not_ready', 'unknown_outcome', scope)
      const outcome =
        opened.outcome === 'already_running' || opened.outcome === 'resumed'
          ? opened.outcome
          : 'started'
      return { ok: true, outcome, threadId: id, seatScopeRef: scope, session }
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

  async function bindVestaCompanion(work: WorkClient, id: string, scope: string) {
    if (await vestaCompanionRecord(work, id)) return
    try {
      await work.wrkq.ext.put({
        subject: { task: id },
        ns: 'acp',
        kind: 'thread',
        id: 'vesta',
        body: { v: 1, role: 'companion', scopeRef: scope },
        ifMatch: 0,
        principalRef: LANCE,
      })
    } catch (error) {
      if (!(await vestaCompanionRecord(work, id))) throw error
    }
  }

  async function vestaInitialSession(scope: string, initialKey: string) {
    const runs = await host().listRuns({ scopeRef: scope, laneRef: 'main', generation: 1 })
    const run = runs.find((run) => run.dispatchIdempotencyKey === initialKey)
    const session = run?.runtimeId ? await liveSession(scope) : undefined
    return run && session && sameThreadRuntime(run, session) ? session : undefined
  }

  async function openVestaNavigable(
    work: WorkClient,
    id: string,
    requestId: string
  ): Promise<OpenResult> {
    const thread = await readThread(work, id)
    await requireFixtureMark(work, thread)
    if (thread.state !== 'open') return openRefusal(id, 'thread_closed')

    const journal = deps.interfaceStore?.c2ThreadRequests
    if (!journal) throw new Error('thread_open_journal_unavailable')
    const key = `vesta-open:${requestId}`
    const scope = threadVestaScope(id)
    const unknown = openRefusal(id, 'open_outcome_unconfirmed', 'unknown_outcome', scope)
    const save = (entry: VestaOpenJournal) => journal.finish(key, Date.now(), JSON.stringify(entry))
    if (!journal.reserve(key, id, Date.now())) {
      const recorded = journal.get(key)
      if (recorded?.thread_id !== id) throw new ThreadRequestError('request_id_conflict', 409)
      if (!recorded.session_json) return unknown
      const entry = JSON.parse(recorded.session_json) as VestaOpenJournal
      if ('initialKey' in entry) {
        if (!(await hasDedicatedThreadBinding(work, id, scope).catch(() => false))) return unknown
        const session = await vestaInitialSession(scope, entry.initialKey).catch(() => undefined)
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
      const current = await liveSession(scope).catch(() => null)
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
      const opened = await openBoundSeat(thread, binding, submitKey, {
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
      })
      if (!opened.ok && opened.outcome !== 'work_refused') {
        const outcome =
          opened.outcome === 'start_failed' || opened.outcome === 'unknown_outcome'
            ? opened.outcome
            : 'seat_refused'
        result = openRefusal(
          id,
          String(('reason' in opened && opened.reason) || opened.outcome),
          outcome,
          scope
        )
      } else {
        const session = await (initialKey
          ? vestaInitialSession(scope, initialKey)
          : identity
            ? liveSession(scope)
            : undefined
        )?.catch(() => undefined)
        if (!session || (identity && !sameThreadRuntime(identity, session))) return unknown
        const outcome =
          opened.outcome === 'already_running' || opened.outcome === 'resumed'
            ? opened.outcome
            : 'started'
        result = { ok: true, outcome, threadId: id, seatScopeRef: scope, session }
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

  async function observeCloseSeats(work: WorkClient, thread: Thread) {
    const scope = await seatRecord(work, thread.id)
    const seats = await threadSeats(host(), scope ?? undefined, !scope)
    return scope
      ? seats
      : seats.filter(
          (seat) => seat.work?.kind === 'workstream' && seat.work.workstreamId === thread.id
        )
  }

  async function captureCloseSeats(fresh: boolean, observe: () => Promise<ThreadSeat[]>) {
    if (!fresh) return { seats: null, error: null }
    try {
      return { seats: await observe(), error: null }
    } catch (error) {
      return { seats: [], error: reason(error) }
    }
  }

  function closeSeatMatches(observed: ThreadSeat[] | null, current: ThreadSeat, committed: Thread) {
    if (observed) {
      return observed.some(
        (seat) => sameThreadRuntime(seat, current) && seat.workEtag === current.workEtag
      )
    }
    if (!current.runtimeId) return true
    const createdAt = Date.parse(current.runtimeCreatedAt ?? '')
    const completedAt = Date.parse(committed.completedAt ?? '')
    return Number.isFinite(createdAt) && createdAt < completedAt
  }

  async function archiveClosedSeat(
    scope: string,
    committed: Thread,
    observed: ThreadSeat[] | null,
    currentClose: () => Promise<boolean>,
    currentBinding: () => Promise<string | null>
  ) {
    const [seat] = await threadSeats(host(), scope)
    if (!seat) return
    if (
      !(await currentClose()) ||
      (await currentBinding()) !== scope ||
      !closeSeatMatches(observed, seat, committed)
    )
      throw new Error('close_cleanup_runtime_changed')
    await archiveThreadSeat(host(), seat, `Thread ${committed.id} closed`)
  }

  async function archiveClosedCompanion(
    work: WorkClient,
    committed: Thread,
    primary: string | null | undefined,
    observed: ThreadSeat[] | null,
    currentClose: () => Promise<boolean>
  ) {
    if (primary === threadVestaScope(committed.id)) return
    const binding = () => vestaCompanionRecord(work, committed.id)
    const companion = await binding()
    if (companion) await archiveClosedSeat(companion, committed, observed, currentClose, binding)
  }

  async function clearClosedBookmarks(
    work: WorkClient,
    committed: Thread,
    requestId: string,
    observed: ThreadSeat[] | null,
    currentClose: () => Promise<boolean>,
    cleanupRefused: (error: unknown) => void,
    errors: string[]
  ) {
    const id = committed.id
    try {
      for (const seat of await threadSeats(host(), undefined, true)) {
        if (seat.work?.kind !== 'workstream' || seat.work.workstreamId !== id) continue
        try {
          if (!(await currentClose()) || !closeSeatMatches(observed, seat, committed))
            throw new Error('close_cleanup_runtime_changed')
          if ((await host().getSessionWork?.(seat.scopeRef))?.workEtag !== seat.workEtag)
            throw new Error('close_cleanup_binding_changed')
          await writeThreadWork(host(), seat.scopeRef, { kind: 'none' }, seat.workEtag)
        } catch (error) {
          cleanupRefused(error)
          continue
        }
        try {
          await mail(
            work,
            id,
            seat.scopeRef,
            `Lance closed thread ${id}.`,
            `${requestId}:closed:${seat.scopeRef}`
          )
        } catch (error) {
          errors.push(reason(error))
        }
      }
    } catch (error) {
      cleanupRefused(error)
    }
  }

  async function closeProposals(work: WorkClient, committed: Thread, errors: string[]) {
    try {
      const { exchanges } = await readExchanges(work, committed, vestaScope(deps.c2))
      return openExchangeProposals(exchanges)
    } catch {
      errors.push('proposals_unavailable')
      return []
    }
  }

  async function composerOptions(project?: string) {
    const [{ roster, reportsCapability }, local] = await Promise.all([agents(project), projects()])
    const configured = local.find((p) => p.projectId === project)?.defaultAgentId
    const defaultAgent = roster.some((a) => a.agentId === configured)
      ? configured
      : reportsCapability
        ? (roster[0]?.agentId ?? null)
        : 'mable'
    return { agents: roster, projects: local, defaultAgent }
  }

  return {
    client,
    read,
    async steerProposal(
      id: string,
      scope: string,
      requestId: string,
      text: string,
      timeoutMs: number = C2_DEFAULTS.literalInputTimeoutMs
    ) {
      const work = await client()
      const current = await readThread(work, id)
      if (current.state !== 'open' || (await seatRecord(work, id)) !== scope)
        return { code: 'not_submitted', detail: { reason: 'thread_binding_changed' } } as const
      const opened = await sequenceThread(host(), id, () => openSeat(id, requestId))
      if (!opened.ok) {
        if (opened.outcome === 'unknown_outcome') throw new Error('thread_open_unconfirmed')
        return {
          code: 'not_submitted',
          detail: { reason: String(('reason' in opened && opened.reason) || opened.outcome) },
        } as const
      }
      const session = await liveSession(scope)
      if (!session)
        return { code: 'not_submitted', detail: { reason: 'thread_seat_unavailable' } } as const
      const fresh = await readThread(work, id)
      if (fresh.state !== 'open' || (await seatRecord(work, id)) !== scope)
        return { code: 'not_submitted', detail: { reason: 'thread_binding_changed' } } as const
      return steerC2Admission(
        host(),
        session,
        text,
        LANCE,
        requestId,
        async () => session.nodeId,
        timeoutMs
      )
    },
    async workspace(id: string, packetOnly = false) {
      const work = await client()
      const thread = await readThread(work, id)
      const binding = await readSeatRecord(work, thread.id)
      const bare = binding?.scope ?? null
      const [registry, seats] = await Promise.all([
        loadWrkqProjectRegistry(work),
        hrc && !packetOnly
          ? projectThreadSeats(
              hrc,
              new Set(bare ? [bare] : []),
              new Set(bare ? [] : [thread.id]),
              Date.now()
            )
          : [],
      ])
      const seat = bare
        ? seats.find((entry) => entry.scopeRef === bare)
        : rankedThreadSeats(seats.filter((entry) => entry.workstreamId === thread.id))[0]
      const scopeRef = seat?.scopeRef ?? bare
      const states: Record<string, string> = {
        'Remote seat': 'remote',
        Parked: 'parked',
        'Waiting on you': 'waiting',
        'No runtime': 'no_runtime',
        Working: 'working',
        'Seat idle': 'idle',
      }
      const projected = scopeRef
        ? {
            scopeRef,
            state:
              seat?.disposition === 'archived'
                ? 'archived'
                : seat
                  ? (states[threadSeatState(seat)] ?? 'no_runtime')
                  : 'no_runtime',
            canOpen: thread.state === 'open' && (Boolean(bare) || Boolean(seat?.session)),
          }
        : null
      const project = registry.find(
        (row) => row.id === thread.covers?.container || row.slug === thread.covers?.container
      )
      const detail = await workspaceDetail(
        work,
        thread,
        project?.slug ?? (binding?.coverageFromOwner ? null : (scopeRef?.split(':')[3] ?? null)),
        projected,
        (ref) => threadArtifactExists(work, thread, ref)
      )
      if (packetOnly) return detail
      const vesta = vestaScope(deps.c2)
      const [{ exchanges }, busy, ready] = await Promise.all([
        readExchanges(work, thread, vesta),
        observeVestaBusy(hrc, vesta),
        readyToComplete(work, thread, scopeRef, Boolean(bare)),
      ])
      return {
        ...detail,
        readyToComplete: ready,
        vesta: { exchanges: exchanges.length, latestState: exchanges[0]?.state ?? null, busy },
        attention: { ...detail.attention, openProposals: openExchangeProposals(exchanges).length },
      }
    },
    async list(includeFixtures = false) {
      const work = await client()
      const oldestClosed = Date.now() - THREAD_WINDOW_MS
      const threads = (await allThreads(work))
        .filter(
          (thread) =>
            thread.state === 'open' ||
            (thread.state === 'completed' && Date.parse(thread.completedAt ?? '') > oldestClosed)
        )
        .sort(
          (a, b) =>
            Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
            a.id.localeCompare(b.id, undefined, { numeric: true })
        )
      const visible = await visibleThreads(work, threads, includeFixtures)
      return visible.length ? visibleRows(work, visible) : []
    },
    async completed(cursor: string | null, includeFixtures: boolean) {
      const filter = includeFixtures ? 'include' : 'exclude'
      const boundary = workspaceCursor('completed', filter, cursor, completedBoundary)
      const work = await client()
      const completed: Thread[] = []
      let ownerCursor: string | undefined
      do {
        const page = await work.wrkq.task.list({
          kind: 'workstream',
          state: 'completed',
          summary: true,
          limit: 200,
          ...(ownerCursor ? { cursor: ownerCursor } : {}),
        })
        completed.push(...page.items)
        ownerCursor = page.nextCursor
      } while (ownerCursor)
      const candidates = completed
        .filter((thread) => !boundary || compareCompleted(thread, boundary) > 0)
        .sort(compareCompleted)
      const visible = await visibleThreads(work, candidates, includeFixtures)
      const page = visible.slice(0, 50)
      const last = page.at(-1)
      const rows = page.length ? await visibleRows(work, page) : []
      return {
        ok: true,
        threads: rows.map((row, index) => ({ ...row, outcome: page[index]?.outcome ?? null })),
        nextCursor:
          last && visible.length > page.length
            ? encodeWorkspaceCursor('completed', filter, {
                id: last.id,
                completedAt: last.completedAt ?? null,
              })
            : null,
      }
    },
    async detail(id: string) {
      const work = await client()
      const thread = await readThread(work, id)
      const [rows, coveredTasks] = await Promise.all([
        visibleRows(work, [thread]),
        mapLimit(thread.covers?.tasks ?? [], 8, async (taskId) => {
          try {
            const task = await work.wrkq.task.show({ task: taskId })
            return { id: taskId, title: task.title, state: task.state }
          } catch (error) {
            if (!missingThreadRecord(error)) throw error
            return { id: taskId, title: null, state: null }
          }
        }),
      ])
      return { ...rows[0], note: thread.description, outcome: thread.outcome ?? null, coveredTasks }
    },
    async creationOptions(project?: string) {
      const options = await composerOptions(project)
      return {
        ok: true,
        projects: options.projects.map(({ projectId, displayName, defaultAgentId }) => ({
          projectId,
          displayName,
          defaultAgentId,
        })),
        agents: options.agents.map(({ agentId, displayName, avatarUrl, role }) => ({
          agentId,
          displayName,
          ...(avatarUrl ? { avatarUrl } : {}),
          ...(role ? { role } : {}),
        })),
        defaultAgent: options.agents.some((agent) => agent.agentId === options.defaultAgent)
          ? (options.defaultAgent ?? null)
          : null,
      }
    },
    openNavigable(id: string, requestId: string) {
      const key = `mobile-open:${requestId}:${id}`
      const owner = deps.interfaceStore ?? deps
      return coalesceOpen(owner, key, async () => {
        const work = await client()
        const thread = await readThread(work, id)
        return sequenceThread(hrc ?? work, thread.id, () => openNavigable(thread.id, requestId))
      })
    },
    async openVestaNavigable(id: string, requestId: string) {
      if (!/^W-\d+$/.test(id)) throw new ThreadRequestError('not_a_workstream_id')
      const work = await client()
      const thread = await readThread(work, id)
      if (thread.id !== id) throw new ThreadRequestError('not_a_workstream_id')
      await requireFixtureMark(work, thread)
      return sequenceThread(hrc ?? work, id, () => openVestaNavigable(work, id, requestId))
    },
    async options(project?: string) {
      const [options, seats] = await Promise.all([composerOptions(project), bookmarks()])
      return {
        ok: true,
        ...options,
        seats,
        bookmarkAvailability: 'running_standing_seats',
      }
    },
    async createMobile({
      requestId,
      title,
      note,
      selectors,
      fixture,
    }: {
      requestId: string
      title: string
      note: string
      selectors?: { project: string; agent: string }
      fixture?: { purpose: string }
    }) {
      const work = await client()
      const key = createHash('sha256')
        .update(`mobile-thread-create:${requestId}`)
        .digest('hex')
        .slice(0, 32)
      // wrkq signs the create parameters. Include the form, selectors and fixture
      // purpose in the path so owner replay also covers fields outside task.create.
      const signature = createHash('sha256')
        .update(
          JSON.stringify([key, title, note, selectors?.project, selectors?.agent, fixture?.purpose])
        )
        .digest('hex')
        .slice(0, 32)
      const input = {
        title,
        kind: 'workstream' as const,
        state: 'open' as const,
        assigneePrincipalRef: LANCE,
        ...(fixture ? { labels: [THREAD_FIXTURE_LABEL] } : {}),
        principalRef: LANCE,
        idempotencyKey: key,
      }
      let thread: Thread
      let project = 'c2'
      let agent = 'vesta'
      let coverageFromOwner = true
      try {
        thread = await work.wrkq.task.create({
          ...input,
          path: createPath(title, `mobile-${signature}`),
          description: note,
        })
      } catch (error) {
        if (!selectors || !mobileCreateMismatch(error, key)) throw error
        const registry = await work.wrkq.project.listView({ limit: 500 })
        const covered = registry.items.find((entry) => entry.slug === selectors.project)
        if (!covered) throw error
        // This key already has a receipt. Reconstruct the old owner input
        // independently of today's local placement and agent picker.
        const submitSlug = createHash('sha256')
          .update(JSON.stringify([key, selectors.agent]))
          .digest('hex')
          .slice(0, 32)
        thread = await work.wrkq.task.create({
          ...input,
          path: createPath(title, submitSlug),
          description: note || title,
          covers: { container: covered.id },
        })
        project = selectors.project
        agent = selectors.agent
        coverageFromOwner = false
      }
      return sequenceThread(hrc ?? work, thread.id, async () => {
        if (fixture) {
          const result = coverageFromOwner
            ? await prepareCreatedFixture(work, thread, fixture.purpose)
            : await verifyLegacyFixture(work, thread, fixture.purpose)
          if (result) return result
          if (!coverageFromOwner && (await readThread(work, thread.id)).state !== 'open')
            return { ok: true, created: true, outcome: 'created', threadId: thread.id }
        }
        const scope = `agent:${agent}:project:${project}:task:${thread.id}`
        return finishOwnedCreate(work, thread, scope, key, {
          mobileInitial: true,
          coverageFromOwner,
        })
      })
    },
    async create(body: {
      requestId: string
      project?: string
      agent?: string
      prompt?: string
      title?: string
      seat?: string | null
      fixture?: { purpose: string }
    }) {
      const work = await client()
      const own = body.prompt !== undefined
      const project = body.seat ? body.seat.split(':')[3] : body.project
      if (!project) throw new ThreadRequestError('project_required')
      if (!body.seat && !(await projects()).some((p) => p.projectId === project))
        throw new ThreadRequestError('project_not_local')
      if (
        own &&
        (!body.agent || !(await agents(project)).roster.some((a) => a.agentId === body.agent))
      )
        throw new ThreadRequestError('agent_required')
      const title = own
        ? body.prompt?.trim().split(/\s+/).slice(0, 10).join(' ').slice(0, 100)
        : body.title?.trim()
      if (!title) throw new ThreadRequestError('title_or_prompt_required')
      // Lossless base36 encoding keeps the complete submit identity inside wrkq's slug limit.
      const submitSlug = BigInt(`0x${Buffer.from(body.requestId).toString('hex')}`).toString(36)
      const path = createPath(title, submitSlug)
      if (own && body.seat) throw new ThreadRequestError('own_seat_and_bookmark_are_exclusive')
      let existingId: string | undefined
      if (body.seat) {
        try {
          existingId = (await work.wrkq.task.show({ task: path })).id
        } catch (error) {
          if (!(error instanceof WorkRpcError) || !/NOT_FOUND/.test(error.domainCode ?? ''))
            throw error
        }
      }
      let newWorkEtag: number | undefined
      if (body.seat) {
        const check = await preflightSeat(body.seat, existingId)
        newWorkEtag = check.seat?.workEtag
        if (check.conflict)
          return {
            ok: false,
            outcome: 'seat_refused',
            reason: 'seat_on_open_thread',
            thread: check.conflict,
          }
      }
      const registryProjects = await work.wrkq.project.listView({ limit: 500 })
      const covered = registryProjects.items.find((p) => p.slug === project)
      if (!covered) throw new ThreadRequestError('project_unknown')
      const thread = await work.wrkq.task.create({
        path,
        title,
        description: body.prompt ?? '',
        kind: 'workstream',
        state: 'open',
        assigneePrincipalRef: LANCE,
        covers: { container: covered.id },
        ...(body.fixture ? { labels: [THREAD_FIXTURE_LABEL] } : {}),
        principalRef: LANCE,
        idempotencyKey: body.requestId,
      })
      if (body.fixture) {
        const result = await prepareCreatedFixture(work, thread, body.fixture.purpose)
        if (result) return result
      }
      if (own) {
        const scope = `agent:${body.agent}:project:${project}:task:${thread.id}`
        return finishOwnedCreate(work, thread, scope, body.requestId, {
          fixture: Boolean(body.fixture),
        })
      }
      if (body.seat) {
        try {
          await writeThreadWork(
            host(),
            body.seat,
            { kind: 'workstream', workstreamId: thread.id },
            newWorkEtag
          )
          await mail(
            work,
            thread.id,
            body.seat,
            `Lance put this seat on thread ${thread.id}: ${title}.`,
            `${body.requestId}:bind`
          )
        } catch (error) {
          return {
            ok: false,
            created: true,
            threadId: thread.id,
            outcome: 'seat_refused',
            reason: reason(error),
          }
        }
      }
      return { ok: true, created: true, outcome: 'created', threadId: thread.id }
    },
    async edit(
      selector: string,
      body: {
        requestId: string
        expectEtag: number
        title?: string
        note?: string
        seat?: string | null
      }
    ) {
      const work = await client()
      const thread = await readThread(work, selector)
      const id = thread.id
      if (body.seat !== undefined) await requireFixtureMark(work, thread)
      const own = await seatRecord(work, id)
      if (own && body.seat !== undefined) throw new ThreadRequestError('own_seat_cannot_change')
      let newWorkEtag: number | undefined
      if (body.seat) {
        const check = await preflightSeat(body.seat, id)
        newWorkEtag = check.seat?.workEtag
        if (check.conflict)
          return {
            ok: false,
            outcome: 'seat_refused',
            reason: 'seat_on_open_thread',
            thread: check.conflict,
          }
      }
      try {
        await work.wrkq.task.update({
          task: id,
          actor: LANCE,
          expectEtag: body.expectEtag,
          idempotencyKey: body.requestId,
          patch: {
            ...(body.title !== undefined ? { title: body.title } : {}),
            ...(body.note !== undefined ? { description: body.note } : {}),
          },
        })
      } catch (error) {
        if (error instanceof WorkRpcError && /CONFLICT/.test(error.domainCode ?? ''))
          return { ok: false, outcome: 'conflict', current: await read(id) }
        throw error
      }
      if (body.seat !== undefined) {
        try {
          for (const seat of await threadSeats(host(), undefined, true)) {
            if (
              seat.work?.kind !== 'workstream' ||
              seat.work.workstreamId !== id ||
              seat.scopeRef === body.seat
            )
              continue
            await writeThreadWork(host(), seat.scopeRef, { kind: 'none' }, seat.workEtag)
            await mail(
              work,
              id,
              seat.scopeRef,
              `Lance took this seat off thread ${id}.`,
              `${body.requestId}:unbind:${seat.scopeRef}`
            )
          }
          if (body.seat) {
            await writeThreadWork(
              host(),
              body.seat,
              { kind: 'workstream', workstreamId: id },
              newWorkEtag
            )
            await mail(
              work,
              id,
              body.seat,
              `Lance put this seat on thread ${id}.`,
              `${body.requestId}:bind`
            )
          }
        } catch (error) {
          return {
            ok: false,
            updated: true,
            outcome: 'seat_refused',
            reason: reason(error),
            thread: await read(id),
          }
        }
      }
      return { ok: true, outcome: 'updated', thread: await read(id) }
    },
    async open(selector: string, requestId: string) {
      const work = await client()
      const { id } = await readThread(work, selector)
      return coalesceOpen(hrc ?? work, id, () =>
        sequenceThread(hrc ?? work, id, () => openSeat(id, requestId))
      )
    },
    async reopen(selector: string, body: { requestId: string; expectEtag: number }) {
      const work = await client()
      const { id } = await readThread(work, selector)
      const key = createHash('sha256')
        .update(`c2-thread-reopen:${id}:${body.requestId}`)
        .digest('hex')
      return sequenceThread(hrc ?? work, id, async () => {
        const before = await readThread(work, id)
        const fresh = before.etag === body.expectEtag
        const conflict = async () =>
          ({ ok: false, outcome: 'conflict', current: await read(id) }) as const
        if (fresh && before.state !== 'completed') return conflict()
        let committed: Thread
        try {
          committed = await work.wrkq.task.update({
            task: id,
            actor: LANCE,
            expectEtag: body.expectEtag,
            idempotencyKey: `c2-reopen:${key}`,
            patch: { state: 'open' },
          })
        } catch (error) {
          if (error instanceof WorkRpcError && /CONFLICT/.test(error.domainCode ?? ''))
            return conflict()
          throw error
        }
        return resumeReopened(work, committed, `reopen:${key}`, fresh).catch(
          (error: unknown): ReopenResult => ({
            state: 'open',
            seat: knownRefusal(error) ? 'refused' : 'unconfirmed',
            reason: knownRefusal(error) ? reason(error) : 'resume_unconfirmed',
          })
        )
      })
    },
    async close(
      selector: string,
      body: { requestId: string; expectEtag: number; outcome?: string },
      workspace = false
    ) {
      const work = await client()
      const { id } = await readThread(work, selector)
      return sequenceThread(hrc ?? work, id, async () => {
        const thread = await readThread(work, id)
        if (
          workspace &&
          thread.state !== 'open' &&
          (thread.state !== 'completed' || thread.etag === body.expectEtag)
        )
          return { ok: false, outcome: 'conflict', current: await read(id) }
        const fresh = thread.state === 'open' && thread.etag === body.expectEtag
        const [observed, observedVesta] = await Promise.all([
          captureCloseSeats(fresh, () => observeCloseSeats(work, thread)),
          captureCloseSeats(fresh, async () => {
            const scope = await vestaCompanionRecord(work, id)
            return scope ? threadSeats(host(), scope) : []
          }),
        ])
        let committed: Thread
        try {
          committed = await work.wrkq.task.update({
            task: id,
            actor: LANCE,
            expectEtag: body.expectEtag,
            idempotencyKey: body.requestId,
            patch: {
              state: 'completed',
              ...(body.outcome !== undefined ? { outcome: body.outcome } : {}),
            },
          })
        } catch (error) {
          if (error instanceof WorkRpcError && /CONFLICT/.test(error.domainCode ?? ''))
            return { ok: false, outcome: 'conflict', current: await read(id) }
          throw error
        }
        const errors: string[] = []
        const cleanupErrors: string[] = []
        const currentClose = async () => {
          const current = await readThread(work, id)
          return (
            current.state === 'completed' &&
            current.completedAt === committed.completedAt &&
            current.etag === committed.etag
          )
        }
        const cleanupRefused = (error: unknown) => {
          const code = reason(error)
          cleanupErrors.push(code)
          errors.push(code)
        }
        if (observed.error) cleanupRefused(observed.error)
        if (observedVesta.error) cleanupRefused(observedVesta.error)
        let scope: string | null | undefined
        let cleanupEligible = true
        try {
          cleanupEligible = await currentClose()
        } catch (error) {
          cleanupRefused(error)
          cleanupEligible = false
        }
        if (cleanupEligible) {
          try {
            scope = await seatRecord(work, id)
          } catch (error) {
            cleanupRefused(error)
          }
        }
        if (!cleanupEligible) {
          if (!cleanupErrors.length) cleanupRefused('close_state_changed')
        } else if (scope) {
          try {
            await archiveClosedSeat(scope, committed, observed.seats, currentClose, () =>
              seatRecord(work, id)
            )
          } catch (error) {
            cleanupRefused(error)
          }
          try {
            await mail(
              work,
              id,
              `mable@${await projectFor(thread, scope)}:primary`,
              `Lance closed thread ${id}: ${thread.title}. Outcome: ${body.outcome ?? thread.outcome ?? ''}`,
              `${body.requestId}:close-note`,
              true
            )
          } catch (error) {
            errors.push(reason(error))
          }
        } else if (scope === null) {
          await clearClosedBookmarks(
            work,
            committed,
            body.requestId,
            observed.seats,
            currentClose,
            cleanupRefused,
            errors
          )
        }
        if (cleanupEligible) {
          try {
            await archiveClosedCompanion(work, committed, scope, observedVesta.seats, currentClose)
          } catch (error) {
            cleanupRefused(error)
          }
        }
        const threadResult = workspace
          ? { ...committed, note: committed.description, seatScopeRef: scope ?? null }
          : await read(id)
        const outstandingTasks = workspace
          ? (
              await mapLimit(committed.covers?.tasks ?? [], 5, async (taskId) => {
                try {
                  const task = await work.wrkq.task.show({ task: taskId })
                  return task.id === taskId && !TERMINAL.has(task.state)
                    ? { id: task.id, title: task.title, state: task.state }
                    : null
                } catch (error) {
                  if (!missingThreadRecord(error)) errors.push('outstanding_tasks_unavailable')
                  return null
                }
              })
            ).filter((task) => task !== null)
          : []
        const openProposals = workspace ? await closeProposals(work, committed, errors) : []
        return {
          ok: errors.length === 0,
          closed: true,
          outcome: errors.length ? 'seat_refused' : 'closed',
          reasons: errors,
          thread: threadResult,
          ...(workspace
            ? {
                cleanup: {
                  ok: cleanupErrors.length === 0,
                  ...(cleanupErrors[0] ? { reason: cleanupErrors[0] } : {}),
                },
                outstandingTasks,
                openProposals,
              }
            : {}),
        }
      })
    },
  }
}
