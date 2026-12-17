import { createHash } from 'node:crypto'
import { type WorkClient, WorkRpcError, type WrkqAttachment } from '@wrkq/client'
import {
  MOBILE_IMAGE_INPUT,
  type MobileImageInputStore,
  THOUGHT_UPLOAD_SCOPE_PREFIX,
  type ThoughtImagePlan,
} from '../mobile-image-input-store.js'
import {
  type FittedThoughtImage,
  MAX_THOUGHT_IMAGE_BYTES,
  fitThoughtImage,
} from './thread-image-fit.js'
import { LANCE, type Thread, ThreadRequestError, missingThreadRecord } from './thread-records.js'

const attachmentIdPattern = /^ATT-\d+$/
const uploadIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
export const metaKey = 'acpThoughtImages'
export const imageOnlyBody = '[Attached images]'
export type StoredImage = ThoughtImagePlan & { id: string }
export type ThoughtImageMetadata = { v: 1; imageOnly: boolean; images: StoredImage[] }
type ImageInput = { contentType: FittedThoughtImage['contentType']; bytes: Buffer }
type Comment = Awaited<ReturnType<WorkClient['wrkq']['comment']['show']>>

export type ThoughtImageRef = Omit<StoredImage, 'checksum'> & { kind: 'image'; url: string }

export type ThoughtSaveTimings = {
  attachmentsMs: number
  commentCommitMs: number
  commentId?: string
}

export function thoughtUploadScope(thread: Thread): string {
  return THOUGHT_UPLOAD_SCOPE_PREFIX + thread.id
}

