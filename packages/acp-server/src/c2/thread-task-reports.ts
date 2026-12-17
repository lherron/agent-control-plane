/**
 * A covered task's report: the assignee's completion comment, the corrections
 * after it, and the rulings recorded on the task or in its room.
 */
import type { WorkClient } from '@wrkq/client'
import { type Thread, unlessMissing } from './thread-records.js'
import { normalizeAt } from './thread-timeline.js'
import { type ReadComment, commentDto, firstLine } from './thread-workspace-rows.js'

type OwnerComment = {
  id: string
  body: string
  created_at: string
  updated_at?: string
  etag: number
  created_by_principal_ref?: string
  created_by_scope_ref?: string
  meta?: string
  task_id: string
}

const ruling = /^(?:Grade (?:PASS|FAIL)|Ruling)\b/i

function isRuling(text: string): boolean {
  return ruling.test(firstLine(text))
}

export async function taskRecord(work: WorkClient, id: string): Promise<Thread | null> {
  const task = await unlessMissing(work.wrkq.task.show({ task: id }))
  return task?.id === id ? task : null
}

/** The task's newest comments, with their author scope and parsed metadata. */
export async function recentComments(work: WorkClient, id: string, limit: number) {
  const page = await work.call<{ items: OwnerComment[]; next_cursor?: string }>(
    'wrkq.comment.listView',
    { task: id, desc: true, limit }
  )
  const items = page.items
    .filter((comment) => comment.task_id === id)
    .map(
      (comment): ReadComment => ({
        id: comment.id,
        body: comment.body,
        createdAt: normalizeAt(comment.created_at),
        updatedAt: comment.updated_at,
        etag: comment.etag,
        ...(comment.created_by_principal_ref
          ? { createdByPrincipalRef: comment.created_by_principal_ref }
          : {}),
        scope: comment.created_by_scope_ref,
        meta: parseCommentMeta(comment.meta),
      })
    )
  return { items, hasMore: Boolean(page.next_cursor) }
}

function parseCommentMeta(value: string | undefined): unknown {
  if (value === undefined) return undefined
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

export type TaskReport = Awaited<ReturnType<typeof taskReport>>

export async function taskReport(work: WorkClient, task: Thread, seatScope: string | null) {
  const completionAt = Date.parse(task.completedAt ?? '')
  const [comments, room] = await Promise.all([
    recentComments(work, task.id, 250),
    unlessMissing(
      work.wrkq.room.logView({ room: task.roomLocator ?? task.id, task: task.id, limit: 80 })
    ),
  ])
  const assignee = task.assigneePrincipalRef
  const isAssignee = (comment: ReadComment) => {
    const scopeMatches = task.claimedScope
      ? comment.scope === task.claimedScope
      : !comment.scope || comment.scope.endsWith(`:task:${task.id}`)
    return Boolean(assignee && comment.createdByPrincipalRef === assignee && scopeMatches)
  }
  const scoped = comments.items.sort(
    (a, b) =>
      Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
      b.id.localeCompare(a.id, undefined, { numeric: true })
  )
  const completion = scoped.find(
    (comment) =>
      Date.parse(comment.createdAt) <= completionAt &&
      !isRuling(comment.body) &&
      (!assignee || isAssignee(comment))
  )
  const corrections = scoped.filter(
    (comment) =>
      Date.parse(comment.createdAt) > completionAt &&
      !isRuling(comment.body) &&
      (isAssignee(comment) || Boolean(seatScope && comment.scope === seatScope))
  )
  const rulings = [
    ...scoped.filter((comment) => isRuling(comment.body)).map((comment) => comment.id),
    ...(room?.items ?? [])
      .filter((envelope) => envelope.taskId === task.id && isRuling(envelope.body))
      .map((envelope) => envelope.id),
  ].map((ref) => ({ kind: 'review' as const, ref, label: 'Ruling', resolved: true }))
  return {
    completion: completion ? commentDto(completion, true) : null,
    corrections: corrections.map((c) => commentDto(c, true)),
    rulings,
  }
}
