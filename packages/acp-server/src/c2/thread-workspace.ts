/**
 * The workspace detail: one read of a thread's covered tasks and their
 * reports, evidence outputs with resolved sources, progress, thoughts, the
 * timeline head and the attention counts the workspace view opens on.
 */
import type { WorkClient } from '@wrkq/client'
import { mapLimit } from './map-limit.js'
import {
  THREAD_FIXTURE_LABEL,
  isFixtureMark,
  loadThreadEvidence,
  outputText,
  progressDto,
  workspaceExtension,
} from './thread-extensions.js'
import { threadNoteAttachments } from './thread-note-images.js'
import {
  LANCE,
  TERMINAL,
  type Thread,
  coveredTaskIds,
  list,
  unlessMissing,
} from './thread-records.js'
import { recentComments, taskRecord, taskReport } from './thread-task-reports.js'
import { thoughtImageMetadata, threadAttachments } from './thread-thought-images.js'
import { timelineOrder } from './thread-timeline.js'
import {
  type Activity,
  type Envelope,
  type ReadComment,
  activityOrder,
  commentActivity,
  commentDto,
  envelopeActivity,
  firstLine,
  outputActivity,
  projectThought,
} from './thread-workspace-rows.js'
import {
  loadSourceEnvelopes,
  parseWorkspaceSource,
  sourceContext,
  sourceEnvelopeRefs,
} from './thread-workspace-sources.js'
import {
  TIMELINE_TASK_LIMIT,
  type TimelineProject,
  linkedTaskSummary,
  readWorkspaceTimeline,
  taskProject,
  threadTimeline,
} from './thread-workspace-timeline.js'

type Seat = { scopeRef: string; state: string; canOpen: boolean }