export function parseThoughtImageUploads(value: unknown): string[] {
  if (value === undefined) return []
  if (
    !Array.isArray(value) ||
    value.length > MOBILE_IMAGE_INPUT.maxImagesPerInput ||
    value.some((id) => typeof id !== 'string' || !uploadIdPattern.test(id)) ||
    new Set(value).size !== value.length
  ) {
    throw new ThreadRequestError('invalid_image_upload_ids')
  }
  return value
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function isStoredImage(value: unknown): value is StoredImage {
  const candidate = record(value)
  if (!candidate) return false
  const { id, contentType, sizeBytes, width, height, checksum } = candidate
  return (
    typeof id === 'string' &&
    attachmentIdPattern.test(id) &&
    (contentType === 'image/png' || contentType === 'image/jpeg') &&
    positiveInteger(sizeBytes) &&
    sizeBytes <= MAX_THOUGHT_IMAGE_BYTES &&
    positiveInteger(width) &&
    positiveInteger(height) &&
    typeof checksum === 'string' &&
    /^[0-9a-f]{64}$/.test(checksum)
  )
}

export function thoughtImageMetadata(comment: {
  meta?: unknown
  createdByPrincipalRef?: string | undefined
}): ThoughtImageMetadata | null | undefined {
  const value = record(comment.meta)?.[metaKey]
  if (comment.createdByPrincipalRef !== LANCE || value === undefined) return undefined
  const metadata = record(value)
  if (!metadata || metadata['v'] !== 1 || typeof metadata['imageOnly'] !== 'boolean') return null
  const images = metadata['images']
  if (
    !Array.isArray(images) ||
    !images.length ||
    images.length > MOBILE_IMAGE_INPUT.maxImagesPerInput ||
    !images.every(isStoredImage) ||
    new Set(images.map(({ id }) => id)).size !== images.length
  )
    return null
  return { v: 1, imageOnly: metadata['imageOnly'], images }
}

export async function threadAttachments(work: WorkClient, thread: Thread) {
  const attachments = new Map<string, WrkqAttachment>()
  let cursor: string | undefined
  do {
    const page = await work.wrkq.attachment.list({
      task: thread.id,
      limit: 200,
      ...(cursor ? { cursor } : {}),
    })
    for (const item of page.items) {
      if (item.taskUuid === thread.uuid) attachments.set(item.id, item)
    }
    cursor = page.nextCursor
  } while (cursor)
  return attachments
}

type ThoughtImageAttachment = Pick<WrkqAttachment, 'id' | 'mimeType' | 'sizeBytes' | 'checksum'>

export function matchesPlan(
  attachment: ThoughtImageAttachment,
  expected: ThoughtImagePlan
): boolean {
  return (
    attachmentIdPattern.test(attachment.id) &&
    attachment.mimeType === expected.contentType &&
    attachment.sizeBytes === expected.sizeBytes &&
    attachment.checksum === expected.checksum
  )
}

export function attachedThoughtRefs(
  thread: Thread,
  commentId: string,
  metadata: ThoughtImageMetadata,
  attachments: ReadonlyMap<string, ThoughtImageAttachment>
): ThoughtImageRef[] | null {
  const refs: ThoughtImageRef[] = []
  for (const { id, checksum, ...image } of metadata.images) {
    const attachment = attachments.get(id)
    if (!attachment || !matchesPlan(attachment, { checksum, ...image })) return null
    refs.push({
      kind: 'image',
      id,
      ...image,
      url: `/v1/mobile/c2/threads/${thread.id}/thought-images/${id}?commentId=${commentId}`,
    })
  }
  return refs
}

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

export function thoughtConflict(): never {
  throw new ThreadRequestError('request_id_conflict', 409)
}

/** wrkq's keyed receipt check precedes validation. A parentless miss cannot write. */
async function requireUnusedCommentKey(work: WorkClient, idempotencyKey: string): Promise<void> {
  try {
    await work.wrkq.comment.add({ body: 'ACP legacy thought receipt probe', idempotencyKey })
  } catch (error) {
    if (error instanceof WorkRpcError) {
      if (error.domainCode === 'WRKQ_CONFLICT' && error.data?.['idempotencyKey'] === idempotencyKey)
        thoughtConflict()
      const fields = error.data?.['fields']
      if (
        error.domainCode === 'WRKQ_VALIDATION' &&
        Array.isArray(fields) &&
        fields.length === 2 &&
        fields[0] === 'task' &&
        fields[1] === 'container'
      )
        return
    }
    throw new ThreadRequestError('thought_receipt_unconfirmed', 503)
  }
  throw new ThreadRequestError('thought_receipt_unconfirmed', 503)
}

function upload(store: MobileImageInputStore, scope: string, id: string): ImageInput {
  const staged = store.readUpload(scope, id)
  if (!staged) throw new ThreadRequestError('thought_image_upload_not_found', 404)
  return staged
}

function plan({ bytes: _bytes, ...descriptor }: FittedThoughtImage): ThoughtImagePlan {
  return descriptor
}

function filename(key: string, index: number, expected: ThoughtImagePlan): string {
  const ext = expected.contentType === 'image/png' ? 'png' : 'jpg'
  return `thought-${sha256(key)}-${index + 1}.${ext}`
}

function savedImage(
  attachments: ReadonlyMap<string, WrkqAttachment>,
  name: string,
  expected: ThoughtImagePlan
): WrkqAttachment | undefined {
  const attachment = [...attachments.values()].find((item) => item.filename === name)
  if (attachment && !matchesPlan(attachment, expected)) thoughtConflict()
  return attachment
}

export async function writeAttachment(
  work: WorkClient,
  thread: Thread,
  name: string,
  expected: ThoughtImagePlan,
  bytes: Buffer,
  idempotencyKey = `acp/thread/thought-image/${name}`
): Promise<WrkqAttachment> {
  try {
    const result = await work.call<{ committed: boolean; attachment?: WrkqAttachment }>(
      'wrkq.attachment.addBytes',
      {
        task: thread.id,
        actor: LANCE,
        filename: name,
        mimeType: expected.contentType,
        idempotencyKey,
        seq: 0,
        final: true,
        contentBase64: bytes.toString('base64'),
      }
    )
    const attachment = result.attachment
    if (
      result.committed &&
      attachment?.taskUuid === thread.uuid &&
      attachment.filename === name &&
      matchesPlan(attachment, expected)
    )
      return attachment
    throw new ThreadRequestError('thought_attachment_unconfirmed', 503)
  } catch (error) {
    const recovered = savedImage(await threadAttachments(work, thread), name, expected)
    if (recovered) return recovered
    throw error
  }
}

export async function prepareThoughtImages(
  work: WorkClient,
  thread: Thread,
  idempotencyKey: string,
  body: string,
  uploadIds: string[],
  store: MobileImageInputStore,
  feedback: boolean,
  scope = thoughtUploadScope(thread),
  requireUnusedKey = requireUnusedCommentKey
): Promise<ThoughtImageMetadata> {
  let reservation = store.readThoughtRequest(idempotencyKey)
  const fingerprint = sha256(
    JSON.stringify(feedback ? [body, uploadIds, thread.id] : [body, uploadIds])
  )
  const fitted = new Map<number, FittedThoughtImage>()
  if (!reservation) {
    await requireUnusedKey(work, idempotencyKey)
    for (const [index, uploadId] of uploadIds.entries()) {
      const staged = upload(store, scope, uploadId)
      fitted.set(index, await fitThoughtImage(staged.bytes, staged.contentType))
    }
    reservation = store.reserveThoughtRequest(idempotencyKey, {
      fingerprint,
      images: [...fitted.values()].map(plan),
    })
  }
  if (reservation.fingerprint !== fingerprint) thoughtConflict()
  const attachments = await threadAttachments(work, thread)
  const pending = reservation.images.map((expected, index) => {
    const name = filename(idempotencyKey, index, expected)
    return { name, expected, saved: savedImage(attachments, name, expected) }
  })
  if (pending.some(({ saved }) => !saved) && !fitted.size) {
    // An occupied key here is already published. Never replace a deleted attachment.
    await requireUnusedKey(work, idempotencyKey)
    for (const [index, uploadId] of uploadIds.entries()) {
      if (pending[index]?.saved) continue
      const staged = upload(store, scope, uploadId)
      fitted.set(index, await fitThoughtImage(staged.bytes, staged.contentType))
    }
  }
  for (const [index, image] of fitted) {
    const expected = pending[index]?.expected
    if (
      !expected ||
      image.checksum !== expected.checksum ||
      image.contentType !== expected.contentType ||
      image.sizeBytes !== expected.sizeBytes ||
      image.width !== expected.width ||
      image.height !== expected.height
    )
      thoughtConflict()
  }
  const images: StoredImage[] = []
  for (const [index, item] of pending.entries()) {
    let attachment = item.saved
    if (!attachment) {
      const bytes = fitted.get(index)?.bytes
      if (!bytes) throw new ThreadRequestError('thought_attachment_unconfirmed', 503)
      attachment = await writeAttachment(work, thread, item.name, item.expected, bytes)
    }
    images.push({ id: attachment.id, ...item.expected })
  }
  const metadata: ThoughtImageMetadata = { v: 1, imageOnly: !body.trim(), images }
  const fresh = await threadAttachments(work, thread)
  if (!attachedThoughtRefs(thread, '', metadata, fresh))
    throw new ThreadRequestError('thought_attachment_unconfirmed', 503)
  return metadata
}

export async function commitThoughtComment(
  work: WorkClient,
  thread: Thread,
  requestId: string,
  body: string,
  uploadIds: string[],
  store: MobileImageInputStore | undefined,
  timings: ThoughtSaveTimings,
  feedbackProjectId?: string,
  uploadScope?: string
): Promise<Comment> {
  // Across a feedback remap the owner sees the same key with a different task.
  const idempotencyKey = feedbackProjectId
    ? `acp/app-feedback/${feedbackProjectId}/thought/${requestId}`
    : `acp/thread/${thread.id}/thought/${requestId}`
  let metadata: ThoughtImageMetadata | undefined
  if (uploadIds.length) {
    if (!store) throw new ThreadRequestError('upload_unavailable', 503)
    const startedAt = performance.now()
    try {
      metadata = await prepareThoughtImages(
        work,
        thread,
        idempotencyKey,
        body,
        uploadIds,
        store,
        feedbackProjectId !== undefined,
        uploadScope
      )
    } finally {
      timings.attachmentsMs = Math.round(performance.now() - startedAt)
    }
  } else if (store?.readThoughtRequest(idempotencyKey)) {
    thoughtConflict()
  }
  const startedAt = performance.now()
  const comment = await work.wrkq.comment
    .add({
      task: thread.id,
      actor: LANCE,
      body: metadata?.imageOnly ? imageOnlyBody : body,
      idempotencyKey,
      ...(metadata && { meta: { [metaKey]: metadata } }),
    })
    .finally(() => {
      timings.commentCommitMs = Math.round(performance.now() - startedAt)
    })
  timings.commentId = comment.id
  if (!metadata) return comment
  const live = await liveComment(work, thread, comment.id)
  if (!live) throw new ThreadRequestError('thought_not_found', 404)
  return live
}

export async function liveComment(work: WorkClient, thread: Thread, id: string) {
  try {
    const comment = await work.wrkq.comment.show({ id })
    if (comment.id === id && comment.task === thread.id && !comment.deletedAt) return comment
  } catch (error) {
    if (!missingThreadRecord(error)) throw error
  }
}

export async function readThoughtImage(
  work: WorkClient,
  thread: Thread,
  id: string,
  commentId: string | null
): Promise<Response> {
  const notFound = () => new ThreadRequestError('thought_image_not_found', 404)
  if (!attachmentIdPattern.test(id) || !commentId || !/^C-\d+$/.test(commentId)) throw notFound()
  const comment = await liveComment(work, thread, commentId)
  const metadata = comment && thoughtImageMetadata(comment)
  const image = metadata?.images.find((item) => item.id === id)
  if (
    !image ||
    !metadata ||
    !attachedThoughtRefs(thread, commentId, metadata, await threadAttachments(work, thread))
  )
    throw notFound()
  return imageResponse(await readAttachmentBytes(work, thread, image), image.contentType)
}

export async function readAttachmentBytes(
  work: WorkClient,
  thread: Thread,
  image: StoredImage
): Promise<Buffer> {
  const { id } = image
  let content: WrkqAttachment & { contentBase64: string; offset: number; eof: boolean }
  try {
    content = await work.call('wrkq.attachment.getBytes', { id, limit: MAX_THOUGHT_IMAGE_BYTES })
  } catch (error) {
    if (missingThreadRecord(error)) throw new ThreadRequestError('thought_image_not_found', 404)
    throw error
  }
  const bytes = Buffer.from(content.contentBase64, 'base64')
  if (
    content.id !== id ||
    content.taskUuid !== thread.uuid ||
    content.offset !== 0 ||
    !content.eof ||
    !matchesPlan(content, image) ||
    bytes.length !== image.sizeBytes ||
    sha256(bytes) !== image.checksum
  )
    throw new ThreadRequestError('thought_image_unconfirmed', 503)
  return bytes
}

export function imageResponse(bytes: Buffer, contentType: StoredImage['contentType']): Response {
  return new Response(new Uint8Array(bytes), {
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(bytes.length),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
