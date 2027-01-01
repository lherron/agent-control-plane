/**
 * The workspace timeline of thoughts, notes and linked-task actions: the
 * unpaged tree built from loaded rows, the paged owner read, the done page,
 * and the coverage fence that refuses a cursor once the thread changed.
 */
import type { WorkClient } from '@wrkq/client'
import {
  type Extension,
  type WorkspaceOutput,
  loadThreadEvidence,
  outputText,
} from './thread-extensions.js'
import { LANCE, type Thread, ThreadRequestError, record } from './thread-records.js'
import { attachedThoughtRefs, thoughtImageMetadata } from './thread-thought-images.js'
import {
  type TimelineCommentKey,
  type TimelinePosition,
  type TimelineRowKey,
  normalizeAt,
  planTimeline,
  selectTimelinePage,
  timelineOrder,
  timelineParents,
} from './thread-timeline.js'
import { encodeWorkspaceCursor, workspaceCursor } from './thread-workspace-cursor.js'
import { type ReadComment, commentDto, projectThought } from './thread-workspace-rows.js'

type TimelineNote = ReturnType<typeof commentDto> & { kind: 'note' }
type TimelineTask = { id: string; title: string; project: string | null; state: string }
type TimelineTaskAction = { id: string; at: string; task: TimelineTask } & (
  | { kind: 'task_filed' }
  | { kind: 'task_done'; evidence: { title: string; build: string } | null }
)
type TimelineAction = TimelineNote | TimelineTaskAction
type TimelineThought = ReturnType<typeof commentDto> & {
  kind: 'thought'
  children: TimelineAction[]
  childrenNextCursor?: string | null
}
export type TimelineProject = { path: string; slug: string }

export function taskProject(path: string, projects: readonly TimelineProject[]) {
  let best: TimelineProject | undefined
  for (const project of projects) {
    if (
      project.path &&
      project.path.length > (best?.path.length ?? 0) &&
      path.startsWith(`${project.path}/`)
    )
      best = project
  }
  return best?.slug ?? null
}

export const TIMELINE_TASK_LIMIT = 50

function timelineEvidence(outputs: WorkspaceOutput[]) {
  const latest = new Map<string, WorkspaceOutput>()
  for (const output of outputs) {
    if (!output.task) continue
    const previous = latest.get(output.task)
    if (!previous || normalizeAt(output.reportedAt) > normalizeAt(previous.reportedAt))
      latest.set(output.task, output)
  }
  return new Map(
    [...latest].map(([id, { title, build, delivered }]) => [
      id,
      { title, build: build ?? delivered },
    ])
  )
}

/** The whole timeline tree from rows already loaded, for clients that do not page. */
export function threadTimeline(
  comments: ReadComment[],
  tasks: Thread[],
  projects: readonly TimelineProject[],
  outputs: WorkspaceOutput[],
  links: Extension | null
) {
  const thoughts = new Map<string, TimelineThought>()
  const notes = new Map<string, TimelineNote>()
  for (const comment of comments) {
    if (comment.createdByPrincipalRef === LANCE) {
      thoughts.set(comment.id, { ...commentDto(comment), kind: 'thought', children: [] })
    } else {
      notes.set(comment.id, { ...commentDto(comment), kind: 'note' })
    }
  }

  const commentKeys: TimelineCommentKey[] = [
    ...[...thoughts.values()].map(({ id, at }) => ({ id, at, kind: 'thought' as const })),
    ...[...notes.values()].map(({ id, at, body }) => ({
      id,
      at,
      kind: 'note' as const,
      thoughtRefs: body.match(/\bC-\d+\b/g) ?? [],
      taskRefs: body.match(/\bT-\d+(?:\.[\w-]+)?\b/g) ?? [],
    })),
  ]
  const { noteParents, taskParents } = timelineParents(commentKeys, tasks, links?.body)
  const timeline: (TimelineThought | TimelineAction)[] = [...thoughts.values()]
  const place = (action: TimelineAction, parentId: string | null | undefined) => {
    const parent = parentId ? thoughts.get(parentId) : undefined
    if (parent) parent.children.push(action)
    else timeline.push(action)
  }

  const evidence = timelineEvidence(outputs)
  for (const owner of tasks) {
    const task = {
      id: owner.id,
      title: outputText(owner.title),
      state: owner.state,
      project: taskProject(owner.path, projects),
    }
    const parent = taskParents.get(task.id)
    place(
      { kind: 'task_filed', id: `task_filed:${task.id}`, at: normalizeAt(owner.createdAt), task },
      parent
    )
    if (owner.completedAt) {
      place(
        {
          kind: 'task_done',
          id: `task_done:${task.id}`,
          at: normalizeAt(owner.completedAt),
          task,
          evidence: evidence.get(task.id) ?? null,
        },
        parent
      )
    }
  }
  for (const note of notes.values()) place(note, noteParents.get(note.id))
  for (const thought of thoughts.values()) thought.children.sort(timelineOrder)
  return timeline.sort(timelineOrder)
}

function timelinePosition(value: unknown): (TimelinePosition & { revision: string }) | null {
  const { parentId, before, revision } = record(value)
  if (
    typeof revision !== 'string' ||
    !revision ||
    !(parentId === null || (typeof parentId === 'string' && /^C-\d+$/.test(parentId)))
  )
    return null
  if (before === null && parentId !== null) return { parentId, before, revision }
  const { id, at } = record(before)
  return typeof id === 'string' &&
    id.length <= 160 &&
    typeof at === 'string' &&
    Number.isFinite(Date.parse(at))
    ? { parentId, before: { id, at }, revision }
    : null
}

