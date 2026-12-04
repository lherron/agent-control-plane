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
import { mapLimit } from './hrc-adapter.js'
import { seatRecord, vestaCompanionRecord } from './thread-bindings.js'
import { projectThreadSeats, rankedThreadSeats } from './thread-projection.js'
import { type Thread, listWorkstreams, missingThreadRecord, readThread } from './thread-records.js'

const READ_CONCURRENCY = 8
const OWNER_READ_MS = 3_000
const SNAPSHOT_PEER_READ_MS = 750
// The local graph and origin reads share this budget. Leave time for the
// workspace response within the mobile detail latency target.
const DETAIL_READ_MS = 800

class OwnerReadTimeout extends Error {
  constructor() {
    super('member_read_timeout')
  }
}

export function cardsDisplayDeadline(view: 'detail' | 'drawer') {
  return Date.now() + (view === 'detail' ? DETAIL_READ_MS : OWNER_READ_MS)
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
const TASK_ID = /^T-\d+(?:\.[A-Za-z0-9._-]+)?$/
const THREAD_ID = /^W-\d+$/
type MemberWork = MemberContinuityItem['work']
type TaskSelector = NonNullable<ReadMemberContinuitiesRequest['tasks']>[number]
type RoleSelector = NonNullable<ReadMemberContinuitiesRequest['roleChildrenOf']>[number]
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

function exactTask(task: Thread): TaskSelector | undefined {
  const projectId = task.path.split('/')[0]
  return projectId && /^[A-Za-z0-9._-]+$/.test(projectId) && TASK_ID.test(task.id)
    ? { projectId, taskId: task.id }
    : undefined
}

function taskReaders(work: WorkClient) {
  const tasks = new Map<string, Promise<Thread>>()
  const children = new Map<string, Promise<{ ids: string[]; complete: boolean }>>()
  function get(id: string) {
    let pending = tasks.get(id)
    if (!pending) {
      pending = work.wrkq.task.show({ task: id })
      tasks.set(id, pending)
    }
    return pending
  }
  async function collect(
    nextPage: (
      cursor: string | undefined
    ) => Promise<{ ids: string[]; cursor?: string | undefined }>
  ) {
    const ids: string[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    try {
      do {
        const page = await nextPage(cursor)
        ids.push(...page.ids)
        cursor = page.cursor
        if (cursor && seen.has(cursor)) return { ids, complete: false }
        if (cursor) seen.add(cursor)
      } while (cursor)
      return { ids, complete: true }
    } catch {
      return { ids, complete: false }
    }
  }
  function ordinary(id: string) {
    return collect(async (cursor) => {
      const page = await work.wrkq.task.findListView({
        type: 't',
        parentTask: id,
        state: 'all',
        sort: 'id',
        limit: 100,
        ...(cursor ? { cursor } : {}),
      })
      return {
        cursor: page.next_cursor,
        ids: page.items
          .filter(
            (row) => row.parent_task_id === id && row.state !== 'deleted' && TASK_ID.test(row.id)
          )
          .map((row) => row.id),
      }
    })
  }
  function ordinaryChildren(id: string) {
    let pending = children.get(id)
    if (!pending) {
      pending = ordinary(id)
      children.set(id, pending)
    }
    return pending
  }
  return { get, ordinaryChildren }
}

async function readGraph(
  work: WorkClient,
  thread: Thread,
  reader: ReturnType<typeof taskReaders>
): Promise<Graph> {
  const bindings = Promise.allSettled([
    seatRecord(work, thread.id),
    vestaCompanionRecord(work, thread.id),
  ])
  let complete = true
  const tasks = new Map<string, TaskSelector>()
  const seen = new Set<string>()
  let next = thread.covers?.tasks ?? []
  while (next.length) {
    const batch = next.filter((id) => {
      if (seen.has(id)) return false
      seen.add(id)
      return true
    })
    next = (
      await mapLimit(batch, READ_CONCURRENCY, async (id) => {
        try {
          const task = await reader.get(id)
          const identity = task.id === id && exactTask(task)
          if (task.state === 'deleted') return []
          if (!identity) {
            complete = false
            return []
          }
          tasks.set(task.id, identity)
          // A named assignment has no ordinary or named children in WRKQ.
          if (task.subtaskOwner) return []
          // Task show includes every named child; ordinary children use a
          // separate parent edge and still need a paged owner read.
          const named = (task.subtasks ?? [])
            .filter((row) => row.state !== 'deleted' && TASK_ID.test(row.id))
            .map((row) => row.id)
            .sort()
          const descendants = await reader.ordinaryChildren(id)
          complete &&= descendants.complete
          return [...descendants.ids, ...named]
        } catch (error) {
          if (!missingThreadRecord(error)) complete = false
          return []
        }
      })
    ).flat()
  }
  const [working, companion] = await bindings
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

async function discover(
  hrc: AcpHrcClient,
  request: ReadMemberContinuitiesRequest,
  deadline: number,
  onTimeout?: () => void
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
    if (error instanceof OwnerReadTimeout) onTimeout?.()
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

export function unavailableCardsInput(input: Input, ids: readonly string[] = []): ThreadCardsInput {
  return {
    ...ordinaryCardsInput(input),
    ownerReadComplete: false,
    readyOrigins: new Set(),
    threadCoverage: Object.fromEntries(ids.map((id) => [id, 'unavailable'])),
  }
}

export function readyOriginKey(sessionRef: string, task: string): string {
  return JSON.stringify([sessionRef, task])
}

type GraphRead = {
  items: Map<string, MemberContinuityItem>
  complete: boolean
}

export type SnapshotPeerDiscovery = {
  skipped: ReadonlySet<string>
  onTimeout(node: string): void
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
  selectors: readonly ReadMemberContinuitiesRequest[],
  deadline = Date.now() + OWNER_READ_MS,
  snapshotPeers?: SnapshotPeerDiscovery
): Promise<GraphRead> {
  const peerDeadline = Date.now() + SNAPSHOT_PEER_READ_MS
  return mergeDiscovery(
    await Promise.all(
      nodes.map(async (node) => {
        const boundedPeer = node === 'local' ? undefined : snapshotPeers
        if (boundedPeer?.skipped.has(node)) return { items: new Map(), complete: false }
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
              boundedPeer ? Math.min(deadline, peerDeadline) : deadline,
              boundedPeer && (() => boundedPeer.onTimeout(node))
            )
          )
          if (boundedPeer?.skipped.has(node)) break
        }
        return mergeDiscovery(pages)
      })
    )
  )
}

async function graphCandidates(
  hrc: AcpHrcClient,
  graphs: readonly Graph[],
  localDisplayDeadline?: number,
  snapshotPeers?: SnapshotPeerDiscovery
): Promise<GraphRead> {
  if (!graphs.length) return { items: new Map(), complete: true }
  // Thread detail and drawer read local questions. The member-cards feed remains federated.
  const peers =
    localDisplayDeadline !== undefined
      ? []
      : await withinOwnerRead(hrc.getStatus({ includeSessions: false }), Date.now() + OWNER_READ_MS)
          .then((status) => (status.node.peers ?? []).map((peer) => peer.nodeId))
          .catch(() => undefined)
  const nodes = [...new Set(['local', ...(peers ?? [])])]
  const tasks = new Map<string, TaskSelector>()
  const roots = new Map<string, RoleSelector>()
  for (const graph of graphs) {
    for (const task of graph.tasks.values()) tasks.set(task.taskId, task)
    for (const scopeRef of graph.roots) roots.set(scopeRef, { scopeRef })
  }
  const first = await readSelectors(
    hrc,
    nodes,
    [
      ...[...tasks.values()].map((task) => ({ tasks: [task] })),
      ...[...roots.values()].map((root) => ({ roleChildrenOf: [root] })),
      ...graphs.map((graph) => ({ workstreamIds: [graph.id] })),
    ],
    localDisplayDeadline,
    snapshotPeers
  )
  // Work is lane-local. An independently attached parent can give that lane's
  // role child a path even if HRC placed the child's scope on a different node.
  const attached = [...first.items.values()].filter(
    (origin) =>
      origin.work.kind === 'workstream' && !roots.has(origin.scopeRef) && !origin.identity.roleName
  )
  const descendants = attached.length
    ? await readSelectors(
        hrc,
        nodes,
        attached.map(({ scopeRef, laneRef }) => ({ roleChildrenOf: [{ scopeRef, laneRef }] })),
        localDisplayDeadline,
        snapshotPeers
      )
    : { items: new Map(), complete: true }
  const result = mergeDiscovery([first, descendants])
  return { ...result, complete: peers !== undefined && result.complete }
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

const DETAIL_GRAPH_HINT_LIMIT = 16

export type DetailGraphHints = Map<string, Graph>

function rememberDetailGraph(hints: DetailGraphHints, id: string, graph: Graph | undefined) {
  hints.delete(id)
  if (!graph?.complete) return
  if (hints.size >= DETAIL_GRAPH_HINT_LIMIT) {
    const oldest = hints.keys().next().value
    if (oldest !== undefined) hints.delete(oldest)
  }
  hints.set(id, graph)
}

function sameSelectors(previous: Graph, current: Graph): boolean {
  return (
    previous.id === current.id &&
    previous.roots.length === current.roots.length &&
    previous.roots.every((root, index) => root === current.roots[index]) &&
    previous.tasks.size === current.tasks.size &&
    [...previous.tasks].every(([id, task]) => current.tasks.get(id)?.projectId === task.projectId)
  )
}

export async function readThreadCardGraphs(work: WorkClient, selected?: readonly Thread[]) {
  const readers = taskReaders(work)
  const threads = selected ?? (await listWorkstreams(work, { summary: true }))
  return mapLimit(
    threads.filter((thread) => thread.state === 'open' && THREAD_ID.test(thread.id)),
    READ_CONCURRENCY,
    (thread) => readGraph(work, thread, readers)
  )
}

type JoinedCardsOptions = {
  snapshotPeers?: SnapshotPeerDiscovery | undefined
  readGraphs?: (() => ReturnType<typeof readThreadCardGraphs>) | undefined
}

export async function joinThreadCards(
  hrc: AcpHrcClient,
  work: WorkClient,
  ordinary: Input | Promise<Input>,
  node: string,
  selected?: readonly Thread[],
  onlyOrigin?: string,
  localDisplayDeadline?: number,
  detailGraphHints?: DetailGraphHints,
  options?: JoinedCardsOptions
): Promise<ThreadCardsInput> {
  const detailThread = selected?.length === 1 ? selected[0] : undefined
  const hintId = localDisplayDeadline !== undefined && !onlyOrigin ? detailThread?.id : undefined
  const previous = hintId && detailGraphHints?.get(hintId)
  // The hint only schedules an early owner read. This request still rebuilds
  // the graph and can use that observation only after verifying its selectors.
  const early = previous
    ? graphCandidates(hrc, [previous], localDisplayDeadline).catch(() => undefined)
    : undefined
  const graphReads = options?.readGraphs?.() ?? readThreadCardGraphs(work, selected)
  const graphs = await (localDisplayDeadline === undefined
    ? graphReads
    : withinOwnerRead(graphReads, localDisplayDeadline))
  const current = graphs[0]
  if (hintId && detailGraphHints) rememberDetailGraph(detailGraphHints, hintId, current)
  const reused =
    previous && current?.complete && sameSelectors(previous, current) ? await early : undefined
  const found: GraphRead = onlyOrigin
    ? { items: new Map(), complete: true }
    : (reused ?? (await graphCandidates(hrc, graphs, localDisplayDeadline, options?.snapshotPeers)))
  const origins = new Map<string, Origin>()
  let complete = found.complete
  function readOrigins(refs: readonly string[]) {
    const deadline = localDisplayDeadline ?? Date.now() + OWNER_READ_MS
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
  // The fresh graph and discovery already select these exact continuities.
  // Only the additional ordinary origins need to wait for the ordinary snapshot.
  const scopedOrigins =
    hintId && detailGraphHints ? readOrigins([...found.items.keys()]) : undefined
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
  await scopedOrigins
  const refs = [...selectedRefs]
  await readOrigins(scopedOrigins ? refs.filter((ref) => !found.items.has(ref)) : refs)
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
        if (localDisplayDeadline !== undefined && Date.now() >= localDisplayDeadline)
          throw new OwnerReadTimeout()
        const read = projectThreadSeats(hrc, new Set(), new Set([graph.id]), Date.now())
        const seats = await (localDisplayDeadline === undefined
          ? read
          : withinOwnerRead(read, localDisplayDeadline))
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
      if (ready) readyOrigins.add(readyOriginKey(ref, graph.id))
      for (const row of rowsOf(origin.record?.body)) {
        if (
          row.id === READY_ROW_ID &&
          (ready?.id === row.id || (!readyKnown && row.task === graph.id))
        )
          continue
        if ((linked || attachedHere || allowed(ref)) && rowQualifies(row, graph, dedicated))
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
      selected,
      sessionRef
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
