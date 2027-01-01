/**
 * The workspace activity feed: the thread's owner history, newest first,
 * merged with its evidence outputs and progress entries, paged by a cursor
 * fenced on the history watermark and both extension etags.
 */
import type { WorkClient } from '@wrkq/client'
import {
  loadThreadEvidence,
  outputText,
  progressDto,
  workspaceExtension,
} from './thread-extensions.js'
import { type Thread, ThreadRequestError, record, unlessMissing } from './thread-records.js'
import { normalizeAt } from './thread-timeline.js'
import { encodeWorkspaceCursor, workspaceCursor } from './thread-workspace-cursor.js'
import {
  type Activity,
  activityOrder,
  commentActivity,
  envelopeActivity,
  outputActivity,
  projectThought,
} from './thread-workspace-rows.js'

type History = {
  id: number
  task_id?: string
  timestamp: string
  resource_id?: string
  event_type: string
  principal_ref?: string
  scope_ref?: string
  etag?: number
  payload?: string
}

function readHistory(work: WorkClient, id: string, cursor?: string) {
  return work.call<{ items: History[]; next_cursor?: string }>('wrkq.history.listView', {
    target: id,
    limit: 100,
    ...(cursor ? { cursor } : {}),
  })
}

function historyBefore(id: number): string {
  return Buffer.from(
    JSON.stringify({ sort_fields: ['id'], last_values: [id], last_id: String(id) })
  ).toString('base64')
}

/** The event's change payload; null when it is not valid JSON. */
function historyPayload(event: History): Record<string, unknown> | null {
  try {
    return record(JSON.parse(event.payload ?? '{}'))
  } catch {
    return null
  }
}

/** The outcome most recently set on the task before history event `before`. */
async function precedingOutcome(work: WorkClient, id: string, before: number) {
  let cursor: string | undefined = historyBefore(before)
  do {
    const page = await readHistory(work, id, cursor)
    for (const event of page.items) {
      if (
        event.id >= before ||
        (event.task_id && event.task_id !== id) ||
        !['task.updated', 'task.outcome_set', 'task.created'].includes(event.event_type)
      )
        continue
      const change = historyPayload(event)
      if (change && Object.hasOwn(change, 'outcome')) return change['outcome']
    }
    cursor = page.next_cursor
  } while (cursor)
  return null
}

function activityCursor(value: unknown) {
  const { owner, index, extensionIndex, watermark, progressEtag, evidenceEtag, outputsFence } =
    record(value)
  if (
    !(owner === null || (typeof owner === 'string' && owner.length <= 512)) ||
    typeof index !== 'number' ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index > 100 ||
    typeof extensionIndex !== 'number' ||
    !Number.isSafeInteger(extensionIndex) ||
    extensionIndex < 0 ||
    typeof watermark !== 'number' ||
    !Number.isSafeInteger(watermark) ||
    watermark < 0 ||
    typeof progressEtag !== 'number' ||
    typeof evidenceEtag !== 'number' ||
    !(outputsFence === undefined || typeof outputsFence === 'string')
  )
    return null
  return {
    owner,
    index,
    extensionIndex,
    watermark,
    progressEtag,
    evidenceEtag,
    outputsFence: typeof outputsFence === 'string' ? outputsFence : '',
  }
}

