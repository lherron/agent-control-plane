/**
 * Workspace rows: owner comments, envelopes and evidence outputs as the DTOs
 * and activity items the workspace surfaces return, plus Lance's thought write.
 */
import type { WorkClient } from '@wrkq/client'
import type { MobileImageInputStore } from '../mobile-image-input-store.js'
import { type WorkspaceOutput, outputText } from './thread-extensions.js'
import { LANCE, type Thread, ThreadRequestError, record } from './thread-records.js'
import {
  type ThoughtImageRef,
  type ThoughtSaveTimings,
  attachedThoughtRefs,
  commitThoughtComment,
  thoughtImageMetadata,
  threadAttachments,
} from './thread-thought-images.js'
import { normalizeAt } from './thread-timeline.js'

/** The kernel's threads module wakes Vesta from the saved comment; phones still expect this field. */
export const pendingVestaWake = { status: 'pending', ok: false, reason: 'pending' } as const

type Comment = Awaited<ReturnType<WorkClient['wrkq']['comment']['show']>>
export type ReadComment = Pick<Comment, 'id' | 'body' | 'createdAt' | 'createdByPrincipalRef'> & {
  etag?: number | undefined
  updatedAt?: string | undefined
  scope?: string | undefined
  meta?: unknown
  refs?: ThoughtImageRef[]
}
export type Envelope = Awaited<ReturnType<WorkClient['wrkq']['envelope']['show']>>
export type Activity = {
  kind: string
  author: string | null
  at: string
  text: string
  ref: string
  etag?: number
  refs?: ThoughtImageRef[]
}

export function firstLine(body: string): string {
  return body.trimStart().split('\n', 1)[0] ?? ''
}

/** Newest first, then by ref, then by kind. */
export function activityOrder(a: Activity, b: Activity): number {
  return (
    b.at.localeCompare(a.at) ||
    b.ref.localeCompare(a.ref, undefined, { numeric: true }) ||
    a.kind.localeCompare(b.kind)
  )
}

export function commentDto(comment: ReadComment, clean = false) {
  return {
    id: comment.id,
    body: clean ? outputText(comment.body) : comment.body,
    author: comment.createdByPrincipalRef ?? null,
    at: normalizeAt(comment.createdAt),
    refs: comment.refs ?? [],
    ...(comment.createdByPrincipalRef === LANCE && {
      etag: comment.etag,
      ...(comment.updatedAt && { editedAt: normalizeAt(comment.updatedAt) }),
    }),
  }
}

/** A thread comment with its confirmed image refs; null when its images are not all attached. */
export async function projectThought(
  work: WorkClient,
  thread: Thread,
  comment: ReadComment,
  attachments?: Parameters<typeof attachedThoughtRefs>[3]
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

export function commentActivity(comment: ReadComment): Activity {
  return {
    kind: comment.createdByPrincipalRef === LANCE ? 'thought' : 'system',
    author: comment.createdByPrincipalRef ?? null,
    at: normalizeAt(comment.createdAt),
    text: comment.body,
    ref: comment.id,
    ...(comment.refs?.length ? { refs: comment.refs } : {}),
  }
}

/** The label of a receipt the removed Ask Vesta exchange left in a thread's room. */
function pastAskReceipt(body: string): string | undefined {
  const header = 'c2-exchange/1 '
  if (!body.startsWith(header)) return undefined
  try {
    switch (record(JSON.parse(body.slice(header.length)))['kind']) {
      case 'accept':
        return 'Proposal acceptance reserved'
      case 'decline':
        return 'Proposal declined'
      case 'result':
        return 'Proposal accepted'
      case 'partial':
        return 'Proposal task created; link pending'
      case 'refusal':
        return 'Proposal action refused'
      case 'ask':
        return 'Ask delivery reserved'
    }
  } catch {
    return undefined
  }
}

/** An envelope's activity row. Past asks, answers and proposal receipts keep their own kind. */
export function envelopeActivity(envelope: Envelope): Activity {
  const note =
    envelope.from.principalRef === LANCE && envelope.obligation === 'note'
      ? pastAskReceipt(envelope.body)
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

export function outputActivity(output: WorkspaceOutput): Activity {
  return {
    kind: 'output',
    at: normalizeAt(output.reportedAt),
    author: output.reportedBy,
    ref: output.id,
    text: output.delivered,
  }
}

export async function addWorkspaceThought(
  work: WorkClient,
  thread: Thread,
  requestId: string,
  body: string,
  uploadIds: string[],
  store: MobileImageInputStore | undefined,
  timings: ThoughtSaveTimings,
  feedbackProjectId?: string,
  uploadScope?: string
) {
  const comment = await commitThoughtComment(
    work,
    thread,
    requestId,
    body,
    uploadIds,
    store,
    timings,
    feedbackProjectId,
    uploadScope
  )
  const projected = await projectThought(work, thread, comment)
  if (!projected) throw new ThreadRequestError('thought_attachment_unconfirmed', 503)
  return { ok: true, comment: commentDto(projected) }
}
