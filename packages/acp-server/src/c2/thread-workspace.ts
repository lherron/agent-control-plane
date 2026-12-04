import type { WorkClient, WrkqAttachment } from '@wrkq/client'
import type { MobileImageInputStore } from '../mobile-image-input-store.js'
import { mapLimit } from './hrc-adapter.js'
import { activityNote } from './thread-exchange-ledger.js'
import { LANCE, type Thread, ThreadRequestError, missingThreadRecord } from './thread-records.js'
import {
  type ThoughtImageRef,
  type ThoughtSaveTimings,
  attachedThoughtRefs,
  commitThoughtComment,
  thoughtImageMetadata,
  threadAttachments,
} from './thread-thought-images.js'

type Comment = Awaited<ReturnType<WorkClient['wrkq']['comment']['show']>>
type ReadComment = Pick<Comment, 'id' | 'body' | 'createdAt' | 'createdByPrincipalRef'> & {
  scope?: string | undefined
  meta?: unknown
  refs?: ThoughtImageRef[]
}
type OwnerComment = {
  id: string
  body: string
  created_at: string
  created_by_principal_ref?: string
  created_by_scope_ref?: string
  meta?: string
  task_id: string
}
type Envelope = Awaited<ReturnType<WorkClient['wrkq']['envelope']['show']>>
type Extension = Awaited<ReturnType<WorkClient['wrkq']['ext']['show']>>['ext']
type SourceKind =
  | 'task_report'
  | 'comment'
  | 'envelope'
  | 'artifact'
  | 'review'
  | 'revision'
  | 'url'
export type WorkspaceSource = { kind: SourceKind; ref: string; label: string }
type Activity = {
  kind: string
  author: string | null
  at: string
  text: string
  ref: string
  etag?: number
  refs?: ThoughtImageRef[]
}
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

const SOURCE_KINDS = new Set([
  'task_report',
  'comment',
  'envelope',
  'artifact',
  'review',
  'revision',
  'url',
])
export const THREAD_FIXTURE_LABEL = 'acp-thread-fixture'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function boundedText(value: unknown, limit: number): string | null {
  return typeof value === 'string' && value.length <= limit ? value : null
}

export function parseWorkspaceSource(value: unknown): WorkspaceSource | null {
  const { kind, ref, label } = record(value)
  if (
    typeof kind !== 'string' ||
    !SOURCE_KINDS.has(kind) ||
    typeof ref !== 'string' ||
    !ref.trim() ||
    ref.length > 2048 ||
    typeof label !== 'string' ||
    label.length > 280 ||
    !label.trim()
  )
    return null
  if (kind === 'url' && !httpsUrl(ref)) return null
  return { kind: kind as SourceKind, ref, label }
}

function httpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

async function maybe<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read
  } catch (error) {
    if (missingThreadRecord(error)) return null
    throw error
  }
}

export async function workspaceExtension(
  work: WorkClient,
  id: string,
  key: string
): Promise<Extension | null> {
  const result = await maybe(
    work.wrkq.ext.show({
      subject: { task: id },
      ns: 'acp',
      kind: 'thread',
      id: key,
    })
  )
  return result?.ext ?? null
}

export function isFixtureMark(ext: Extension | null): boolean {
  const { body } = ext ?? {}
  return (
    body?.['v'] === 1 &&
    typeof body['purpose'] === 'string' &&
    Boolean(body['purpose'].trim()) &&
    typeof body['by'] === 'string' &&
    Boolean(body['by'].trim())
  )
}

