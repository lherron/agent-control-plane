import { avatarFor } from './identity.js'
import type { TaskEventRow } from './kernel-stream.js'
import {
  isTaskboardTaskId,
  taskboardTaskUrl,
  taskboardTerminalFocusUrl,
} from './taskboard-links.js'
import type { WebhookPayload } from './webhooks.js'

/**
 * #work-activity cards, one for each wrkq task, comment or workflow event.
 *
 * The event row says what happened. wrkq's task read supplies the title, slug,
 * path and labels, so a card can show a newer title than the event had.
 *
 * This is a high-volume channel, so a card is a ledger line: the accent colour is
 * the state, the title's arrow is the change, and the glyph is the kind of event.
 */

/** The event kinds that have a card. Everything else in the stream is not requested. */
export const WORK_CARD_KINDS = [
  'task.created',
  'task.copied',
  'task.updated',
  'task.restored',
  'task.moved',
  'task.archived',
  'task.purged',
  'comment.created',
] as const

/** What a card reads from the task itself. */
export type WorkCardTask = {
  id: string
  slug: string
  title: string
  /** The task's own path: its container's path and its slug. */
  path: string
  labels: readonly string[]
}

/** Payload keys that wrkq adds to an update; the rest name the fields it set. */
const NOT_A_CHANGED_FIELD = new Set([
  'campaign_uuid',
  'container_uuid',
  'state_from',
  'workflow_event',
])

const COLOR_BY_STATE: Readonly<Record<string, number>> = {
  idea: 0x7c8595,
  draft: 0x7c8595,
  open: 0x7c8595,
  in_progress: 0xe0a23c,
  completed: 0x3ba55d,
  blocked: 0xed4245,
  cancelled: 0x6b7280,
  archived: 0x4b5563,
  deleted: 0x4b5563,
}
const COLOR_NEUTRAL = 0x7c8595 // slate: exists, or a generic update
const COLOR_COMMENT = 0xa78bfa // violet: communication, not state
const COLOR_MOVED = 0x8b9bb4 // slate-blue
const COLOR_ARCHIVED = 0x4b5563 // dim: receding
const COLOR_WORKFLOW = 0x14b8a6 // teal: engine engaged

const EM_DASH = '—'
const TITLE_MAX = 256
const TASK_TITLE_MAX = 180
const FIELD_VALUE_MAX = 1024
const LIST_VALUE_MAX = 220
const LIST_ITEMS_MAX = 5

type Fields = Record<string, unknown>
type EmbedField = { name: string; value: string; inline: boolean }
type Headline = { title: string; color: number; changed?: readonly string[] }

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []
}

function asRecord(value: unknown): Fields | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : undefined
}

