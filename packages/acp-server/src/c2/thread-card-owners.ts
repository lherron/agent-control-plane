import {
  type AnnotationRow,
  type AnswerAdmission,
  type AnswerAdmissionQuery,
  type Input,
  type OriginRowProof,
  type Refusal,
  type Row,
  type SeatRow,
  readScope,
  receiptKey,
  rowsOf,
  scopeOfSession,
  scopePredicate,
  sessionRefOf,
} from '@praesidium/c2-core'
import type { WorkClient } from '@wrkq/client'
import { buildScopeRef, parseScopeRef, parseSessionRef } from 'agent-scope'
import { HrcDomainError, isImmediateRoleChildScopeRef } from 'hrc-core'
import type { MemberContinuityItem, ReadMemberContinuitiesRequest } from 'hrc-sdk'
import type { AcpHrcClient } from '../deps.js'
import {
  READY_ROW_ID,
  canonicalCardAnnotation,
  canonicalCardOrigin,
  cardOrigin,
  isAskRecord,
  recognizedReadyRow,
} from './card-origins.js'
import { mapLimit } from './map-limit.js'
import { seatRecord, vestaCompanionRecord } from './thread-bindings.js'
import { projectThreadSeats, rankedThreadSeats } from './thread-projection.js'
import { type Thread, listWorkstreams, missingThreadRecord, readThread } from './thread-records.js'

const READ_CONCURRENCY = 8
const OWNER_READ_MS = 3_000

class OwnerReadTimeout extends Error {
  constructor() {
    super('member_read_timeout')
  }
}

export async function withinOwnerRead<T>(read: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new OwnerReadTimeout()), Math.max(0, deadline - Date.now()))
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Nodes that ran a read out of time. Later reads skip them and stay incomplete, so one node that is off
 * cannot hold up every read of the others. One background read at a time finds out when a node is back.
 */
const NODE_RETRY_MS = 5_000
const silentNodes = new WeakMap<AcpHrcClient, Map<string, { retryAt: number }>>()

function skipSilentNode(
  hrc: AcpHrcClient,
  node: string,
  selector: ReadMemberContinuitiesRequest | undefined
): boolean {
  const silent = silentNodes.get(hrc)
  const state = silent?.get(node)
  if (!silent || !state) return false
  if (selector && hrc.readMemberContinuities && Date.now() >= state.retryAt) {
    state.retryAt = Number.POSITIVE_INFINITY
    hrc
      .readMemberContinuities({ ...selector, nodes: node, limit: 1 })
      .then(({ peerStatus }) => peerStatus[node]?.state !== 'unreachable')
      .catch(() => false)
      .then((back) => {
        if (back) silent.delete(node)
        else state.retryAt = Date.now() + NODE_RETRY_MS
      })
  }
  return true
}

function noteSilentNode(hrc: AcpHrcClient, node: string): void {
  const silent = silentNodes.get(hrc) ?? new Map<string, { retryAt: number }>()
  silentNodes.set(hrc, silent)
  if (!silent.has(node)) silent.set(node, { retryAt: 0 })
}

const TASK_ID = /^T-\d+(?:\.[A-Za-z0-9._-]+)?$/
const THREAD_ID = /^W-\d+$/
type MemberWork = MemberContinuityItem['work']
type TaskSelector = NonNullable<ReadMemberContinuitiesRequest['tasks']>[number]
type RoleSelector = NonNullable<ReadMemberContinuitiesRequest['roleChildrenOf']>[number]
type TaskProjection = { coverageEtag: number; active: { id: string; project: string }[] }
type Head = NonNullable<AcpHrcClient['getSessionByContinuity']> extends (
  ...args: never[]
) => Promise<infer T>
  ? T
  : never

type Graph = {
  id: string
  working: string | null
  roots: string[]
  tasks: Map<string, TaskSelector>
  complete: boolean
  workingKnown: boolean
}

type Origin = {
  seat: SeatRow
  head: Head
  work: MemberWork
  record: AnnotationRow | null
  annotations: AnnotationRow[]
  deliverable: boolean
}

export type ThreadCardsInput = Input & {
  ownerReadComplete: boolean
  readyOrigins: ReadonlySet<string>
}

function missingContinuity(error: unknown): boolean {
  return (
    error instanceof HrcDomainError &&
    ['unknown_host_session', 'unknown_session'].includes(error.code)
  )
}

function exactTarget(sessionRef: string) {
  return parseSessionRef(canonicalCardOrigin(sessionRef))
}