export async function workspaceActivity(work: WorkClient, thread: Thread, cursor: string | null) {
  const position = workspaceCursor('activity', thread.id, cursor, activityCursor)
  const [first, progressExt, loadedEvidence, room] = await Promise.all([
    readHistory(
      work,
      thread.id,
      position?.owner ?? (position ? historyBefore(position.watermark + 1) : undefined)
    ),
    workspaceExtension(work, thread.id, 'progress'),
    loadThreadEvidence(work, thread),
    unlessMissing(
      work.wrkq.room.logView({ room: thread.roomLocator ?? thread.id, task: thread.id, limit: 1 })
    ),
  ])
  const progressEtag = progressExt?.etag ?? 0
  const evidenceEtag = loadedEvidence.evidenceEtag
  const outputsFence = loadedEvidence.outputsFence
  if (
    position &&
    (position.progressEtag !== progressEtag ||
      position.evidenceEtag !== evidenceEtag ||
      (position.outputsFence !== '' && position.outputsFence !== outputsFence))
  )
    throw new ThreadRequestError('cursor_changed', 409)
  const progress = progressDto(progressExt)
  const synthetic = [
    ...loadedEvidence.outputs.map(outputActivity),
    ...(progress
      ? [
          {
            kind: 'progress',
            at: normalizeAt(progress.updatedAt),
            author: progress.updatedBy,
            ref: 'progress',
            text: progress.summary,
          },
          ...progress.history.map((item) => ({
            kind: 'progress',
            at: normalizeAt(item.at),
            author: item.by,
            ref: `progress:${item.at}:${item.by}`,
            text: item.summary,
          })),
        ]
      : []),
  ].sort(activityOrder)
  const watermark = position?.watermark ?? first.items[0]?.id ?? 0
  let extensionIndex = position?.extensionIndex ?? 0
  let owner = position?.owner ?? null
  let index = position?.index ?? 0
  let page = first
  const items: Activity[] = []
  let readPages = 1

  const hydrate = async (event: History): Promise<Activity | null> => {
    if (event.id > watermark || (event.task_id && event.task_id !== thread.id)) return null
    const ref = event.resource_id
    if (event.event_type === 'task.updated' && ref === thread.id) {
      const change = historyPayload(event)
      if (
        change?.['state'] !== 'completed' ||
        typeof change['state_from'] !== 'string' ||
        change['state_from'] === 'completed'
      )
        return null
      const outcome = Object.hasOwn(change, 'outcome')
        ? change['outcome']
        : await precedingOutcome(work, thread.id, event.id)
      return {
        kind: 'system',
        author: event.principal_ref ?? null,
        at: normalizeAt(event.timestamp),
        text:
          typeof outcome === 'string' && outcome.trim()
            ? outputText(outcome)
            : 'Completed without a recorded outcome',
        ref: `event:${event.id}`,
        ...(event.etag === undefined ? {} : { etag: event.etag }),
      }
    }
    if (event.event_type === 'comment.created' && ref) {
      const comment = await unlessMissing(work.wrkq.comment.show({ id: ref }))
      if (comment?.id !== ref || comment.task !== thread.id || comment.deletedAt) return null
      const projected = await projectThought(work, thread, comment)
      return projected && commentActivity(projected)
    }
    if (event.event_type === 'envelope.created' && ref) {
      const envelope = await unlessMissing(work.wrkq.envelope.show({ envelope: ref }))
      return envelope?.id === ref &&
        envelope.taskId === thread.id &&
        envelope.roomUuid === room?.room.uuid
        ? envelopeActivity(envelope)
        : null
    }
    if (/^task\.ext\.(put|delete)$/.test(event.event_type) && ref === thread.id) {
      const change = historyPayload(event)
      if (!change) return null
      const own = change['ns'] === 'acp' ? `${change['kind']}/${change['id']}` : ''
      const result = own === 'thread/evidence' || own.startsWith('thread.output/')
      // The feed already has the result itself.
      if (result && event.event_type === 'task.ext.put') return null
      const kind = result ? 'output' : own === 'thread/progress' ? 'progress' : 'system'
      return {
        kind,
        author: event.principal_ref ?? null,
        at: normalizeAt(event.timestamp),
        text: `Extension ${event.event_type.endsWith('put') ? 'updated' : 'removed'}: ${[change['ns'], change['kind'], change['id']].filter((part) => typeof part === 'string').join('/')}`,
        ref: `event:${event.id}`,
      }
    }
    return null
  }

  while (items.length < 50) {
    const event = page.items[index]
    if (!event && page.next_cursor) {
      if (readPages >= 5) break
      owner = page.next_cursor
      page = await readHistory(work, thread.id, page.next_cursor)
      index = 0
      readPages += 1
      continue
    }
    const extension = synthetic[extensionIndex]
    const row = event ? await hydrate(event) : null
    if (event && !row) {
      index += 1
    } else if (extension && (!row || extension.at.localeCompare(row.at) > 0)) {
      items.push(extension)
      extensionIndex += 1
    } else if (row) {
      items.push(row)
      index += 1
    } else {
      break
    }
  }
  const more = index < page.items.length || page.next_cursor || extensionIndex < synthetic.length
  return {
    ok: true,
    items,
    nextCursor: more
      ? encodeWorkspaceCursor('activity', thread.id, {
          owner,
          index,
          extensionIndex,
          watermark,
          progressEtag,
          evidenceEtag,
          outputsFence,
        })
      : null,
  }
}