function checkWorkstreamCoverage(thread: Thread, workstreamId: string, coverageEtag: number) {
  if (workstreamId !== thread.id || coverageEtag !== thread.etag)
    throw new ThreadRequestError('cursor_changed', 409)
}

export async function linkedTaskSummary(work: WorkClient, thread: Thread) {
  const { workstreams } = await work.wrkq.workstream.taskSummary({ workstreamIds: [thread.id] })
  const summary = workstreams.find((row) => row.workstreamId === thread.id)
  if (!summary) throw new ThreadRequestError('cursor_changed', 409)
  checkWorkstreamCoverage(thread, summary.workstreamId, summary.coverageEtag)
  return summary
}

export async function workspaceDone(work: WorkClient, thread: Thread, cursor: string | null) {
  const page = await work.wrkq.workstream.taskDone({
    workstreamId: thread.id,
    ...(cursor === null ? {} : { cursor }),
  })
  checkWorkstreamCoverage(thread, page.workstreamId, page.coverageEtag)
  return { items: page.items, nextCursor: page.nextCursor ?? null }
}

export async function readWorkspaceTimeline(
  work: WorkClient,
  thread: Thread,
  cursor: string | null,
  evidenceRead = loadThreadEvidence(work, thread)
) {
  // Awaited last; a refusal before that must not leave its failure unhandled.
  evidenceRead.catch(() => undefined)
  const position = workspaceCursor('timeline', thread.id, cursor, timelinePosition)
  const keys = await work.wrkq.workstream.timelineKeys({ workstreamId: thread.id })
  checkWorkstreamCoverage(thread, keys.workstreamId, keys.coverageEtag)
  const revision = keys.sourceRevision
  if (position && position.revision !== revision)
    throw new ThreadRequestError('cursor_changed', 409)

  const attachments = new Map(keys.attachments.map((attachment) => [attachment.id, attachment]))
  const comments = keys.comments.flatMap((comment): TimelineCommentKey[] => {
    const { id, createdAt, createdByPrincipalRef, thoughtRefs, taskRefs } = comment
    const at = normalizeAt(createdAt)
    if (createdByPrincipalRef !== LANCE) return [{ id, at, kind: 'note', thoughtRefs, taskRefs }]
    const meta = thoughtImageMetadata(comment)
    return meta === null || (meta && !attachedThoughtRefs(thread, id, meta, attachments))
      ? []
      : [{ id, at, kind: 'thought' }]
  })
  const plan = planTimeline(comments, keys.tasks, keys.actionLinks)
  const page = selectTimelinePage(plan, position ?? { parentId: null, before: null })
  if (!page) throw new ThreadRequestError('invalid_cursor')

  const commentIds = new Set<string>()
  const taskIds = new Set<string>()
  for (const row of [...page.items, ...[...page.inline.values()].flatMap(({ items }) => items)]) {
    const ids = row.kind === 'thought' || row.kind === 'note' ? commentIds : taskIds
    ids.add(row.ownerId)
  }
  const hydrated = await work.wrkq.workstream.timelineRows({
    workstreamId: thread.id,
    sourceRevision: revision,
    commentIds: [...commentIds],
    taskIds: [...taskIds],
  })
  if (hydrated.sourceRevision !== revision) throw new ThreadRequestError('cursor_changed', 409)
  const projected = (
    await Promise.all(
      hydrated.comments.map((comment) => projectThought(work, thread, comment, attachments))
    )
  ).filter((comment): comment is ReadComment => comment !== null)
  const byComment = new Map(projected.map((comment) => [comment.id, comment]))
  const byTask = new Map(hydrated.tasks.map((row) => [row.id, row]))
  const evidence = timelineEvidence((await evidenceRead).outputs)

  function nextCursor(next: TimelinePosition | null) {
    return next ? encodeWorkspaceCursor('timeline', thread.id, { ...next, revision }) : null
  }

  function action(row: TimelineRowKey): TimelineAction {
    if (row.kind === 'note') {
      const comment = byComment.get(row.ownerId)
      if (!comment) throw new ThreadRequestError('cursor_changed', 409)
      return { ...commentDto(comment), kind: 'note' }
    }
    const task = byTask.get(row.ownerId)
    if (!task || row.kind === 'thought') throw new ThreadRequestError('cursor_changed', 409)
    const { id, at, kind } = row
    const base = {
      id,
      at,
      task: {
        id: task.id,
        title: outputText(task.title),
        project: task.project,
        state: task.state,
      },
    }
    return kind === 'task_done'
      ? { ...base, kind, evidence: evidence.get(task.id) ?? null }
      : { ...base, kind }
  }

  const items = page.items.map((row): TimelineThought | TimelineAction => {
    if (row.kind !== 'thought') return action(row)
    const thought = byComment.get(row.ownerId)
    if (!thought) throw new ThreadRequestError('cursor_changed', 409)
    const inline = page.inline.get(row.id)
    return {
      ...commentDto(thought),
      kind: 'thought',
      children: inline?.items.map(action) ?? [],
      childrenNextCursor: nextCursor(inline?.next ?? null),
    }
  })
  return {
    comments: projected,
    latestKey: [plan.roots.at(-1), ...[...plan.children.values()].map((rows) => rows.at(-1))]
      .filter((row) => row !== undefined)
      .sort(timelineOrder)
      .at(-1),
    page: {
      items,
      nextCursor: nextCursor(page.next),
      timelineRevision: revision,
      parentId: position?.parentId ?? null,
    },
  }
}