export async function readCardReceipt(
  hrc: AcpHrcClient,
  sessionRef: string,
  requestId: string
): Promise<AnnotationRow | null | Refusal> {
  try {
    const target = exactTarget(sessionRef)
    const { ns, kind, id, subject } = receiptKey(sessionRef, requestId)
    const { annotations } = await hrc.listSessionAnnotations({ ...target, ns, kind, subject })
    return (
      annotations
        .map(canonicalCardAnnotation)
        .find(
          (row) =>
            row.sessionRef === canonicalCardOrigin(sessionRef) &&
            row.ns === ns &&
            row.kind === kind &&
            row.subject === subject &&
            row.id === id
        ) ?? null
    )
  } catch (error) {
    if (missingContinuity(error)) return null
    return { code: 'receipt_owner_unavailable' }
  }
}

async function readGraph(
  work: WorkClient,
  thread: Thread,
  projections: Promise<ReadonlyMap<string, TaskProjection>>
): Promise<Graph> {
  const [byThread, [working, companion]] = await Promise.all([
    projections,
    Promise.allSettled([seatRecord(work, thread.id), vestaCompanionRecord(work, thread.id)]),
  ])
  const projection = byThread.get(thread.id)
  const matched = projection?.coverageEtag === thread.etag
  const tasks = new Map<string, TaskSelector>()
  let complete = !thread.covers?.tasks?.length || matched
  for (const { id, project } of matched && projection ? projection.active : []) {
    if (!TASK_ID.test(id) || !/^[A-Za-z0-9._-]+$/.test(project)) {
      complete = false
      continue
    }
    tasks.set(id, { projectId: project, taskId: id })
  }
  const roots = [working, companion].flatMap((result) =>
    result.status === 'fulfilled' && result.value ? [result.value] : []
  )
  return {
    id: thread.id,
    working: working.status === 'fulfilled' ? working.value : null,
    roots,
    tasks,
    complete: complete && working.status === 'fulfilled' && companion.status === 'fulfilled',
    workingKnown: working.status === 'fulfilled',
  }
}

type TaskOriginIdentity = { taskId?: string | undefined; projectId?: string | undefined }

function taskActivity(work: WorkClient, graphs: readonly Graph[], deadline: number) {
  const active = new Map<string, string | null>()
  for (const graph of graphs) {
    for (const { taskId, projectId } of graph.tasks.values()) active.set(taskId, projectId)
  }
  return {
    async check(ids: readonly (string | undefined)[]): Promise<boolean> {
      const unknown = [
        ...new Set(
          ids.filter((id): id is string => id !== undefined && TASK_ID.test(id) && !active.has(id))
        ),
      ]
      if (!unknown.length) return true
      if (Date.now() >= deadline) return false
      try {
        const pending = work.wrkq.workstream.taskGraph({
          workstreamIds: [],
          originTaskIds: unknown,
        })
        const { activeOrigins } = await withinOwnerRead(pending, deadline)
        for (const id of unknown) active.set(id, null)
        for (const { id, project } of activeOrigins) active.set(id, project)
        return true
      } catch {
        return false
      }
    },
    permits({ taskId, projectId }: TaskOriginIdentity): boolean {
      return (
        taskId === undefined ||
        !TASK_ID.test(taskId) ||
        (projectId !== undefined && active.get(taskId) === projectId)
      )
    },
    permitsTag(id: string): boolean {
      return !TASK_ID.test(id) || typeof active.get(id) === 'string'
    },
  }
}

async function discover(
  hrc: AcpHrcClient,
  request: ReadMemberContinuitiesRequest,
  deadline: number
) {
  const items = new Map<string, MemberContinuityItem>()
  if (!hrc.readMemberContinuities) return { items, complete: false }
  let complete = true
  let cursor: string | undefined
  const consumed = new Set<string>()
  try {
    do {
      if (Date.now() >= deadline) throw new OwnerReadTimeout()
      const pending = hrc.readMemberContinuities({
        ...request,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      })
      const page = await withinOwnerRead(pending, deadline)
      complete &&= page.complete
      for (const item of page.items) {
        const key = canonicalCardOrigin(item.sessionRef)
        const previous = items.get(key)
        if (previous && previous.nodeId !== item.nodeId) {
          items.delete(key)
          consumed.add(key)
          complete = false
        } else if (!consumed.has(key)) {
          items.set(key, item)
        }
      }
      if (page.nextCursor && page.nextCursor === cursor) return { items, complete: false }
      cursor = page.nextCursor
    } while (cursor)
  } catch (error) {
    if (error instanceof OwnerReadTimeout && request.nodes && request.nodes !== 'local')
      noteSilentNode(hrc, request.nodes)
    complete = false
  }
  return { items, complete }
}

