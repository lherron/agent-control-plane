/** What Lance reads about threads: the record, list rows, completed history, detail and the workspace. */
import type { WorkClient } from '@wrkq/client'
import { loadWrkqProjectRegistry } from '../handlers/agent-inspection.js'
import type { RequestLogFields } from '../routing/route-context.js'
import { callWorkstreamSeats } from '../seat-restart-client.js'
import { recognizedReadyRow } from './card-origins.js'
import type { C2Service } from './controller-host.js'
import { mapLimit } from './map-limit.js'
import { threadArtifactExists } from './thread-artifacts.js'
import { readSeatRecord, seatRecord } from './thread-bindings.js'
import type { ThreadContext } from './thread-context.js'
import {
  observeVestaBusy,
  openExchangeProposals,
  readExchanges,
  vestaScope,
} from './thread-exchanges.js'
import {
  THREAD_FIXTURE_LABEL,
  isFixtureMark,
  readThreadListExtensions,
  workspaceExtension,
} from './thread-extensions.js'
import { readThreadListSummaries, timeThreadListRead } from './thread-list-summary.js'
import { threadNoteAttachments } from './thread-note-images.js'
import { observeTrackedSeats } from './thread-observed-seat.js'
import {
  type ProjectedThreadSeat,
  THREAD_WINDOW_MS,
  desktopThreadSeatState,
  projectThreadSeats,
  rankedThreadSeats,
  readThreadSeatInventory,
  threadSeatState,
} from './thread-projection.js'
import {
  type Thread,
  type ThreadExtensionLookup,
  knownRefusal,
  listWorkstreams,
  missingThreadRecord,
  readThread,
  threadNoteManifest,
} from './thread-records.js'
import { threadStatus } from './thread-status.js'
import { encodeWorkspaceCursor, workspaceCursor } from './thread-workspace-cursor.js'
import { workspaceDetail } from './thread-workspace.js'

