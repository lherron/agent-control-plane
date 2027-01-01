/** What Lance reads about threads: the record, list rows, completed history, detail and the workspace. */
import type { WorkClient } from '@wrkq/client'
import { loadWrkqProjectRegistry } from '../handlers/agent-inspection.js'
import type { RequestLogFields } from '../routing/route-context.js'
import { callWorkstreamSeats } from '../seat-restart-client.js'
import type { C2Service } from './cards.js'
import { mapLimit } from './map-limit.js'
import { threadArtifactExists } from './thread-artifacts.js'
import { readSeatRecord, seatRecord } from './thread-bindings.js'
import type { ThreadContext } from './thread-context.js'
import {
  THREAD_FIXTURE_LABEL,
  isFixtureMark,
  readThreadListExtensions,
  workspaceExtension,
} from './thread-extensions.js'
import { threadNoteAttachments } from './thread-note-images.js'
import {
  type ProjectedThreadSeat,
  THREAD_WINDOW_MS,
  projectThreadSeats,
  rankedThreadSeats,
  threadSeatState,
} from './thread-projection.js'
import {
  type Thread,
  type ThreadExtensionLookup,
  listWorkstreams,
  missingThreadRecord,
  readThread,
  threadNoteManifest,
} from './thread-records.js'
import {
  completedStatus,
  openRowFields,
  readThreadStatuses,
  rowSummary,
  workspaceSeat,
  workspaceStatus,
} from './thread-status.js'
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

/**
 * List rows. The kernel's c2 module answers for open threads, HRC for completed ones' seats.
 */
async function visibleRows(
  ctx: ThreadContext,
  work: WorkClient,
  threads: Thread[],
  view: 'mobile' | 'desktop' = 'mobile',
  extensions?: ThreadExtensionLookup
) {
  const [bindings, registry, statuses] = await Promise.all([
    mapLimit(threads, 8, (thread) => readSeatRecord(work, thread.id, extensions)),
    loadWrkqProjectRegistry(work),
    readThreadStatuses(ctx, threads, 'list'),
  ])
  const rows = threads.map((thread, index) => ({ thread, binding: bindings[index] ?? null }))
  const seats = await completedSeats(
    ctx,
    rows.filter(({ thread }) => thread.state !== 'open')
  )
  const byProject = new Map(registry.map((project) => [project.id, project.slug]))
  for (const project of registry) byProject.set(project.slug, project.slug)

  return rows.map(({ thread, binding }) => {
    const own = binding?.scope ?? null
    const closed = thread.state !== 'open'
    const assigned = seats(thread.id, own)
    const fields = closed
      ? {
          state: null,
          seatKind: own ? 'own' : assigned.length ? 'bookmark' : 'none',
          canOpen: false,
          seats: assigned,
        }
      : openRowFields(statuses.get(thread.id), own, view)
    const times = [
      thread.createdAt,
      thread.updatedAt,
      ...fields.seats.flatMap(({ lastActivityAt }) => lastActivityAt ?? []),
    ]
    return {
      id: thread.id,
      title: thread.title,
      projectId:
        byProject.get(thread.covers?.container ?? '') ??
        (binding?.coverageFromOwner ? null : (own?.split(':')[3] ?? null)),
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      completedAt: thread.completedAt ?? null,
      lastActivityAt: new Date(Math.max(...times.map((at) => Date.parse(at)))).toISOString(),
      closed,
      ...fields,
      seats: fields.seats.map(({ scopeRef, runtimeStatus }) => ({
        scopeRef,
        agentId: scopeRef.split(':')[1] ?? '',
        laneRef: 'main',
        runtimeStatus,
      })),
      ...(view === 'mobile' && !closed && rowSummary(statuses.get(thread.id))),
    }
  })
}