function workOf(head: Head): MemberWork {
  const { work } = head as Head & { work?: MemberWork }
  if (!work || !['none', 'task', 'workstream'].includes(work.kind))
    throw new Error('member_work_unavailable')
  return work
}

function homeOf(head: Head) {
  return (head as Head & { home?: { state: string; nodeId?: string | null } }).home
}

async function readOrigin(
  hrc: AcpHrcClient,
  sessionRef: string,
  node: string,
  candidate?: MemberContinuityItem
): Promise<Origin | null> {
  if (!hrc.getSessionByContinuity) throw new Error('member_head_unavailable')
  const target = exactTarget(sessionRef)
  try {
    const [head, listed] = await Promise.all([
      hrc.getSessionByContinuity(target),
      hrc.listSessionAnnotations(target),
    ])
    if (cardOrigin(head.continuity.scopeRef, head.continuity.laneRef) !== sessionRef)
      throw new Error('member_head_mismatch')
    const home = homeOf(head)
    if (!home || !['local', 'unbound', 'foreign'].includes(home.state))
      throw new Error('member_home_unavailable')
    if (
      candidate &&
      (candidate.nodeId !== (home.nodeId ?? node) ||
        candidate.hostSessionId !== head.generation.hostSessionId ||
        candidate.generation !== head.generation.generation)
    )
      throw new Error('member_head_changed')
    const deliverable = Boolean(
      node && (home.state === 'unbound' || (home.state === 'local' && home.nodeId === node))
    )
    const attention = deliverable ? await hrc.getSessionAttention(target) : undefined
    if (
      attention &&
      (attention.hostSessionId !== head.generation.hostSessionId ||
        attention.generation !== head.generation.generation)
    )
      throw new Error('member_attention_changed')
    const annotations = listed.annotations
      .map(canonicalCardAnnotation)
      .filter((row) => row.sessionRef === sessionRef && (row.ns === 'c2' || isAskRecord(row)))
    return {
      head,
      work: workOf(head),
      annotations,
      deliverable,
      record: annotations.find(isAskRecord) ?? null,
      seat: {
        scopeRef: target.scopeRef,
        sessionRef,
        node: home.nodeId ?? node,
        hostSessionId: head.generation.hostSessionId,
        generation: head.generation.generation,
        status: attention?.runtimeLive ? 'active' : 'inactive',
        runtimeId: attention?.runtimeLive ? `live:${attention.hostSessionId}` : null,
        attention: null,
      },
    }
  } catch (error) {
    if (missingContinuity(error)) return null
    throw error
  }
}

function roleOfRoot(origin: Origin, root: string) {
  const { scopeRef } = origin.seat
  return scopeRef === root || isImmediateRoleChildScopeRef(root, scopeRef, origin.head.identity)
}

function rowQualifies(row: Row, graph: Graph, dedicated: boolean) {
  if (!row.task) return dedicated
  if (THREAD_ID.test(row.task)) return row.task === graph.id
  return dedicated || graph.tasks.has(row.task)
}

function ordinaryCardsInput(input: Input): Input {
  const seats = input.seats.map((seat) => ({
    ...seat,
    sessionRef: canonicalCardOrigin(seat.sessionRef),
  }))
  const annotations = input.annotations.map(canonicalCardAnnotation)
  return {
    ...input,
    seats,
    annotations,
    ordinarySessionRefs: input.ordinarySessionRefs ?? [
      ...new Set([
        ...seats.map((seat) => seat.sessionRef),
        ...annotations.filter(isAskRecord).map(sessionRefOf),
      ]),
    ],
  }
}

export function ordinaryCardPredicate(observed: Input) {
  const input = ordinaryCardsInput(observed)
  const scope = readScope(input.annotations, input.vestaSeat ?? '')
  const allowedScope = scopePredicate(scope.allow)
  const origins = new Set(input.ordinarySessionRefs)
  return (sessionRef: string) => {
    const scopeRef = scopeOfSession(sessionRef)
    return origins.has(sessionRef) && (scopeRef === input.vestaSeat || allowedScope(scopeRef))
  }
}

export function unavailableCardsInput(input: Input): ThreadCardsInput {
  return {
    ...ordinaryCardsInput(input),
    ownerReadComplete: false,
    readyOrigins: new Set(),
    threadCoverage: {},
  }
}