const automated = /(?:\bpreservation record\b|\bpreservation for\b|^\s*\[auto\]|^\s*`?prae\s)/i

/**
 * The newest substantive update from the working seat or a covered task's
 * assignee: a comment or envelope the seat wrote, longer than a one-liner and
 * not an automated record.
 */
function latestWorkingUpdate(
  timeline: Activity[],
  comments: ReadComment[],
  envelopes: Envelope[],
  seat: Seat | null,
  tasks: (Thread | null)[]
) {
  const fromWorkingSeat = new Set(
    comments
      .filter((comment) => seat && comment.scope === seat.scopeRef)
      .map((comment) => comment.id)
  )
  const scope = seat?.scopeRef.match(/^agent:([^:]+):project:([^:]+):task:(.+)$/)
  const handle = scope ? `${scope[1]}@${scope[2]}:${scope[3]}` : null
  for (const envelope of envelopes) {
    if (handle && (envelope.from.scopeRef === handle || envelope.from.scopeRef === seat?.scopeRef))
      fromWorkingSeat.add(envelope.id)
  }
  const assignees = new Set(tasks.map((task) => task?.assigneePrincipalRef).filter(Boolean))
  return (
    timeline.find(
      (item) =>
        item.author &&
        (fromWorkingSeat.has(item.ref) || assignees.has(item.author)) &&
        item.text.length > 80 &&
        !automated.test(firstLine(item.text))
    ) ?? null
  )
}

export async function workspaceDetail(
  work: WorkClient,
  thread: Thread,
  presentation: Promise<{
    project: string | null
    projects: readonly TimelineProject[]
    seat: Seat | null
  }>,
  artifactExists: (ref: string, task: Thread | undefined) => Promise<boolean>,
  paged = false,
  includeStatusInputs = false
) {
  const ids = coveredTaskIds(thread)
  const summary = paged ? linkedTaskSummary(work, thread) : null
  const overflowSummary =
    !paged && includeStatusInputs && ids.length > TIMELINE_TASK_LIMIT
      ? linkedTaskSummary(work, thread)
      : null
  const pagedTimeline = paged
    ? readWorkspaceTimeline(work, thread, null, includeStatusInputs)
    : null
  const outputIds = summary ? summary.then(({ active }) => active.map(({ id }) => id)) : ids
  const covered = Promise.resolve(outputIds).then((activeIds) =>
    mapLimit(activeIds.slice(0, summary ? 10 : TIMELINE_TASK_LIMIT), 5, (id) =>
      taskRecord(work, id)
    )
  )
  const [
    { project, projects, seat },
    comments,
    room,
    progressExt,
    loadedEvidence,
    fixture,
    actions,
    coveredTasks,
    linked,
    timelineHead,
    currentIds,
    overflow,
    noteAttachments,
  ] = await Promise.all([
    presentation,
    pagedTimeline
      ? pagedTimeline.then(({ comments, page }) => ({
          items: comments,
          hasMore: page.nextCursor !== null,
        }))
      : recentComments(work, thread.id, 250),
    unlessMissing(
      work.wrkq.room.logView({
        room: thread.roomLocator ?? thread.id,
        task: thread.id,
        limit: 100,
      })
    ),
    workspaceExtension(work, thread.id, 'progress'),
    loadThreadEvidence(work, thread),
    workspaceExtension(work, thread.id, 'fixture'),
    paged ? null : workspaceExtension(work, thread.id, 'actions'),
    covered,
    summary,
    pagedTimeline,
    outputIds,
    overflowSummary,
    threadNoteAttachments(work, thread),
  ])
  const tasks = coveredTasks
    .slice(0, 10)
    .map((task) => (paged && task && TERMINAL.has(task.state) ? null : task))
  const entries = loadedEvidence.outputs
  const visibleTasks = new Set(currentIds.slice(0, 10).filter((_, index) => !paged || tasks[index]))
  const window = entries
    .filter((entry) => entry.task === null || visibleTasks.has(entry.task))
    .sort((a, b) => b.reportedAt.localeCompare(a.reportedAt))
    .slice(0, 30)
  const progress = progressDto(progressExt)
  const envelopeIds = sourceEnvelopeRefs([
    ...window.map((entry) => entry.sources),
    progress?.sources ?? [],
  ])
  const sourceEnvelopes = paged ? undefined : await loadSourceEnvelopes(work, envelopeIds)
  const context = sourceContext(work, thread, sourceEnvelopes)
  const taskById = new Map(tasks.flatMap((task) => (task ? ([[task.id, task]] as const) : [])))
  for (const task of tasks) {
    if (task) context.reports.set(task.id, taskReport(work, task, seat?.scopeRef ?? null))
  }
  const resolve = async (value: unknown) => {
    const source = parseWorkspaceSource(value)
    if (!source || source.kind === 'revision') return null
    if (paged && source.kind !== 'url') return { ...source, label: outputText(source.label) }
    const resolved =
      source.kind === 'url'
        ? true
        : source.kind === 'artifact'
          ? await artifactExists(source.ref, taskById.get(source.ref.split(':', 1)[0] ?? ''))
          : source.kind === 'task_report'
            ? await context.hasTaskReport(source.ref)
            : Boolean(await context.read(source.kind, source.ref))
    return { ...source, label: outputText(source.label), resolved }
  }
  const resolveAll = async (values: unknown[], limit = 30) =>
    (await mapLimit(values.slice(0, limit), 5, resolve)).filter((source) => source !== null)
  const [rendered, progressSources] = await Promise.all([
    mapLimit(window, 5, async ({ build: _build, ...entry }) => ({
      ...entry,
      sources: await resolveAll(entry.sources),
    })),
    resolveAll(progress?.sources ?? []),
  ])
  const outputs = await mapLimit([...visibleTasks], 5, async (id) => {
    const task = taskById.get(id)
    return {
      task: {
        id,
        title: task ? outputText(task.title) : null,
        state: task?.state ?? null,
        assignee: task?.assigneePrincipalRef ?? null,
      },
      report: task ? ((await context.reports.get(id)) ?? null) : null,
      entries: rendered.filter((entry) => entry.task === id),
    }
  })
  const threadEntries = rendered.filter((entry) => entry.task === null)
  const attachments =
    !paged && comments.items.some((comment) => thoughtImageMetadata(comment))
      ? await threadAttachments(work, thread)
      : undefined
  const commentRows = paged
    ? comments.items
    : (
        await Promise.all(
          comments.items.map((comment) => projectThought(work, thread, comment, attachments))
        )
      ).filter((comment) => comment !== null)
  const thoughtRows = commentRows.filter((comment) => comment.createdByPrincipalRef === LANCE)
  const envelopes = (room?.items ?? []).filter((envelope) => envelope.taskId === thread.id)
  const timeline = [...commentRows.map(commentActivity), ...envelopes.map(envelopeActivity)].sort(
    activityOrder
  )
  const latest = progress
    ? null
    : latestWorkingUpdate(timeline, commentRows, envelopes, seat, tasks)
  const newer = progress
    ? [...timeline, ...entries.map(outputActivity)]
        .filter((item) => Date.parse(item.at) > Date.parse(progress.updatedAt))
        .sort(activityOrder)
    : []
  const progressRefs = new Set(progressSources.map((source) => source.ref))
  const system = timeline.filter(
    (item) => item.kind === 'system' && !progressRefs.has(item.ref) && item.ref !== latest?.ref
  )
  const outstandingTasks = (linked?.active ?? tasks).flatMap((task) =>
    task && !TERMINAL.has(task.state) ? [{ id: task.id, title: task.title, state: task.state }] : []
  )
  const tags = list(thread.meta['tags']).filter((tag): tag is string => typeof tag === 'string')
  const workspaceTimeline =
    timelineHead?.page.items ??
    threadTimeline(
      commentRows,
      coveredTasks.filter(
        (task): task is Thread =>
          task !== null && task.kind !== 'workstream' && task.state !== 'deleted'
      ),
      projects,
      entries,
      actions
    )
  const statusInputs = includeStatusInputs
    ? {
        tasks: (linked?.active ?? overflow?.active ?? coveredTasks).flatMap((task) =>
          task && !TERMINAL.has(task.state)
            ? [
                {
                  ...task,
                  project: 'project' in task ? task.project : taskProject(task.path, projects),
                },
              ]
            : []
        ),
        latest: timelineHead ? timelineHead.latestKey : lastUnpagedTimelineKey(workspaceTimeline),
      }
    : undefined
  return {
    v: 2,
    thread: {
      id: thread.id,
      title: thread.title,
      note: thread.description,
      ...(noteAttachments && { noteAttachments }),
      state: thread.state,
      outcome: thread.state === 'completed' ? (thread.outcome ?? null) : null,
      etag: thread.etag,
      project,
      seatScopeRef: seat?.scopeRef ?? null,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      completedAt: thread.completedAt ?? null,
      fixture: thread.labels.includes(THREAD_FIXTURE_LABEL) || isFixtureMark(fixture),
      tags,
    },
    seat,
    progress: progress && { ...progress, sources: progressSources },
    latest,
    newerActivity: { count: newer.length, latestAt: newer[0]?.at ?? null },
    thoughts: thoughtRows
      .sort((a, b) => activityOrder(commentActivity(a), commentActivity(b)))
      .slice(0, 20)
      .map((comment) => commentDto(comment)),
    timeline: workspaceTimeline,
    ...(statusInputs && { statusInputs }),
    ...(timelineHead &&
      linked && {
        doneCount: linked.doneCount,
        timelineRevision: timelineHead.page.timelineRevision,
        timelineNextCursor: timelineHead.page.nextCursor,
      }),
    outputs: [
      ...outputs,
      ...(threadEntries.length ? [{ task: null, report: null, entries: threadEntries }] : []),
    ],
    pins: await resolveAll(loadedEvidence.pins, loadedEvidence.pins.length),
    evidenceEtag: loadedEvidence.evidenceEtag,
    systemNotes: { count: system.length, latestAt: system[0]?.at ?? null },
    attention: {
      outstandingTasks,
      openProposals: 0,
    },
    readyToComplete: null,
    vesta: { exchanges: 0, latestState: null, busy: false },
    truncated: {
      thoughts: thoughtRows.length > 20 || comments.hasMore,
      outputs: entries.length > rendered.length,
      tasks: currentIds.length > 10,
      timeline: timelineHead
        ? timelineHead.page.nextCursor !== null
        : comments.hasMore || ids.length > TIMELINE_TASK_LIMIT,
    },
  }
}

function lastUnpagedTimelineKey(timeline: ReturnType<typeof threadTimeline>) {
  const last = [
    timeline.at(-1),
    ...timeline.map((row) => (row.kind === 'thought' ? row.children.at(-1) : undefined)),
  ]
    .filter((row) => row !== undefined)
    .sort(timelineOrder)
    .at(-1)
  if (!last) return undefined
  const ownerId = 'task' in last ? last.task.id : last.id
  return { at: last.at, kind: last.kind, ownerId }
}
