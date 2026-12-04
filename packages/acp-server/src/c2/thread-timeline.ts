export type TimelineCommentKey = {
  id: string
  at: string
} & (
  | { kind: 'thought' }
  | { kind: 'note'; thoughtRefs: readonly string[]; taskRefs: readonly string[] }
)

export type TimelineTaskKey = {
  id: string
  createdAt: string
  completedAt?: string | undefined
}

export function normalizeAt(at: string): string {
  const utc = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(at) ? `${at.replace(' ', 'T')}Z` : at
  const parsed = Date.parse(utc)
  return Number.isNaN(parsed) ? at : new Date(parsed).toISOString()
}

export function timelineOrder(a: { id: string; at: string }, b: { id: string; at: string }) {
  return a.at.localeCompare(b.at) || a.id.localeCompare(b.id)
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function timelineParents(
  comments: readonly TimelineCommentKey[],
  tasks: readonly TimelineTaskKey[],
  links: unknown
) {
  const thoughts = new Map(
    comments.filter((row) => row.kind === 'thought').map((row) => [row.id, row])
  )
  const notes = new Map(comments.filter((row) => row.kind === 'note').map((row) => [row.id, row]))
  const taskById = new Map(tasks.map((row) => [row.id, row]))
  const noteParents = new Map<string, string>()
  const taskParents = new Map<string, string | null>()
  const explicitThoughts = new Set<string>()
  const body = record(links)
  if (body['v'] === 1 && Array.isArray(body['links'])) {
    for (const raw of body['links']) {
      const { thought, tasks: targets, notes: noteIds } = record(raw)
      if (
        typeof thought !== 'string' ||
        !thoughts.has(thought) ||
        !Array.isArray(targets) ||
        !Array.isArray(noteIds)
      )
        continue
      explicitThoughts.add(thought)
      for (const id of targets) {
        if (typeof id === 'string' && taskById.has(id) && !taskParents.has(id))
          taskParents.set(id, thought)
      }
      for (const id of noteIds) {
        if (typeof id === 'string' && notes.has(id) && !noteParents.has(id))
          noteParents.set(id, thought)
      }
    }
  }

  const explicitTasks = new Set(taskParents.keys())
  for (const note of notes.values()) {
    if (noteParents.has(note.id)) continue
    const matches = new Set(note.thoughtRefs.filter((id) => thoughts.has(id)))
    if (matches.size !== 1) continue
    const parent = thoughts.get([...matches][0] ?? '')
    if (!parent || explicitThoughts.has(parent.id)) continue
    noteParents.set(note.id, parent.id)
    for (const id of new Set(note.taskRefs)) {
      const task = taskById.get(id)
      if (!task || explicitTasks.has(id) || !(Date.parse(task.createdAt) >= Date.parse(parent.at)))
        continue
      const current = taskParents.get(id)
      taskParents.set(id, current === undefined || current === parent.id ? parent.id : null)
    }
  }
  return { noteParents, taskParents }
}

type TimelineCursorBoundary = { id: string; at: string }
export type TimelinePosition = { before: TimelineCursorBoundary | null; parentId: string | null }

export type TimelineRowKey = TimelineCursorBoundary & {
  kind: 'thought' | 'note' | 'task_filed' | 'task_done'
  ownerId: string
}

type TimelinePlan = {
  roots: TimelineRowKey[]
  children: Map<string, TimelineRowKey[]>
}

export function planTimeline(
  comments: readonly TimelineCommentKey[],
  tasks: readonly TimelineTaskKey[],
  links: unknown
): TimelinePlan {
  const { noteParents, taskParents } = timelineParents(comments, tasks, links)
  const roots: TimelineRowKey[] = []
  const children = new Map<string, TimelineRowKey[]>()
  for (const comment of comments) {
    if (comment.kind === 'thought') children.set(comment.id, [])
  }

  function add(row: TimelineRowKey, parent: string | null | undefined) {
    const siblings = parent ? children.get(parent) : undefined
    const stream = siblings ?? roots
    stream.push(row)
  }

  for (const { id, at, kind } of comments) {
    add({ id, at, kind, ownerId: id }, noteParents.get(id))
  }
  for (const task of tasks) {
    const parent = taskParents.get(task.id)
    add(
      {
        id: `task_filed:${task.id}`,
        kind: 'task_filed',
        at: normalizeAt(task.createdAt),
        ownerId: task.id,
      },
      parent
    )
    if (task.completedAt) {
      add(
        {
          id: `task_done:${task.id}`,
          kind: 'task_done',
          at: normalizeAt(task.completedAt),
          ownerId: task.id,
        },
        parent
      )
    }
  }

  roots.sort(timelineOrder)
  for (const siblings of children.values()) siblings.sort(timelineOrder)
  return { roots, children }
}

const ROOT_ROWS = 20
const CHILD_ROWS = 20
const INLINE_ROWS = 20
const INLINE_ROWS_PER_THOUGHT = 10

function beforePage(rows: TimelineRowKey[], position: TimelinePosition, limit: number) {
  const { before, parentId } = position
  const boundary = before ? rows.findIndex((row) => timelineOrder(row, before) >= 0) : -1
  const end = boundary < 0 ? rows.length : boundary
  const start = Math.max(0, end - limit)
  const items = rows.slice(start, end)
  return {
    items,
    next:
      start > 0
        ? { parentId, before: items[0] ? { id: items[0].id, at: items[0].at } : before }
        : null,
  }
}

export function selectTimelinePage(plan: TimelinePlan, position: TimelinePosition) {
  const { parentId } = position
  const inline = new Map<string, ReturnType<typeof beforePage>>()
  if (parentId !== null) {
    const children = plan.children.get(parentId)
    return children ? { ...beforePage(children, position, CHILD_ROWS), inline } : null
  }

  const roots = beforePage(plan.roots, position, ROOT_ROWS)
  let inlineBudget = INLINE_ROWS
  for (const root of [...roots.items].reverse()) {
    const children = plan.children.get(root.id)
    if (!children?.length) continue
    const page = beforePage(
      children,
      { parentId: root.id, before: null },
      Math.min(INLINE_ROWS_PER_THOUGHT, inlineBudget)
    )
    inlineBudget -= page.items.length
    inline.set(root.id, page)
  }
  return { ...roots, inline }
}