export function readyOriginKey(sessionRef: string, task: string): string {
  return JSON.stringify([sessionRef, task])
}

type GraphRead = {
  items: Map<string, MemberContinuityItem>
  complete: boolean
}

function mergeDiscovery(reads: readonly GraphRead[]): GraphRead {
  const items = new Map<string, MemberContinuityItem>()
  const conflicts = new Set<string>()
  let complete = reads.every((read) => read.complete)
  for (const read of reads) {
    for (const [ref, item] of read.items) {
      const previous = items.get(ref)
      if (
        previous &&
        (previous.nodeId !== item.nodeId || previous.hostSessionId !== item.hostSessionId)
      ) {
        items.delete(ref)
        conflicts.add(ref)
        complete = false
      } else if (!conflicts.has(ref)) {
        items.set(ref, item)
      }
    }
  }
  return { items, complete }
}

async function readSelectors(
  hrc: AcpHrcClient,
  nodes: readonly string[],
  selectors: readonly ReadMemberContinuitiesRequest[]
): Promise<GraphRead> {
  const deadline = Date.now() + OWNER_READ_MS
  return mergeDiscovery(
    await Promise.all(
      nodes.map(async (node) => {
        if (skipSilentNode(hrc, node, selectors[0])) return { items: new Map(), complete: false }
        const pages: GraphRead[] = []
        for (let i = 0; i < selectors.length; i += 150) {
          const group = selectors.slice(i, i + 150)
          pages.push(
            await discover(
              hrc,
              {
                nodes: node,
                tasks: group.flatMap((part) => part.tasks ?? []),
                roleChildrenOf: group.flatMap((part) => part.roleChildrenOf ?? []),
                workstreamIds: group.flatMap((part) => part.workstreamIds ?? []),
              },
              deadline
            )
          )
        }
        return mergeDiscovery(pages)
      })
    )
  )
}

async function graphCandidates(
  hrc: AcpHrcClient,
  graphs: readonly Graph[],
  activity: ReturnType<typeof taskActivity>
): Promise<GraphRead> {
  if (!graphs.length) return { items: new Map(), complete: true }
  const peers = await withinOwnerRead(
    hrc.getStatus({ includeSessions: false }),
    Date.now() + OWNER_READ_MS
  )
    .then((status) => (status.node.peers ?? []).map((peer) => peer.nodeId))
    .catch(() => undefined)
  const nodes = [...new Set(['local', ...(peers ?? [])])]
  const tasks = new Map<string, TaskSelector>()
  const roots = new Map<string, RoleSelector>()
  for (const graph of graphs) {
    for (const task of graph.tasks.values()) tasks.set(task.taskId, task)
    for (const scopeRef of graph.roots) roots.set(scopeRef, { scopeRef })
  }
  const first = await readSelectors(hrc, nodes, [
    ...[...tasks.values()].map((task) => ({ tasks: [task] })),
    ...[...roots.values()].map((root) => ({ roleChildrenOf: [root] })),
    ...graphs.map((graph) => ({ workstreamIds: [graph.id] })),
  ])
  // Work is lane-local. An independently attached parent can give that lane's
  // role child a path even if HRC placed the child's scope on a different node.
  const attached = [...first.items.values()].filter(
    (origin) =>
      origin.work.kind === 'workstream' && !roots.has(origin.scopeRef) && !origin.identity.roleName
  )
  const attachmentRead = await activity.check(attached.map((origin) => origin.identity.taskId))
  const activeAttachments = attached.filter((origin) => activity.permits(origin.identity))
  const descendants = activeAttachments.length
    ? await readSelectors(
        hrc,
        nodes,
        activeAttachments.map(({ scopeRef, laneRef }) => ({
          roleChildrenOf: [{ scopeRef, laneRef }],
        }))
      )
    : { items: new Map(), complete: true }
  const result = mergeDiscovery([first, descendants])
  const originRead = await activity.check(
    [...result.items.values()].map((item) => item.identity.taskId)
  )
  for (const [ref, origin] of result.items) {
    if (!activity.permits(origin.identity)) result.items.delete(ref)
  }
  return {
    ...result,
    complete: peers !== undefined && result.complete && attachmentRead && originRead,
  }
}

function roleOfAttachment(origin: Origin, attached: readonly Origin[]) {
  return attached.some(
    (parent) =>
      origin.head.continuity.laneRef === parent.head.continuity.laneRef &&
      roleOfRoot(origin, parent.seat.scopeRef)
  )
}

