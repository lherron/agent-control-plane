/** Lance's edit of a saved thought: new text, more photos, and the line that tells Vesta what changed. */
import { type WorkClient, WorkRpcError, type WrkqComment } from '@wrkq/client'
import { MOBILE_IMAGE_INPUT, type MobileImageInputStore } from '../mobile-image-input-store.js'
import { splitFeedbackContext, withFeedbackContext } from './app-feedback-target.js'
import type { ThreadContext } from './thread-context.js'
import { LANCE, type Thread, ThreadRequestError } from './thread-records.js'
import {
  type ThoughtImageMetadata,
  imageOnlyBody,
  liveComment,
  metaKey,
  prepareThoughtImages,
  sha256,
  thoughtConflict,
  thoughtImageMetadata,
  thoughtUploadScope,
} from './thread-thought-images.js'
import { commentDto, projectThought } from './thread-workspace-rows.js'

type ThoughtEdit = {
  requestId: string
  expectEtag: number
  body: string
  uploadIds: string[]
  store: MobileImageInputStore | undefined
}
type ThoughtWake = { text: string; images: string[] }
/** Saved before the owner write, so a retry sends the same change whatever the thought says now. */
type EditPlan = {
  fingerprint: string
  patch: { body: string; meta?: Record<string, unknown> }
  wake: ThoughtWake
}

/** The text Lance typed after what was already there, or undefined when he changed it. */
function appendedText(before: string, after: string): string | undefined {
  const base = before.trimEnd()
  if (!base || !after.startsWith(base)) return undefined
  const added = after.slice(base.length)
  // "cat" to "category" is a changed word, not an addition.
  if (/[\p{L}\p{N}]$/u.test(base) && /^[\p{L}\p{N}]/u.test(added)) return undefined
  return added.trim() || undefined
}

function wakeText(thread: Thread, commentId: string, before: string, after: string): string {
  const added = appendedText(before, after)
  return added
    ? `[c2] Lance added to a thought on ${thread.id} (${commentId}): ${added}`
    : `[c2] Lance edited a thought on ${thread.id} (${commentId}): ${after || (before && '[text removed]')}`
}

async function ownThought(work: WorkClient, thread: Thread, id: string) {
  const comment = /^C-\d+$/.test(id) ? await liveComment(work, thread, id) : undefined
  if (!comment) throw new ThreadRequestError('thought_not_found', 404)
  if (comment.createdByPrincipalRef !== LANCE) throw new ThreadRequestError('not_your_thought', 403)
  return comment
}

async function thoughtDto(work: WorkClient, thread: Thread, comment: WrkqComment) {
  const projected = await projectThought(work, thread, comment)
  if (!projected) throw new ThreadRequestError('thought_attachment_unconfirmed', 503)
  return commentDto(projected)
}

export async function editThought(
  ctx: ThreadContext,
  work: WorkClient,
  thread: Thread,
  commentId: string,
  { requestId, expectEtag, body, uploadIds, store }: ThoughtEdit
) {
  const journal = ctx.deps.interfaceStore?.c2ThreadRequests
  if (!journal) throw new ThreadRequestError('thought_edit_unavailable', 503)
  if (thread.state !== 'open') throw new ThreadRequestError('thread_closed', 409)
  const current = await ownThought(work, thread, commentId)
  const stale = async (comment: WrkqComment) => ({
    ok: false as const,
    outcome: 'conflict' as const,
    reason: 'thought_changed' as const,
    comment: await thoughtDto(work, thread, comment),
    wake: undefined,
  })

  const key = `acp/thread/${thread.id}/thought-edit/${requestId}`
  const fingerprint = sha256(JSON.stringify([commentId, expectEtag, body, uploadIds]))
  const saved = journal.get(key)?.session_json
  let plan = saved ? (JSON.parse(saved) as EditPlan) : undefined
  if (plan && plan.fingerprint !== fingerprint) thoughtConflict()
  if (!plan) {
    if (current.etag !== expectEtag) return stale(current)
    const metadata = thoughtImageMetadata(current)
    if (metadata === null) throw new ThreadRequestError('thought_not_found', 404)
    const kept = metadata?.images ?? []
    if (kept.length + uploadIds.length > MOBILE_IMAGE_INPUT.maxImagesPerInput)
      throw new ThreadRequestError('too_many_images')
    if (!body.trim() && !kept.length && !uploadIds.length)
      throw new ThreadRequestError('body_required')

    const { words, context } = splitFeedbackContext(metadata?.imageOnly ? '' : current.body)
    const after = body.trimEnd()
    if (!uploadIds.length && after === words.trimEnd())
      return {
        ok: true as const,
        comment: await thoughtDto(work, thread, current),
        wake: undefined,
      }

    let added: ThoughtImageMetadata['images'] = []
    if (uploadIds.length) {
      if (!store) throw new ThreadRequestError('upload_unavailable', 503)
      const prepared = await prepareThoughtImages(
        work,
        thread,
        key,
        body,
        uploadIds,
        store,
        false,
        thoughtUploadScope(thread),
        // No saved plan means this key has never reached the owner.
        async () => {}
      )
      added = prepared.images
    }
    const text = context ? withFeedbackContext(after, context) : after
    const images = [...kept, ...added]
    const imageOnly = !text.trim()
    plan = {
      fingerprint,
      patch: {
        body: imageOnly ? imageOnlyBody : text,
        ...(images.length && {
          meta: {
            ...current.meta,
            [metaKey]: { v: 1, imageOnly, images } satisfies ThoughtImageMetadata,
          },
        }),
      },
      wake: {
        text: wakeText(thread, commentId, words, after),
        images: added.map(({ id }) => id),
      },
    }
    journal.reserve(key, thread.id, Date.now(), JSON.stringify(plan))
  }

  try {
    const comment = await work.call<WrkqComment>('wrkq.comment.update', {
      id: commentId,
      actor: LANCE,
      ...plan.patch,
      ifMatch: expectEtag,
      idempotencyKey: key,
    })
    return {
      ok: true as const,
      comment: await thoughtDto(work, thread, comment),
      wake: plan.wake,
    }
  } catch (error) {
    if (
      error instanceof WorkRpcError &&
      error.domainCode === 'WRKQ_CONFLICT' &&
      error.data?.['currentEtag'] !== undefined
    )
      return stale(await ownThought(work, thread, commentId))
    throw error
  }
}