const ruling = /^(?:Grade (?:PASS|FAIL)|Ruling)\b/i
const automated = /(?:\bpreservation record\b|\bpreservation for\b|^\s*\[auto\]|^\s*`?prae\s)/i

function firstLine(body: string): string {
  return body.trimStart().split('\n', 1)[0] ?? ''
}

function normalizeAt(at: string): string {
  const utc = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(at) ? `${at.replace(' ', 'T')}Z` : at
  const parsed = Date.parse(utc)
  return Number.isNaN(parsed) ? at : new Date(parsed).toISOString()
}

function compare(a: Activity, b: Activity): number {
  return (
    b.at.localeCompare(a.at) ||
    b.ref.localeCompare(a.ref, undefined, { numeric: true }) ||
    a.kind.localeCompare(b.kind)
  )
}

function commentDto(comment: ReadComment, clean = false) {
  return {
    id: comment.id,
    body: clean ? outputText(comment.body) : comment.body,
    author: comment.createdByPrincipalRef ?? null,
    at: normalizeAt(comment.createdAt),
    refs: comment.refs ?? [],
  }
}

async function projectThought(
  work: WorkClient,
  thread: Thread,
  comment: ReadComment,
  attachments?: ReadonlyMap<string, WrkqAttachment>
): Promise<ReadComment | null> {
  const metadata = thoughtImageMetadata(comment)
  if (metadata === undefined) return comment
  if (metadata === null) return null
  const refs = attachedThoughtRefs(
    thread,
    comment.id,
    metadata,
    attachments ?? (await threadAttachments(work, thread))
  )
  return refs && { ...comment, body: metadata.imageOnly ? '' : comment.body, refs }
}

function commentActivity(comment: ReadComment): Activity {
  return {
    kind: comment.createdByPrincipalRef === LANCE ? 'thought' : 'system',
    author: comment.createdByPrincipalRef ?? null,
    at: normalizeAt(comment.createdAt),
    text: comment.body,
    ref: comment.id,
    ...(comment.refs?.length ? { refs: comment.refs } : {}),
  }
}

function envelopeActivity(envelope: Envelope): Activity {
  const note =
    envelope.from.principalRef === LANCE && envelope.obligation === 'note'
      ? activityNote(envelope.body)
      : undefined
  const packet = envelope.body.lastIndexOf('\n\n--- packet (ACP, bounded) ---\n')
  const exchange = note !== undefined || /^c2-(?:ask|answer)\/1\b/.test(envelope.body)
  return {
    kind: exchange ? 'exchange' : 'system',
    author: envelope.from.principalRef ?? null,
    at: normalizeAt(envelope.createdAt),
    text: note ?? (exchange && packet >= 0 ? envelope.body.slice(0, packet) : envelope.body),
    ref: envelope.id,
  }
}

export function outputText(text: string): string {
  return text
    .split('\n')
    .filter((line) => !/^\s*(?:[-*]\s*)?(?:revision|commit|pin|sha)(?: hash)?\s*[:=]/i.test(line))
    .join('\n')
    .replace(
      /`?\b([\w.-]+@`?)?\b(?=[0-9a-f]{7,64}\b)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b`?(,?[ \t]*)/gi,
      (_match, repo, separator) => (repo ? '' : separator)
    )
}

function isRuling(text: string): boolean {
  return ruling.test(firstLine(text))
}

function taskId(value: string): boolean {
  return /^[TW]-\d{5,}$/.test(value)
}

function covers(thread: Thread): string[] {
  return [...new Set((thread.covers?.tasks ?? []).filter(taskId))]
}

async function taskRecord(work: WorkClient, id: string): Promise<Thread | null> {
  const task = await maybe(work.wrkq.task.show({ task: id }))
  return task?.id === id ? task : null
}

