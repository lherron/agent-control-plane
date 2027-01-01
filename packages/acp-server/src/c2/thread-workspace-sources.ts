/**
 * Workspace source refs: the kinds a thread may cite, their validation, and
 * reading a cited comment, envelope or task report back from the owner when it
 * belongs to the thread or a task it covers.
 */
import type { WorkClient } from '@wrkq/client'
import { loadThreadEvidence } from './thread-extensions.js'
import {
  type Thread,
  ThreadRequestError,
  coveredTaskIds,
  record,
  unlessMissing,
} from './thread-records.js'
import { type TaskReport, taskRecord, taskReport } from './thread-task-reports.js'
import type { ThoughtImageRef } from './thread-thought-images.js'
import { normalizeAt } from './thread-timeline.js'
import { type Envelope, projectThought } from './thread-workspace-rows.js'

type SourceKind =
  | 'task_report'
  | 'comment'
  | 'envelope'
  | 'artifact'
  | 'review'
  | 'revision'
  | 'url'
export type WorkspaceSource = { kind: SourceKind; ref: string; label: string }
type SourceText = { author: string | null; at: string; text: string; refs?: ThoughtImageRef[] }

const SOURCE_KINDS = new Set([
  'task_report',
  'comment',
  'envelope',
  'artifact',
  'review',
  'revision',
  'url',
])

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

export const sourceKey = ({ kind, ref }: Pick<WorkspaceSource, 'kind' | 'ref'>) => `${kind}\n${ref}`

/** What a thread's own results cite. These open even when they belong to an unlinked task. */
export function citedSources(outputs: readonly { sources: unknown[] }[]): ReadonlySet<string> {
  return new Set(
    outputs.flatMap(({ sources }) =>
      sources.flatMap((value) => {
        const source = parseWorkspaceSource(value)
        return source ? [sourceKey(source)] : []
      })
    )
  )
}

/** The envelope refs among the first 30 sources of each list, once each. */
export function sourceEnvelopeRefs(sources: unknown[][]): string[] {
  return [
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
}

export async function loadSourceEnvelopes(work: WorkClient, ids: string[]) {
  const envelopes = new Map<string, Envelope>()
  for (let offset = 0; offset < ids.length; offset += 500) {
    const batch = ids.slice(offset, offset + 500)
    const { items } = await work.wrkq.envelope.listView({ ids: batch, limit: batch.length })
    for (const item of items) envelopes.set(item.id, item)
  }
  return envelopes
}

/**
 * Reads sources grounded in the thread or its covered tasks, or in `cited`. `reports` caches
 * task reports by id; callers may seed it. `envelopes`, when given, is the
 * preloaded set envelope refs resolve against instead of the owner.
 */
export function sourceContext(
  work: WorkClient,
  thread: Thread,
  cited: ReadonlySet<string>,
  envelopes?: ReadonlyMap<string, Envelope>
) {
  const ids = new Set([thread.id, ...coveredTaskIds(thread)])
  const reports = new Map<string, Promise<TaskReport | null>>()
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
      if (
        ref === thread.id ||
        !(ids.has(ref) || cited.has(sourceKey({ kind: 'task_report', ref })))
      )
        return false
      return Boolean((await reportFor(ref))?.completion)
    },
    async read(kind: SourceKind, ref: string): Promise<SourceText | null> {
      const isCited = cited.has(sourceKey({ kind, ref }))
      if ((kind === 'comment' || kind === 'review') && /^C-\d+$/.test(ref)) {
        const comment = await unlessMissing(work.wrkq.comment.show({ id: ref }))
        if (comment?.id !== ref || !comment.task || comment.deletedAt) return null
        if (!isCited && !ids.has(comment.task)) return null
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
          : await unlessMissing(work.wrkq.envelope.show({ envelope: ref }))
        if (!envelope || envelope.id !== ref) return null
        const grounded =
          isCited ||
          (envelope.roomKind === 'task'
            ? ids.has(envelope.roomKey) &&
              (!envelope.taskId || envelope.taskId === envelope.roomKey)
            : Boolean(envelope.taskId && ids.has(envelope.taskId)))
        return grounded
          ? {
              author: envelope.from.principalRef ?? null,
              at: normalizeAt(envelope.createdAt),
              text: envelope.body,
            }
          : null
      }
      if (kind === 'task_report' && (isCited || ids.has(ref)) && ref !== thread.id) {
        const comment = (await reportFor(ref))?.completion
        if (!comment) return null
        const original = await unlessMissing(work.wrkq.comment.show({ id: comment.id }))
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
  const { outputs } = await loadThreadEvidence(work, thread)
  const context = sourceContext(work, thread, citedSources(outputs))
  const found = await context.read(kind as SourceKind, ref)
  if (!found) throw new ThreadRequestError('source_unavailable', 404)
  return {
    source: { kind, ref, label: ref, resolved: true },
    author: found.author,
    at: found.at,
    ...utf8Excerpt(found.text, 4096),
    ...(found.refs?.length ? { refs: found.refs } : {}),
  }
}