function hasTaskIdentity(origin: Origin, graph: Graph) {
  const { taskId, projectId } = origin.head.identity
  return taskId !== undefined && graph.tasks.get(taskId)?.projectId === projectId
}

export async function readThreadCardGraphs(work: WorkClient, selected?: readonly Thread[]) {
  const threads = (
    selected ?? (await listWorkstreams(work, { state: 'open', summary: true }))
  ).filter((thread) => thread.state === 'open' && THREAD_ID.test(thread.id))
  const workstreamIds = threads.filter((thread) => thread.covers?.tasks?.length).map(({ id }) => id)
  const empty = new Map<string, TaskProjection>()
  const projections = workstreamIds.length
    ? work.wrkq.workstream
        .taskGraph({ workstreamIds })
        .then(({ workstreams }) => new Map(workstreams.map((row) => [row.workstreamId, row])))
        .catch(() => empty)
    : Promise.resolve(empty)
  return mapLimit(threads, READ_CONCURRENCY, (thread) => readGraph(work, thread, projections))
}

export async function joinThreadCards(
  hrc: AcpHrcClient,
  work: WorkClient,
  ordinary: Input | Promise<Input>,
  node: string,
  {
    selected,
    onlyOrigin,
    graphs: graphReads = readThreadCardGraphs(work, selected),
  }: {
    selected?: readonly Thread[] | undefined
    onlyOrigin?: string
    graphs?: ReturnType<typeof readThreadCardGraphs> | undefined
  }
): Promise<ThreadCardsInput> {
  const graphs = await graphReads
  const activity = taskActivity(work, graphs, Date.now() + OWNER_READ_MS)
  const found: GraphRead = onlyOrigin
    ? { items: new Map(), complete: true }
    : await graphCandidates(hrc, graphs, activity)
  const origins = new Map<string, Origin>()
  let complete = found.complete
  function readOrigins(refs: readonly string[]) {
    const deadline = Date.now() + OWNER_READ_MS
    return mapLimit(refs, READ_CONCURRENCY, async (ref) => {
      const candidate = found.items.get(ref)
      try {
        if (Date.now() >= deadline) {
          complete = false
          return
        }
        const observed = await withinOwnerRead(readOrigin(hrc, ref, node, candidate), deadline)
        if (observed) origins.set(ref, observed)
        else if (candidate) complete = false
      } catch {
        complete = false
      }
    })
  }
  const input = ordinaryCardsInput(await ordinary)
  const allowed = ordinaryCardPredicate(input)
  const tags = new Set(graphs.flatMap((graph) => [graph.id, ...graph.tasks.keys()]))
  const selectedRefs = new Set(found.items.keys())
  for (const row of input.annotations) {
    const ref = sessionRefOf(row)
    if (
      isAskRecord(row) &&
      allowed(ref) &&
      rowsOf(row.body).some((ask) => ask.task && tags.has(ask.task))
    )
      selectedRefs.add(ref)
  }
  if (onlyOrigin) {
    selectedRefs.clear()
    selectedRefs.add(onlyOrigin)
    const { scopeRef, laneRef } = exactTarget(onlyOrigin)
    const { agentId, projectId, taskId, roleName } = parseScopeRef(scopeRef)
    if (roleName && projectId) {
      const base = buildScopeRef({ agentId, projectId, ...(taskId ? { taskId } : {}) })
      selectedRefs.add(cardOrigin(base, laneRef))
    }
  }
  const identities = [...selectedRefs].map((ref) => ({
    ref,
    identity: found.items.get(ref)?.identity ?? parseScopeRef(exactTarget(ref).scopeRef),
  }))
  const originRead = await activity.check(identities.map(({ identity }) => identity.taskId))
  complete &&= originRead
  await readOrigins(
    identities.filter(({ identity }) => activity.permits(identity)).map(({ ref }) => ref)
  )
  const tagRead = await activity.check(
    [...origins.values()].flatMap((origin) => rowsOf(origin.record?.body).map((row) => row.task))
  )
  complete &&= tagRead
  const proofs: OriginRowProof[] = []
  const readyOrigins = new Set<string>()
  const coverage: NonNullable<Input['threadCoverage']> = {}
  for (const graph of graphs) {
    const attached = [...origins.values()].filter(
      (origin) => origin.work.kind === 'workstream' && origin.work.workstreamId === graph.id
    )
    const mightBeReady = [...origins.values()].some((origin) =>
      rowsOf(origin.record?.body).some((row) => row.id === READY_ROW_ID && row.task === graph.id)
    )
    let working = graph.working
    let readyKnown = graph.workingKnown
    if (!working && readyKnown && mightBeReady) {
      try {
        const seats = await projectThreadSeats(hrc, new Set(), new Set([graph.id]), Date.now())
        working =
          rankedThreadSeats(seats.filter((seat) => seat.workstreamId === graph.id))[0]?.scopeRef ??
          null
      } catch {
        readyKnown = false
      }
    }
    for (const origin of origins.values()) {
      const ref = origin.seat.sessionRef
      if (onlyOrigin && ref !== onlyOrigin) continue
      const linked =
        hasTaskIdentity(origin, graph) || graph.roots.some((root) => roleOfRoot(origin, root))
      const attachedHere = attached.includes(origin) || roleOfAttachment(origin, attached)
      const taskId = origin.head.identity.taskId
      const dedicated =
        linked ||
        (attachedHere && taskId !== undefined && (TASK_ID.test(taskId) || THREAD_ID.test(taskId)))
      const ready = recognizedReadyRow(graph.id, working, origin.record)
      if (ready) {
        readyOrigins.add(readyOriginKey(ref, graph.id))
      }
      for (const row of rowsOf(origin.record?.body)) {
        if (
          row.id === READY_ROW_ID &&
          (ready?.id === row.id || (!readyKnown && row.task === graph.id))
        )
          continue
        if (
          (!row.task || activity.permitsTag(row.task)) &&
          (linked || attachedHere || allowed(ref)) &&
          rowQualifies(row, graph, dedicated)
        )
          proofs.push({
            sessionRef: ref,
            rowId: row.id,
            threadIds: [graph.id],
            deliverable: origin.deliverable,
          })
      }
    }
    coverage[graph.id] = complete && graph.complete && readyKnown ? 'ready' : 'partial'
  }
  const seatRows = new Map(input.seats.map((seat) => [seat.sessionRef, seat]))
  const merged = new Map<string, OriginRowProof>()
  for (const proof of proofs) {
    const key = JSON.stringify([proof.sessionRef, proof.rowId])
    const prior = merged.get(key)
    if (prior) prior.threadIds.push(...proof.threadIds)
    else merged.set(key, proof)
  }
  for (const [ref, origin] of origins) {
    const previous = seatRows.get(ref)
    seatRows.set(
      ref,
      previous ? { ...origin.seat, attention: previous.attention ?? null } : origin.seat
    )
  }
  return {
    ...input,
    seats: [...seatRows.values()],
    annotations: [
      ...input.annotations.filter((row) => !origins.has(sessionRefOf(row))),
      ...[...origins.values()].flatMap((origin) => origin.annotations),
    ],
    originRows: [...merged.values()],
    threadCoverage: coverage,
    ownerReadComplete: complete && graphs.every((graph) => coverage[graph.id] === 'ready'),
    readyOrigins,
  }
}