/** The seats of completed threads, by thread: its own seat, or the standing seats still on it. */
async function completedSeats(
  ctx: ThreadContext,
  rows: { thread: Thread; binding: { scope: string } | null }[]
) {
  const seats = rows.length
    ? await projectThreadSeats(
        ctx.host(),
        new Set(rows.flatMap(({ binding }) => binding?.scope ?? [])),
        new Set(rows.flatMap(({ thread, binding }) => (binding ? [] : thread.id))),
        Date.now()
      )
    : []
  return (id: string, own: string | null): ProjectedThreadSeat[] =>
    own
      ? [
          seats.find((seat) => seat.scopeRef === own) ?? {
            scopeRef: own,
            agentId: own.split(':')[1] ?? '',
            laneRef: 'main',
            runtimeStatus: null,
          },
        ]
      : rankedThreadSeats(seats.filter((seat) => seat.workstreamId === id))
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

/** Open threads and those completed inside the window, oldest first. */
async function activeThreads(
  work: WorkClient,
  includeFixtures: boolean,
  extensionRead: Promise<ThreadExtensionLookup | undefined>
) {
  const oldestClosed = Date.now() - THREAD_WINDOW_MS
  const [workstreams, extensions] = await Promise.all([
    listWorkstreams(work, { summary: true }),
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

async function timed<T>(
  field: string,
  logFields: ((fields: RequestLogFields) => void) | undefined,
  read: Promise<T>
): Promise<T> {
  const start = performance.now()
  try {
    return await read
  } finally {
    logFields?.({ [field]: Math.round(performance.now() - start) })
  }
}

/** The phone's list. */
export async function listThreads(
  ctx: ThreadContext,
  includeFixtures = false,
  logFields?: (fields: RequestLogFields) => void
) {
  const work = await ctx.client()
  const extensionRead = timed(
    'threadListExtensionsMs',
    logFields,
    readThreadListExtensions(work)
  ).catch(() => undefined)
  const visible = await timed(
    'threadListVisibilityMs',
    logFields,
    activeThreads(work, includeFixtures, extensionRead)
  )
  if (!visible.length) return []
  const rows = await timed(
    'threadListRowsMs',
    logFields,
    visibleRows(ctx, work, visible, 'mobile', await extensionRead)
  )
  const count = (availability: string) =>
    rows.filter((row) => 'summaryAvailability' in row && row.summaryAvailability === availability)
      .length
  logFields?.({
    threadListOpenRows: rows.filter((row) => !row.closed).length,
    threadListSummaryRows: count('complete') + count('partial'),
    threadListPartialRows: count('partial'),
  })
  return rows
}

type ThreadCardsReader = C2Service['threadCards']

/** The Mac's list. */
export async function activeThreadPage(
  ctx: ThreadContext,
  cursor: string | null,
  includeFixtures: boolean,
  readCards?: ThreadCardsReader
) {
  const filter = includeFixtures ? 'include' : 'exclude'
  const boundary = workspaceCursor('active', filter, cursor, activeBoundary)
  const work = await ctx.client()
  const extensionRead = readThreadListExtensions(work).catch(() => undefined)
  const rows = (await activeThreads(work, includeFixtures, extensionRead)).filter(
    (thread) => !boundary || compareActive(thread, boundary) > 0
  )
  const page = rows.slice(0, 50)
  const [visible, cards] = await Promise.all([
    page.length ? visibleRows(ctx, work, page, 'desktop', await extensionRead) : [],
    readCards?.(page.filter((thread) => thread.state === 'open')),
  ])
  const last = page.at(-1)
  return {
    ok: true,
    threads: visible.map((row) => {
      const scoped = cards?.get(row.id)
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
export async function threadDetail(ctx: ThreadContext, id: string) {
  const work = await ctx.client()
  const thread = await readThread(work, id)
  const [rows, coveredTasks, noteAttachments] = await Promise.all([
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
  ])
  return {
    ...rows[0],
    note: thread.description,
    ...(noteAttachments && { noteAttachments }),
    outcome: thread.outcome ?? null,
    coveredTasks,
  }
}

/** The thread's project and working seat, and for an open thread the module's whole answer. */
async function workspacePresentation(ctx: ThreadContext, work: WorkClient, thread: Thread) {
  const open = thread.state === 'open'
  const [binding, registry, statuses] = await Promise.all([
    readSeatRecord(work, thread.id),
    loadWrkqProjectRegistry(work),
    readThreadStatuses(ctx, [thread], 'detail'),
  ])
  const own = binding?.scope ?? null
  const answer = statuses.get(thread.id)
  const seat = open
    ? workspaceSeat(answer, own)
    : ctx.hrc
      ? completedSeat((await completedSeats(ctx, [{ thread, binding }]))(thread.id, own)[0])
      : null
  const project = registry.find(
    (row) => row.id === thread.covers?.container || row.slug === thread.covers?.container
  )
  return {
    project:
      project?.slug ?? (binding?.coverageFromOwner ? null : (seat?.scopeRef.split(':')[3] ?? null)),
    projects: registry,
    seat,
    answer,
  }
}

function completedSeat(seat: ProjectedThreadSeat | undefined) {
  if (!seat) return null
  const state = seat.disposition === 'archived' ? 'archived' : threadSeatState(seat)
  return { scopeRef: seat.scopeRef, state, canOpen: false }
}

/** The workspace view. */
export async function threadWorkspace(
  ctx: ThreadContext,
  id: string,
  readCards?: ThreadCardsReader,
  paged = false
) {
  const work = await ctx.client('thread-workspace')
  const thread = await readThread(work, id)
  const presentation = workspacePresentation(ctx, work, thread)
  const [{ openTasks, last, ...detail }, { answer }, cards, seatRoster] = await Promise.all([
    workspaceDetail(
      work,
      thread,
      presentation,
      (ref, task, cited) => threadArtifactExists(work, thread, ref, task, cited),
      paged
    ),
    presentation,
    readCards?.([thread], 'detail'),
    (ctx.deps.workstreamSeats ?? callWorkstreamSeats)(thread.id),
  ])
  return {
    ...detail,
    seatRoster,
    ...(thread.state === 'open'
      ? workspaceStatus(answer, last)
      : { status: completedStatus(openTasks, last), readyToComplete: null }),
    ...(cards && { cards: cards.get(thread.id) }),
  }
}