async function recentComments(work: WorkClient, id: string, limit: number) {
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

async function taskReport(work: WorkClient, task: Thread, seatScope: string | null) {
  const completionAt = Date.parse(task.completedAt ?? '')
  const [comments, room] = await Promise.all([
    recentComments(work, task.id, 250),
    maybe(work.wrkq.room.logView({ room: task.roomLocator ?? task.id, task: task.id, limit: 80 })),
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

function evidenceBody(ext: Extension | null) {
  const body = record(ext?.body)
  return body['v'] === 1 ? body : {}
}

function validOutputs(thread: Thread, ext: Extension | null) {
  const covered = new Set(covers(thread))
  const seen = new Set<string>()
  return list(evidenceBody(ext)['outputs']).flatMap((raw) => {
    const entry = record(raw)
    const { id, task, title, delivered, reportedBy, reportedAt, addedBy, addedAt } = entry
    if (
      typeof id !== 'string' ||
      !id ||
      seen.has(id) ||
      (task !== null && (typeof task !== 'string' || !covered.has(task))) ||
      typeof title !== 'string' ||
      typeof delivered !== 'string' ||
      typeof reportedBy !== 'string' ||
      typeof reportedAt !== 'string' ||
      typeof addedBy !== 'string' ||
      typeof addedAt !== 'string'
    )
      return []
    seen.add(id)
    return [
      {
        id,
        task,
        title: outputText(title),
        delivered: outputText(delivered),
        build: typeof entry['build'] === 'string' ? outputText(entry['build']) : null,
        reportedBy,
        reportedAt,
        addedBy,
        addedAt,
        limitation:
          typeof entry['limitation'] === 'string' ? outputText(entry['limitation']) : null,
        verification: list(entry['verification']).flatMap((raw) => {
          const { status, text } = record(raw)
          return (status === 'verified' || status === 'qualified' || status === 'failed') &&
            typeof text === 'string'
            ? [{ status, text: outputText(text) }]
            : []
        }),
        sources: list(entry['sources']),
      },
    ]
  })
}

function progressDto(ext: Extension | null) {
  if (
    !ext ||
    ext.body['v'] !== 1 ||
    typeof ext.body['summary'] !== 'string' ||
    ext.body['summary'].length > 280
  )
    return null
  const by = ext.updatedByPrincipalRef ?? null
  const name = by?.split(':')[1] ?? null
  return {
    v: 1,
    summary: ext.body['summary'],
    next: boundedText(ext.body['next'], 200),
    sources: list(ext.body['sources']),
    history: list(ext.body['history'])
      .slice(0, 20)
      .flatMap((value) => {
        const { summary, next, by, at } = record(value)
        return typeof summary === 'string' &&
          summary.length <= 280 &&
          typeof at === 'string' &&
          typeof by === 'string'
          ? [
              {
                summary,
                next: boundedText(next, 200),
                by,
                at,
              },
            ]
          : []
      }),
    etag: ext.etag,
    updatedBy: by,
    updatedByName: name ? name[0]?.toUpperCase() + name.slice(1) : null,
    updatedAt: ext.updatedAt,
  }
}

type SourceText = { author: string | null; at: string; text: string; refs?: ThoughtImageRef[] }

function sourceContext(
  work: WorkClient,
  thread: Thread,
  envelopes?: ReadonlyMap<string, Envelope>
) {
  const ids = new Set([thread.id, ...covers(thread)])
  const reports = new Map<string, Promise<Awaited<ReturnType<typeof taskReport>> | null>>()
  function reportFor(ref: string) {
    let report = reports.get(ref)
    if (!report) {
      report = taskRecord(work, ref).then((task) => task && taskReport(work, task, null))
      reports.set(ref, report)
    }
    return report
  }
  return {
    reports,
    async hasTaskReport(ref: string) {
      if (!ids.has(ref) || ref === thread.id) return false
      return Boolean((await reportFor(ref))?.completion)
    },
    async read(kind: SourceKind, ref: string): Promise<SourceText | null> {
      if ((kind === 'comment' || kind === 'review') && /^C-\d+$/.test(ref)) {
        const comment = await maybe(work.wrkq.comment.show({ id: ref }))
        if (comment?.id !== ref || !comment.task || !ids.has(comment.task) || comment.deletedAt)
          return null
        const projected =
          comment.task === thread.id ? await projectThought(work, thread, comment) : comment
        return (
          projected && {
            author: projected.createdByPrincipalRef ?? null,
            at: normalizeAt(projected.createdAt),
            text: projected.body,
            ...('refs' in projected && projected.refs?.length ? { refs: projected.refs } : {}),
          }
        )
      }
      if ((kind === 'envelope' || kind === 'review') && /^EN-\d+$/.test(ref)) {
        const envelope = envelopes
          ? envelopes.get(ref)
          : await maybe(work.wrkq.envelope.show({ envelope: ref }))
        if (!envelope || envelope.id !== ref) return null
        const grounded =
          envelope.roomKind === 'task'
            ? ids.has(envelope.roomKey) &&
              (!envelope.taskId || envelope.taskId === envelope.roomKey)
            : Boolean(envelope.taskId && ids.has(envelope.taskId))
        return grounded
          ? {
              author: envelope.from.principalRef ?? null,
              at: normalizeAt(envelope.createdAt),
              text: envelope.body,
            }
          : null
      }
      if (kind === 'task_report' && ids.has(ref) && ref !== thread.id) {
        const comment = (await reportFor(ref))?.completion
        if (!comment) return null
        const original = await maybe(work.wrkq.comment.show({ id: comment.id }))
        return original?.id === comment.id && original.task === ref
          ? { author: comment.author, at: comment.at, text: original.body }
          : null
      }
      return null
    },
  }
}

function utf8Excerpt(text: string, limit: number) {
  const bytes = Buffer.from(text)
  if (bytes.length <= limit) return { text, truncated: false }
  let end = limit
  while (((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1
  return { text: bytes.toString('utf8', 0, end), truncated: true }
}

export async function openWorkspaceSource(
  work: WorkClient,
  thread: Thread,
  kind: string,
  ref: string
) {
  if (!SOURCE_KINDS.has(kind)) throw new ThreadRequestError('source_unavailable', 404)
  const found = await sourceContext(work, thread).read(kind as SourceKind, ref)
  if (!found) throw new ThreadRequestError('source_unavailable', 404)
  return {
    source: { kind, ref, label: ref, resolved: true },
    author: found.author,
    at: found.at,
    ...utf8Excerpt(found.text, 4096),
    ...(found.refs?.length ? { refs: found.refs } : {}),
  }
}

async function loadSourceEnvelopes(work: WorkClient, ids: string[]) {
  const envelopes = new Map<string, Envelope>()
  for (let offset = 0; offset < ids.length; offset += 500) {
    const batch = ids.slice(offset, offset + 500)
    const { items } = await work.wrkq.envelope.listView({ ids: batch, limit: batch.length })
    for (const item of items) envelopes.set(item.id, item)
  }
  return envelopes
}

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
}
type TimelineProject = { path: string; slug: string }

const TIMELINE_TASK_LIMIT = 50

function timelineOrder(a: { id: string; at: string }, b: { id: string; at: string }) {
  return a.at.localeCompare(b.at) || a.id.localeCompare(b.id)
}

function threadTimeline(
  comments: ReadComment[],
  tasks: Thread[],
  projects: readonly TimelineProject[],
  outputs: ReturnType<typeof validOutputs>,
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

  const taskById = new Map(tasks.map((task) => [task.id, task]))
  const noteParents = new Map<string, string>()
  const taskParents = new Map<string, string | null>()
  const explicitThoughts = new Set<string>()
  const body = record(links?.body)
  if (body['v'] === 1) {
    for (const raw of list(body['links'])) {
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
    const matches = new Set(note.body.match(/\bC-\d+\b/g)?.filter((id) => thoughts.has(id)))
    if (matches.size !== 1) continue
    const parent = thoughts.get([...matches][0] ?? '')
    if (!parent || explicitThoughts.has(parent.id)) continue
    noteParents.set(note.id, parent.id)
    for (const id of new Set(note.body.match(/\bT-\d+(?:\.[\w-]+)?\b/g))) {
      const task = taskById.get(id)
      if (!task || explicitTasks.has(id) || !(Date.parse(task.createdAt) >= Date.parse(parent.at)))
        continue
      const current = taskParents.get(id)
      taskParents.set(id, current === undefined || current === parent.id ? parent.id : null)
    }
  }

  const timeline: (TimelineThought | TimelineAction)[] = [...thoughts.values()]
  const place = (action: TimelineAction, parentId: string | null | undefined) => {
    const parent = parentId ? thoughts.get(parentId) : undefined
    if (parent) parent.children.push(action)
    else timeline.push(action)
  }

  const latestOutput = new Map<string, (typeof outputs)[number]>()
  for (const output of outputs) {
    if (!output.task) continue
    const previous = latestOutput.get(output.task)
    if (!previous || normalizeAt(output.reportedAt) > normalizeAt(previous.reportedAt))
      latestOutput.set(output.task, output)
  }
  const projectsByPathLength = projects
    .filter((project) => project.path)
    .sort((a, b) => b.path.length - a.path.length)
  for (const owner of tasks) {
    const task = {
      id: owner.id,
      title: outputText(owner.title),
      state: owner.state,
      project:
        projectsByPathLength.find(({ path }) => owner.path.startsWith(`${path}/`))?.slug ?? null,
    }
    const parent = taskParents.get(task.id)
    place(
      { kind: 'task_filed', id: `task_filed:${task.id}`, at: normalizeAt(owner.createdAt), task },
      parent
    )
    if (owner.completedAt) {
      const output = latestOutput.get(task.id)
      place(
        {
          kind: 'task_done',
          id: `task_done:${task.id}`,
          at: normalizeAt(owner.completedAt),
          task,
          evidence: output
            ? { title: output.title, build: output.build ?? output.delivered }
            : null,
        },
        parent
      )
    }
  }
  for (const note of notes.values()) place(note, noteParents.get(note.id))
  for (const thought of thoughts.values()) thought.children.sort(timelineOrder)
  return timeline.sort(timelineOrder)
}

export async function workspaceDetail(
  work: WorkClient,
  thread: Thread,
  presentation: Promise<{
    project: string | null
    projects: readonly TimelineProject[]
    seat: { scopeRef: string; state: string; canOpen: boolean } | null
  }>,
  artifactExists: (ref: string, task: Thread | undefined) => Promise<boolean>
) {
  const ids = covers(thread)
  const [
    { project, projects, seat },
    comments,
    room,
    progressExt,
    evidence,
    fixture,
    actions,
    coveredTasks,
  ] = await Promise.all([
    presentation,
    recentComments(work, thread.id, 250),
    maybe(
      work.wrkq.room.logView({
        room: thread.roomLocator ?? thread.id,
        task: thread.id,
        limit: 100,
      })
    ),
    workspaceExtension(work, thread.id, 'progress'),
    workspaceExtension(work, thread.id, 'evidence'),
    workspaceExtension(work, thread.id, 'fixture'),
    workspaceExtension(work, thread.id, 'actions'),
    mapLimit(ids.slice(0, TIMELINE_TASK_LIMIT), 5, (id) => taskRecord(work, id)),
  ])
  const tasks = coveredTasks.slice(0, 10)
  const entries = validOutputs(thread, evidence)
  const visibleTasks = new Set(ids.slice(0, 10))
  const window = entries
    .filter((entry) => entry.task === null || visibleTasks.has(entry.task))
    .slice(0, 30)
  const progress = progressDto(progressExt)
  const sources = [...window.map((entry) => entry.sources), progress?.sources ?? []]
  const envelopeIds = [
    ...new Set(
      sources.flatMap((values) =>
        values.slice(0, 30).flatMap((value) => {
          const source = parseWorkspaceSource(value)
          return source &&
            (source.kind === 'envelope' || source.kind === 'review') &&
            /^EN-\d+$/.test(source.ref)
            ? [source.ref]
            : []
        })
      )
    ),
  ]
  const sourceEnvelopes = await loadSourceEnvelopes(work, envelopeIds)
  const context = sourceContext(work, thread, sourceEnvelopes)
  const taskById = new Map(tasks.flatMap((task) => (task ? ([[task.id, task]] as const) : [])))
  for (const task of tasks) {
    if (task) context.reports.set(task.id, taskReport(work, task, seat?.scopeRef ?? null))
  }
  const resolve = async (value: unknown) => {
    const source = parseWorkspaceSource(value)
    if (!source || source.kind === 'revision') return null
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
  const resolveAll = async (values: unknown[]) =>
    (await mapLimit(values.slice(0, 30), 5, resolve)).filter((source) => source !== null)
  const [rendered, progressSources] = await Promise.all([
    mapLimit(window, 5, async ({ build: _build, ...entry }) => ({
      ...entry,
      sources: await resolveAll(entry.sources),
    })),
    resolveAll(progress?.sources ?? []),
  ])
  const outputs = await mapLimit(ids.slice(0, 10), 5, async (id) => {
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
  const attachments = comments.items.some((comment) => thoughtImageMetadata(comment))
    ? await threadAttachments(work, thread)
    : undefined
  const commentRows = (
    await Promise.all(
      comments.items.map((comment) => projectThought(work, thread, comment, attachments))
    )
  ).filter((comment) => comment !== null)
  const thoughtRows = commentRows.filter((comment) => comment.createdByPrincipalRef === LANCE)
  const commentItems = commentRows.map(commentActivity)
  const envelopes = (room?.items ?? []).filter((envelope) => envelope.taskId === thread.id)
  const timeline = [...commentItems, ...envelopes.map(envelopeActivity)].sort(compare)
  const fromWorkingSeat = new Set(
    commentRows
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
  const latest = progress
    ? null
    : (timeline.find(
        (item) =>
          item.author &&
          (fromWorkingSeat.has(item.ref) || assignees.has(item.author)) &&
          item.text.length > 80 &&
          !automated.test(firstLine(item.text))
      ) ?? null)
  const newer = progress
    ? [...timeline, ...entries.map(outputActivity)]
        .filter((item) => Date.parse(item.at) > Date.parse(progress.updatedAt))
        .sort(compare)
    : []
  const progressRefs = new Set(progressSources.map((source) => source.ref))
  const system = timeline.filter(
    (item) => item.kind === 'system' && !progressRefs.has(item.ref) && item.ref !== latest?.ref
  )
  const outstandingTasks = tasks.flatMap((task) =>
    task && !['completed', 'archived', 'cancelled', 'deleted'].includes(task.state)
      ? [{ id: task.id, title: task.title, state: task.state }]
      : []
  )
  const tags = list(thread.meta['tags']).filter((tag): tag is string => typeof tag === 'string')
  return {
    v: 2,
    thread: {
      id: thread.id,
      title: thread.title,
      note: thread.description,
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
      .sort((a, b) => compare(commentActivity(a), commentActivity(b)))
      .slice(0, 20)
      .map((comment) => commentDto(comment)),
    timeline: threadTimeline(
      commentRows,
      coveredTasks.filter(
        (task): task is Thread =>
          task !== null && task.kind !== 'workstream' && task.state !== 'deleted'
      ),
      projects,
      entries,
      actions
    ),
    outputs: [
      ...outputs,
      ...(threadEntries.length ? [{ task: null, report: null, entries: threadEntries }] : []),
    ],
    pins: await resolveAll(list(evidenceBody(evidence)['pins'])),
    evidenceEtag: evidence?.etag ?? 0,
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
      tasks: ids.length > 10,
      timeline: comments.hasMore || ids.length > TIMELINE_TASK_LIMIT,
    },
  }
}

function outputActivity(output: ReturnType<typeof validOutputs>[number]): Activity {
  return {
    kind: 'output',
    at: normalizeAt(output.reportedAt),
    author: output.reportedBy,
    ref: output.id,
    text: output.delivered,
  }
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

function historyPayload(event: History): Record<string, unknown> {
  try {
    return record(JSON.parse(event.payload ?? '{}'))
  } catch {
    return {}
  }
}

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
      if (Object.hasOwn(change, 'outcome')) return change['outcome']
    }
    cursor = page.next_cursor
  } while (cursor)
  return null
}

export function workspaceCursor<T>(
  kind: string,
  id: string,
  raw: string | null,
  parse: (data: unknown) => T | null
): T | null {
  if (raw === null) return null
  if (raw.length > 8192 || !/^[\w-]+$/.test(raw)) throw new ThreadRequestError('invalid_cursor')
  try {
    const { surface, thread, data } = record(
      JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    )
    const decoded = surface === kind && thread === id ? parse(data) : null
    if (decoded !== null) return decoded
  } catch {
    // Invalid encodings and malformed payloads have the same refusal.
  }
  throw new ThreadRequestError('invalid_cursor')
}

export function encodeWorkspaceCursor(surface: string, thread: string, data: unknown): string {
  return Buffer.from(JSON.stringify({ surface, thread, data })).toString('base64url')
}

function activityCursor(value: unknown) {
  const { owner, index, extensionIndex, watermark, progressEtag, evidenceEtag } = record(value)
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
    typeof evidenceEtag !== 'number'
  )
    return null
  return { owner, index, extensionIndex, watermark, progressEtag, evidenceEtag }
}

export async function workspaceActivity(work: WorkClient, thread: Thread, cursor: string | null) {
  const position = workspaceCursor('activity', thread.id, cursor, activityCursor)
  const [first, progressExt, evidence, room] = await Promise.all([
    readHistory(
      work,
      thread.id,
      position?.owner ?? (position ? historyBefore(position.watermark + 1) : undefined)
    ),
    workspaceExtension(work, thread.id, 'progress'),
    workspaceExtension(work, thread.id, 'evidence'),
    maybe(
      work.wrkq.room.logView({ room: thread.roomLocator ?? thread.id, task: thread.id, limit: 1 })
    ),
  ])
  const progressEtag = progressExt?.etag ?? 0
  const evidenceEtag = evidence?.etag ?? 0
  if (
    position &&
    (position.progressEtag !== progressEtag || position.evidenceEtag !== evidenceEtag)
  )
    throw new ThreadRequestError('cursor_changed', 409)
  const progress = progressDto(progressExt)
  const synthetic = [
    ...validOutputs(thread, evidence).map(outputActivity),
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
  ].sort(compare)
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
        change['state'] !== 'completed' ||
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
      const comment = await maybe(work.wrkq.comment.show({ id: ref }))
      if (comment?.id !== ref || comment.task !== thread.id || comment.deletedAt) return null
      const projected = await projectThought(work, thread, comment)
      return projected && commentActivity(projected)
    }
    if (event.event_type === 'envelope.created' && ref) {
      const envelope = await maybe(work.wrkq.envelope.show({ envelope: ref }))
      return envelope?.id === ref &&
        envelope.taskId === thread.id &&
        envelope.roomUuid === room?.room.uuid
        ? envelopeActivity(envelope)
        : null
    }
    if (/^task\.ext\.(put|delete)$/.test(event.event_type) && ref === thread.id) {
      let change: Record<string, unknown> = {}
      try {
        change = record(JSON.parse(event.payload ?? '{}'))
      } catch {
        return null
      }
      const kind =
        change['ns'] === 'acp' && change['kind'] === 'thread'
          ? change['id'] === 'evidence'
            ? 'output'
            : change['id'] === 'progress'
              ? 'progress'
              : 'system'
          : 'system'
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
        })
      : null,
  }
}

export async function addWorkspaceThought(
  work: WorkClient,
  thread: Thread,
  requestId: string,
  body: string,
  uploadIds: string[],
  store: MobileImageInputStore | undefined,
  timings: ThoughtSaveTimings
) {
  const comment = await commitThoughtComment(
    work,
    thread,
    requestId,
    body,
    uploadIds,
    store,
    timings
  )
  const projected = await projectThought(work, thread, comment)
  if (!projected) throw new ThreadRequestError('thought_attachment_unconfirmed', 503)
  return { ok: true, comment: commentDto(projected) }
}

export async function pinWorkspaceSource(
  work: WorkClient,
  thread: Thread,
  expectEtag: number,
  source: WorkspaceSource
) {
  const current = await workspaceExtension(work, thread.id, 'evidence')
  const body = evidenceBody(current)
  const pins = list(body['pins'])
  const same = (value: unknown) => {
    const pin = record(value)
    return pin['kind'] === source.kind && pin['ref'] === source.ref
  }
  const existing = pins.find(same)
  if (existing) return { ok: true, evidence: current, pin: existing }
  if ((current?.etag ?? 0) !== expectEtag || (current && body['v'] !== 1))
    return { ok: false, outcome: 'conflict', current }
  const pin = { ...source, addedBy: LANCE, addedAt: new Date().toISOString() }
  try {
    const { ext } = await work.wrkq.ext.put({
      subject: { task: thread.id },
      ns: 'acp',
      kind: 'thread',
      id: 'evidence',
      ifMatch: expectEtag,
      principalRef: LANCE,
      body: { ...body, v: 1, outputs: list(body['outputs']), pins: [...pins, pin] },
    })
    return { ok: true, evidence: ext, pin }
  } catch (error) {
    const fresh = await workspaceExtension(work, thread.id, 'evidence')
    const saved = list(evidenceBody(fresh)['pins']).find(same)
    if (saved) return { ok: true, evidence: fresh, pin: saved }
    if ((fresh?.etag ?? 0) !== expectEtag) return { ok: false, outcome: 'conflict', current: fresh }
    throw error
  }
}