function parseRecord(value: unknown): Fields | undefined {
  if (typeof value !== 'string') return asRecord(value)
  try {
    return asRecord(JSON.parse(value))
  } catch {
    return undefined
  }
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

function compactList(values: readonly string[]): string {
  const visible = values.slice(0, LIST_ITEMS_MAX)
  const more = values.length - visible.length
  return truncate(`${visible.join(', ')}${more > 0 ? `, +${more}` : ''}`, LIST_VALUE_MAX)
}

/** "agent:cody" -> "cody". */
function principalName(principalRef: string | undefined): string {
  return principalRef?.slice(principalRef.indexOf(':') + 1) || 'system'
}

/** wrkq's own summary of a workflow state: "status", "status:phase" or "status:phase:outcome". */
function workflowState(value: unknown): string {
  const state = asRecord(value)
  return (
    [state?.['status'], state?.['phase'], state?.['outcome']]
      .filter((part) => asString(part) !== undefined)
      .join(':') || EM_DASH
  )
}

/** "fitkit-standup@3", read from the workflow copy in the task's meta. */
function workflowTemplate(payload: Fields): string | undefined {
  const workflow = asRecord(parseRecord(payload['meta'])?.['workflow'])
  const template = asRecord(workflow?.['template'])
  const id = asString(template?.['id'])
  const version = template?.['version']
  return id !== undefined && version !== undefined ? `${id}@${version}` : id
}

function changedFields(payload: Fields): string[] {
  return Object.keys(payload)
    .filter((key) => !NOT_A_CHANGED_FIELD.has(key))
    .sort()
}

function taskHeadline(kind: string, payload: Fields, subject: string): Headline | undefined {
  switch (kind) {
    case 'task.created':
      return {
        title: `✦ created · ${subject}`,
        color: COLOR_NEUTRAL,
        changed: changedFields(payload),
      }
    case 'task.copied':
      return { title: `✦ created · ${subject}`, color: COLOR_NEUTRAL, changed: ['source_uuid'] }
    case 'task.updated': {
      // The workflow engine refreshing its copy in the task's meta; nobody edited the task.
      if (payload['workflow_refresh'] === true) return undefined
      const from = asString(payload['state_from'])
      const to = asString(payload['state'])
      const changed = changedFields(payload)
      return from !== undefined && to !== undefined
        ? {
            title: `◆ ${from} → ${to} · ${subject}`,
            color: COLOR_BY_STATE[to] ?? COLOR_NEUTRAL,
            changed,
          }
        : { title: `◆ updated · ${subject}`, color: COLOR_NEUTRAL, changed }
    }
    case 'task.restored': {
      const from = asString(payload['state_from']) ?? EM_DASH
      const to = asString(payload['target_state']) ?? EM_DASH
      return {
        title: `◆ ${from} → ${to} · ${subject}`,
        color: COLOR_BY_STATE[to] ?? COLOR_NEUTRAL,
        changed: asStrings(payload['changed']).sort(),
      }
    }
    case 'task.moved':
      return {
        title: `⇄ moved · ${subject}`,
        color: COLOR_MOVED,
        changed: [
          'container_path',
          'project_uuid',
          ...(payload['old_slug'] !== undefined ? ['slug'] : []),
        ],
      }
    case 'task.archived':
      return {
        title: `▽ archived · ${subject}`,
        color: COLOR_ARCHIVED,
        changed: ['archived_at', 'state'],
      }
    case 'task.purged':
      // A subtask purged with its parent has never had a card of its own.
      return payload['cascadeRootTaskUuid'] === undefined
        ? { title: `⌫ purged · ${subject}`, color: COLOR_ARCHIVED }
        : undefined
    case 'comment.created':
      return { title: `❝ comment · ${subject}`, color: COLOR_COMMENT }
    default:
      return undefined
  }
}

function workflowHeadline(
  step: Fields,
  template: string | undefined,
  subject: string
): Headline | undefined {
  switch (step['type']) {
    case 'workflow.attached':
      return {
        title: `⚙ workflow attached · ${subject}${template ? ` [${template}]` : ''}`,
        color: COLOR_WORKFLOW,
      }
    case 'workflow.transitioned': {
      const outcome = asString(step['outcome'])
      const status = asString(asRecord(step['to'])?.['status']) ?? ''
      return {
        title: `⟶ ${workflowState(step['from'])} → ${workflowState(step['to'])} · ${subject}${outcome ? ` (${outcome})` : ''}`,
        color: COLOR_BY_STATE[status] ?? COLOR_WORKFLOW,
      }
    }
    default:
      return undefined
  }
}

/** True when the card needs wrkq's task read. A purged task's row describes itself. */
export function workCardNeedsTask(row: TaskEventRow): boolean {
  return row.kind !== 'task.purged' && row.taskId !== undefined
}

/**
 * Build one event's card, or undefined when the event has none. `task` is absent
 * when the task has been purged since the event.
 */
export function buildWorkCard(
  row: TaskEventRow,
  task: WorkCardTask | undefined,
  avatarForAgent: (agentId: string) => string = avatarFor
): WebhookPayload | undefined {
  const { payload } = row
  const taskId = task?.id ?? row.taskId ?? asString(payload['id'])
  // A comment on a container, not on a task.
  if (row.kind === 'comment.created' && taskId === undefined) return undefined

  const slug = task?.slug ?? asString(payload['slug'])
  const subject = [taskId, slug].filter((part) => part !== undefined).join(' ') || EM_DASH
  const step = asRecord(payload['workflow_event'])
  const template = step === undefined ? undefined : workflowTemplate(payload)
  const headline =
    step === undefined
      ? taskHeadline(row.kind, payload, subject)
      : workflowHeadline(step, template, subject)
  if (headline === undefined) return undefined

  const containerPath =
    task?.path.split('/').slice(0, -1).join('/') ?? asString(payload['container_path'])
  const fields: EmbedField[] = []
  const add = (name: string, value: string | undefined, inline = true) => {
    if (value) fields.push({ name, value: truncate(value, FIELD_VALUE_MAX), inline })
  }

  if (step === undefined) {
    const title = (task?.title ?? asString(payload['title']) ?? '').replace(/\s+/g, ' ').trim()
    add('Task', truncate(title, TASK_TITLE_MAX), false)
    add('Path', containerPath)
    add('Changed', compactList(headline.changed ?? []))
    add('Labels', compactList(task?.labels ?? []))
  } else {
    add('Workflow', asString(step['instance_id']))
    if (step['type'] === 'workflow.attached') add('Template', template)
    add('Transition', asString(step['transition']))
    add('Outcome', asString(step['outcome']))
  }
  if (taskId !== undefined && isTaskboardTaskId(taskId)) {
    const project = containerPath?.split('/')[0]
    if (project) add('Taskboard', `[Open task](${taskboardTaskUrl(project, taskId)})`)
    add('Terminal', `[Focus](${taskboardTerminalFocusUrl(taskId)})`)
  }

  // Workflow steps belong to the engine, whoever's call moved it.
  const actor = step === undefined ? principalName(row.principalRef) : 'system'
  const eventId = step === undefined ? `evt_${row.eventId}` : asString(step['event_id'])
  return {
    username: `${actor} · ${step === undefined ? 'wrkq' : 'wrkf'}`,
    avatar_url: avatarForAgent(actor),
    embeds: [
      {
        title: truncate(headline.title, TITLE_MAX),
        description: `-# by ${actor}`,
        color: headline.color,
        ...(fields.length > 0 ? { fields } : {}),
        footer: { text: `event wrkq:${eventId}` },
        timestamp: row.timestamp,
      },
    ],
  }
}