export async function checkThreadCardAdmission(
  hrc: AcpHrcClient,
  work: WorkClient,
  ordinary: Input,
  node: string,
  query: AnswerAdmissionQuery
): Promise<AnswerAdmission | Refusal> {
  const sessionRef = canonicalCardOrigin(query.sessionRef)
  try {
    let selected: Thread[] | undefined
    if (query.threadId) {
      try {
        const thread = await readThread(work, query.threadId)
        selected = thread.id === query.threadId ? [thread] : []
      } catch (error) {
        if (!missingThreadRecord(error)) throw error
        selected = []
      }
    }
    // Do not use an ordinary cached record to verify an origin whose exact read failed.
    const base = ordinaryCardsInput(ordinary)
    const input = await joinThreadCards(
      hrc,
      work,
      {
        ...base,
        annotations: base.annotations.filter(
          (row) => sessionRefOf(row) !== sessionRef || !isAskRecord(row)
        ),
      },
      node,
      { selected, onlyOrigin: sessionRef }
    )
    const record =
      input.annotations.find((row) => isAskRecord(row) && sessionRefOf(row) === sessionRef) ?? null
    const rows: AnswerAdmission['rows'] = {}
    for (const rowId of query.rowIds) {
      const proof = input.originRows?.find(
        (row) => row.sessionRef === sessionRef && row.rowId === rowId
      )
      rows[rowId] = proof
        ? proof.deliverable
          ? 'allowed'
          : 'unaddressable'
        : input.ownerReadComplete
          ? 'denied'
          : 'unavailable'
    }
    return { record, rows }
  } catch {
    return { code: 'owner_unavailable' }
  }
}