/** The thread record with its note and own-seat scope. */
export async function readThreadView(ctx: ThreadContext, id: string) {
  const work = await ctx.client()
  const thread = await readThread(work, id)
  return { ...thread, note: thread.description, seatScopeRef: await seatRecord(work, id) }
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

async function visibleRows(
  ctx: ThreadContext,
  work: WorkClient,
  threads: Thread[],
  view?: 'mobile' | 'desktop',
  shared?: {
    inventory: ReturnType<typeof readThreadSeatInventory>
    extensions: ThreadExtensionLookup | undefined
  }
) {
  const now = Date.now()
  const [owned, registry] = await Promise.all([
    mapLimit(threads, 8, (thread) => readSeatRecord(work, thread.id, shared?.extensions)),
    loadWrkqProjectRegistry(work),
  ])
  const hrc = ctx.host()
  const inventory = shared?.inventory ?? readThreadSeatInventory(hrc)
  const [seats, runtimeInventory] = await Promise.all([
    projectThreadSeats(
      hrc,
      new Set(owned.flatMap((binding) => (binding ? [binding.scope] : []))),
      new Set(threads.filter((_, index) => !owned[index]).map((thread) => thread.id)),
      now,
      inventory
    ),
    inventory,
  ])
  const byScope = new Map(seats.map((seat) => [seat.scopeRef, seat]))
  const bookmarks = new Set(seats.map((seat) => seat.workstreamId))
  const observed = view
    ? await observeTrackedSeats(
        hrc,
        threads
          .filter(
            (thread, index) => thread.state === 'open' && !owned[index] && !bookmarks.has(thread.id)
          )
          .map((thread) => thread.id),
        runtimeInventory
      )
    : undefined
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
    const observedSeat = observed?.get(thread.id)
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
      state: closed
        ? null
        : first
          ? view === 'desktop'
            ? desktopThreadSeatState(first)
            : threadSeatState(first)
          : observedSeat
            ? `Vesta tracking · ${observedSeat.state}`
            : 'No seat',
      ...(observedSeat && { observedSeat }),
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

async function visibleThreads(
  work: WorkClient,
  threads: Thread[],
  includeFixtures: boolean,
  extensions?: ThreadExtensionLookup
) {
  const visible = await mapLimit(threads, 8, async (thread) => {
    if ((await threadNoteManifest(work, thread, extensions)) === null) return false
    return (
      includeFixtures ||
      (!thread.labels.includes(THREAD_FIXTURE_LABEL) &&
        !isFixtureMark(
          extensions
            ? extensions(thread.id, 'fixture')
            : await workspaceExtension(work, thread.id, 'fixture')
        ))
    )
  })
  return threads.filter((_, index) => visible[index])
}

type ActiveBoundary = { id: string; createdAt: string }

function compareActive(a: ActiveBoundary, b: ActiveBoundary) {
  return (
    Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
    a.id.localeCompare(b.id, undefined, { numeric: true })
  )
}

function activeBoundary(value: unknown): ActiveBoundary | null {
  if (!value || typeof value !== 'object' || !('id' in value) || !('createdAt' in value))
    return null
  const { id, createdAt } = value
  return typeof id === 'string' &&
    /^[TW]-\d+$/.test(id) &&
    typeof createdAt === 'string' &&
    Number.isFinite(Date.parse(createdAt))
    ? { id, createdAt }
    : null
}

function withQuestions<T extends { id: string; state: string | null }>(
  row: T,
  cards: Awaited<ReturnType<ThreadCardsReader>> | undefined
) {
  return cards?.get(row.id)?.questions ? { ...row, state: 'Waiting on you' } : row
}

/** Open threads and those completed inside the window, oldest first. */
async function activeThreads(
  work: WorkClient,
  includeFixtures: boolean,
  extensionRead?: Promise<ThreadExtensionLookup | undefined>
) {
  const oldestClosed = Date.now() - THREAD_WINDOW_MS
  const [workstreams, extensions] = await Promise.all([
    listWorkstreams(work, extensionRead ? { summary: true } : {}),
    extensionRead,
  ])
  const threads = workstreams
    .filter(
      (thread) =>
        thread.state === 'open' ||
        (thread.state === 'completed' && Date.parse(thread.completedAt ?? '') > oldestClosed)
    )
    .sort(compareActive)
  return visibleThreads(work, threads, includeFixtures, extensions)
}

export async function listThreads(
  ctx: ThreadContext,
  includeFixtures = false,
  summary?: {
    readCards: ThreadCardsReader | undefined
    logFields: ((fields: RequestLogFields) => void) | undefined
    legacy?: boolean
  }
) {
  const work = await ctx.client()
  if (!summary || summary.legacy) {
    const visible = await activeThreads(work, includeFixtures)
    if (!visible.length) return []
    const [rows, cards] = await Promise.all([
      visibleRows(ctx, work, visible, 'mobile'),
      summary?.readCards?.(
        visible.filter((thread) => thread.state === 'open'),
        'list'
      ),
    ])
    return rows.map((row) => withQuestions(row, cards))
  }
  const extensionRead = timeThreadListRead(
    'threadListExtensionsMs',
    summary.logFields,
    readThreadListExtensions(work)
  ).catch(() => undefined)
  const visible = await timeThreadListRead(
    'threadListVisibilityMs',
    summary.logFields,
    activeThreads(work, includeFixtures, extensionRead)
  )
  if (!visible.length) return []
  const open = visible.filter((thread) => thread.state === 'open')
  const inventory = readThreadSeatInventory(ctx.host())
  const extensions = await extensionRead
  const [rows, result] = await Promise.all([
    timeThreadListRead(
      'threadListRowsMs',
      summary.logFields,
      visibleRows(ctx, work, visible, 'mobile', { inventory, extensions })
    ),
    open.length
      ? readThreadListSummaries(
          work,
          open,
          inventory,
          summary.readCards,
          summary.logFields,
          extensions
        )
      : undefined,
  ])
  const summaries = result?.summaries
  const available = [...(summaries?.values() ?? [])]
  summary.logFields?.({
    threadListOpenRows: open.length,
    threadListSummaryRows: available.filter((row) => row.summaryAvailability !== 'unavailable')
      .length,
    threadListPartialRows: available.filter((row) => row.summaryAvailability === 'partial').length,
  })
  return rows.map((row) => {
    const summary = summaries?.get(row.id)
    return summary
      ? {
          ...withQuestions(row, result?.cards),
          ...summary,
        }
      : row
  })
}

type ThreadCardsReader = C2Service['threadCards']

export async function activeThreadPage(
  ctx: ThreadContext,
  cursor: string | null,
  includeFixtures: boolean,
  readCards?: ThreadCardsReader
) {
  const filter = includeFixtures ? 'include' : 'exclude'
  const boundary = workspaceCursor('active', filter, cursor, activeBoundary)
  const work = await ctx.client()
  const rows = (await activeThreads(work, includeFixtures)).filter(
    (thread) => !boundary || compareActive(thread, boundary) > 0
  )
  const page = rows.slice(0, 50)
  const [visible, cards] = await Promise.all([
    page.length ? visibleRows(ctx, work, page, 'desktop') : [],
    readCards?.(page.filter((thread) => thread.state === 'open')),
  ])
  const last = page.at(-1)
  return {
    ok: true,
    threads: visible.map((row) => {
      const scoped = cards?.get(row.id)?.cards
      const status = row.closed ? 'ready' : (scoped?.status ?? 'unavailable')
      const answerable = new Set<string>()
      for (const entry of scoped?.entries ?? []) {
        if (!entry.actions.some((action) => action.kind === 'answer')) continue
        for (const question of entry.rows) {
          if (question.state === 'open' && !question.unavailable)
            answerable.add(JSON.stringify([entry.key.sessionRef, question.id]))
        }
      }
      return {
        ...row,
        decisions: { status, count: status === 'unavailable' ? null : answerable.size },
      }
    }),
    nextCursor:
      last && rows.length > page.length
        ? encodeWorkspaceCursor('active', filter, { id: last.id, createdAt: last.createdAt })
        : null,
  }
}

/** Completed history, newest completion first, paged by an opaque boundary cursor. */
export async function completedThreads(
  ctx: ThreadContext,
  cursor: string | null,
  includeFixtures: boolean
) {
  const filter = includeFixtures ? 'include' : 'exclude'
  const boundary = workspaceCursor('completed', filter, cursor, completedBoundary)
  const work = await ctx.client()
  const completed = await listWorkstreams(work, { state: 'completed', summary: true })
  const candidates = completed
    .filter((thread) => !boundary || compareCompleted(thread, boundary) > 0)
    .sort(compareCompleted)
  const visible = await visibleThreads(work, candidates, includeFixtures)
  const page = visible.slice(0, 50)
  const last = page.at(-1)
  const rows = page.length ? await visibleRows(ctx, work, page) : []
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
}

/** One list row with the note, outcome and covered tasks. */
export async function threadDetail(ctx: ThreadContext, id: string, readCards?: ThreadCardsReader) {
  const work = await ctx.client()
  const thread = await readThread(work, id)
  const [rows, coveredTasks, noteAttachments, cards] = await Promise.all([
    visibleRows(ctx, work, [thread]),
    mapLimit(thread.covers?.tasks ?? [], 8, async (taskId) => {
      try {
        const task = await work.wrkq.task.show({ task: taskId })
        return { id: taskId, title: task.title, state: task.state }
      } catch (error) {
        if (!missingThreadRecord(error)) throw error
        return { id: taskId, title: null, state: null }
      }
    }),
    threadNoteAttachments(work, thread),
    readCards?.([thread], 'detail'),
  ])
  return {
    ...(rows[0] && withQuestions(rows[0], cards)),
    note: thread.description,
    ...(noteAttachments && { noteAttachments }),
    outcome: thread.outcome ?? null,
    coveredTasks,
  }
}

/** The seat's unsent ready-to-complete ask for this thread, while the seat is still on it. */
async function readyToComplete(
  ctx: ThreadContext,
  work: WorkClient,
  thread: Thread,
  scopeRef: string | null,
  dedicated: boolean
) {
  const { hrc } = ctx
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
    const ready = recognizedReadyRow(thread.id, scopeRef, asks)
    if (!ready?.problem || !(await isBound())) return null
    return { rowId: ready.id, draftOutcome: ready.problem }
  } catch (error) {
    if (knownRefusal(error)) return null
    throw error
  }
}

const WORKSPACE_SEAT_STATES: Record<string, string> = {
  'Remote seat': 'remote',
  Parked: 'parked',
  'Session needs input': 'needs_input',
  'No runtime': 'no_runtime',
  Working: 'working',
  'Seat idle': 'idle',
}

async function workspacePresentation(
  ctx: ThreadContext,
  work: WorkClient,
  thread: Thread,
  packetOnly: boolean
) {
  const { hrc } = ctx
  const bindingRead = readSeatRecord(work, thread.id)
  const inventory = hrc && !packetOnly ? readThreadSeatInventory(hrc) : undefined
  const [binding, registry, seats, runtimeInventory] = await Promise.all([
    bindingRead,
    loadWrkqProjectRegistry(work),
    hrc && !packetOnly
      ? bindingRead.then((binding) =>
          projectThreadSeats(
            hrc,
            new Set(binding ? [binding.scope] : []),
            new Set(binding ? [] : [thread.id]),
            Date.now(),
            inventory
          )
        )
      : [],
    inventory,
  ])
  const bare = binding?.scope ?? null
  const seat = bare
    ? seats.find((entry) => entry.scopeRef === bare)
    : rankedThreadSeats(seats.filter((entry) => entry.workstreamId === thread.id))[0]
  const scopeRef = seat?.scopeRef ?? bare
  const projected = scopeRef
    ? {
        scopeRef,
        state:
          seat?.disposition === 'archived'
            ? 'archived'
            : seat
              ? (WORKSPACE_SEAT_STATES[threadSeatState(seat)] ?? 'no_runtime')
              : 'no_runtime',
        canOpen: thread.state === 'open' && (Boolean(bare) || Boolean(seat?.session)),
      }
    : null
  const project = registry.find(
    (row) => row.id === thread.covers?.container || row.slug === thread.covers?.container
  )
  return {
    project:
      project?.slug ?? (binding?.coverageFromOwner ? null : (scopeRef?.split(':')[3] ?? null)),
    projects: registry,
    seat: projected,
    runtimeInventory,
    dedicated: Boolean(bare),
    observedSeat:
      !projected && thread.state === 'open' && hrc && runtimeInventory
        ? observeTrackedSeats(hrc, [thread.id], runtimeInventory).then((rows) =>
            rows.get(thread.id)
          )
        : undefined,
  }
}

function workspaceBody(
  ctx: ThreadContext,
  work: WorkClient,
  thread: Thread,
  packetOnly: boolean,
  paged = false
) {
  const presentation = workspacePresentation(ctx, work, thread, packetOnly)
  return Promise.all([
    workspaceDetail(
      work,
      thread,
      presentation,
      (ref, task) => threadArtifactExists(work, thread, ref, task),
      paged,
      !packetOnly
    ),
    packetOnly
      ? null
      : presentation.then(({ seat, dedicated }) =>
          readyToComplete(ctx, work, thread, seat?.scopeRef ?? null, dedicated)
        ),
    presentation.then(({ observedSeat }) => observedSeat),
    presentation.then(({ runtimeInventory }) => runtimeInventory),
  ])
}

/** The workspace view; `packetOnly` skips seat projection and Vesta exchange reads. */
export async function threadWorkspace(
  ctx: ThreadContext,
  id: string,
  packetOnly = false,
  readCards?: ThreadCardsReader,
  paged = false
) {
  const work = await (packetOnly ? ctx.client() : ctx.client('thread-workspace'))
  const thread = await readThread(work, id)
  if (packetOnly) return (await workspaceBody(ctx, work, thread, true))[0]
  const vesta = vestaScope(ctx.deps.c2)
  const [
    [{ statusInputs, ...detail }, ready, observedSeat, inventory],
    { exchanges },
    busy,
    cards,
    seatRoster,
  ] = await Promise.all([
    workspaceBody(ctx, work, thread, false, paged),
    readExchanges(work, thread, vesta),
    observeVestaBusy(ctx.hrc, vesta),
    readCards?.([thread], 'detail'),
    (ctx.deps.workstreamSeats ?? callWorkstreamSeats)(thread.id),
  ])
  const threadCards = cards?.get(thread.id)
  const questions = threadCards?.questions || (ready ? 1 : 0)
  const status =
    statusInputs &&
    threadStatus(statusInputs.tasks, seatRoster.seats, inventory, questions, statusInputs.latest)
  return {
    ...detail,
    seat: questions && detail.seat ? { ...detail.seat, state: 'waiting' } : detail.seat,
    seatRoster,
    ...(status && { status }),
    readyToComplete: ready,
    ...(observedSeat && { observedSeat }),
    ...(cards && { cards: threadCards?.cards }),
    vesta: { exchanges: exchanges.length, latestState: exchanges[0]?.state ?? null, busy },
    attention: { ...detail.attention, openProposals: openExchangeProposals(exchanges).length },
  }
}
