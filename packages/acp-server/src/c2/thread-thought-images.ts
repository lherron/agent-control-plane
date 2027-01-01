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
  originalThoughtImage,
} from './thread-image-fit.js'
import { LANCE, type Thread, ThreadRequestError, missingThreadRecord } from './thread-records.js'

const attachmentIdPattern = /^ATT-\d+$/
const uploadIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
export const metaKey = 'acpThoughtImages'
export const imageOnlyBody = '[Attached images]'
export type StoredImage = ThoughtImagePlan & {
  id: string
  /** The stored ≤512 KiB copy refs describe; absent on pre-original photos. */
  small?: ThoughtImagePlan & { id: string }
}
export type ThoughtImageMetadata = { v: 1 | 2; imageOnly: boolean; images: StoredImage[] }
type ImageInput = { contentType: FittedThoughtImage['contentType']; bytes: Buffer }
type Comment = Awaited<ReturnType<WorkClient['wrkq']['comment']['show']>>

export type ThoughtImageRef = Omit<StoredImage, 'checksum' | 'small'> & {
  kind: 'image'
  url: string
}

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

function isImagePlan(value: unknown, maxBytes: number): boolean {
  const candidate = record(value)
  if (!candidate) return false
  const { contentType, sizeBytes, width, height, checksum } = candidate
  return (
    (contentType === 'image/png' || contentType === 'image/jpeg') &&
    positiveInteger(sizeBytes) &&
    sizeBytes <= maxBytes &&
    positiveInteger(width) &&
    positiveInteger(height) &&
    typeof checksum === 'string' &&
    /^[0-9a-f]{64}$/.test(checksum)
  )
}

export function isStoredImage(value: unknown): value is StoredImage {
  const candidate = record(value)
  if (!candidate) return false
  const { id, small } = candidate
  const smallRecord = record(small)
  return (
    typeof id === 'string' &&
    attachmentIdPattern.test(id) &&
    isImagePlan(candidate, MOBILE_IMAGE_INPUT.maxBytes) &&
    (small === undefined ||
      (typeof smallRecord?.['id'] === 'string' &&
        attachmentIdPattern.test(smallRecord['id']) &&
        isImagePlan(small, MAX_THOUGHT_IMAGE_BYTES)))
  )
}

export function thoughtImageMetadata(comment: {
  meta?: unknown
  createdByPrincipalRef?: string | undefined
}): ThoughtImageMetadata | null | undefined {
  const value = record(comment.meta)?.[metaKey]
  if (comment.createdByPrincipalRef !== LANCE || value === undefined) return undefined
  const metadata = record(value)
  if (
    !metadata ||
    (metadata['v'] !== 1 && metadata['v'] !== 2) ||
    typeof metadata['imageOnly'] !== 'boolean'
  )
    return null
  const images = metadata['images']
  if (
    !Array.isArray(images) ||
    !images.length ||
    images.length > MOBILE_IMAGE_INPUT.maxImagesPerInput ||
    !images.every(isStoredImage) ||
    new Set(images.map(({ id }) => id)).size !== images.length
  )
    return null
  return { v: metadata['v'], imageOnly: metadata['imageOnly'], images }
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
  for (const { id, small, ...original } of metadata.images) {
    const attachment = attachments.get(id)
    if (!attachment || !matchesPlan(attachment, original)) return null
    // Installed phone builds validate refs against the small copy they load.
    const shown = small ?? { ...original, id }
    refs.push({
      kind: 'image',
      id,
      contentType: shown.contentType,
      sizeBytes: shown.sizeBytes,
      width: shown.width,
      height: shown.height,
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

/** Re-derive an unsaved upload's plan, from its stored attachment if staged bytes are gone. */
async function refitStaged(
  work: WorkClient,
  thread: Thread,
  attachments: ReadonlyMap<string, WrkqAttachment>,
  key: string,
  index: number,
  store: MobileImageInputStore,
  scope: string,
  uploadId: string
): Promise<FittedThoughtImage> {
  try {
    const staged = upload(store, scope, uploadId)
    return await originalThoughtImage(staged.bytes, staged.contentType)
  } catch (error) {
    if (!(error instanceof ThreadRequestError && error.status === 404)) throw error
    for (const ext of ['png', 'jpg'] as const) {
      const candidate = [...attachments.values()].find(
        (item) => item.filename === `thought-${sha256(key)}-${index + 1}.${ext}`
      )
      if (
        !candidate?.checksum ||
        (candidate.mimeType !== 'image/png' && candidate.mimeType !== 'image/jpeg')
      )
        continue
      const contentType = candidate.mimeType
      const bytes = await readAttachmentBytes(work, thread, {
        id: candidate.id,
        contentType,
        sizeBytes: candidate.sizeBytes,
        checksum: candidate.checksum,
        width: 1,
        height: 1,
      })
      return await originalThoughtImage(bytes, contentType)
    }
    throw error
  }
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

const ATTACHMENT_CHUNK_BYTES = 1024 * 1024
type AddBytesResult = { committed: boolean; uploadId?: string; attachment?: WrkqAttachment }

/** Upload in 1 MiB pieces. A lost session (wrkqd restart) restarts from seq 0. */
async function uploadInPieces(
  work: WorkClient,
  thread: Thread,
  name: string,
  expected: ThoughtImagePlan,
  bytes: Buffer,
  idempotencyKey: string
): Promise<WrkqAttachment> {
  for (let attempt = 0; ; attempt++) {
    try {
      let uploadId: string | undefined
      let result: AddBytesResult | undefined
      const pieces = Math.max(1, Math.ceil(bytes.length / ATTACHMENT_CHUNK_BYTES))
      for (let seq = 0; seq < pieces; seq++) {
        result = await work.call<AddBytesResult>('wrkq.attachment.addBytes', {
          task: thread.id,
          actor: LANCE,
          filename: name,
          mimeType: expected.contentType,
          idempotencyKey,
          ...(uploadId ? { uploadId } : {}),
          seq,
          final: seq === pieces - 1,
          contentBase64: bytes
            .subarray(seq * ATTACHMENT_CHUNK_BYTES, (seq + 1) * ATTACHMENT_CHUNK_BYTES)
            .toString('base64'),
        })
        if (result.uploadId && result.uploadId !== 'replayed') uploadId = result.uploadId
        if (result.committed) break
      }
      const attachment = result?.attachment
      if (
        result?.committed &&
        attachment?.taskUuid === thread.uuid &&
        attachment.filename === name &&
        matchesPlan(attachment, expected)
      )
        return attachment
      throw new ThreadRequestError('thought_attachment_unconfirmed', 503)
    } catch (error) {
      if (error instanceof WorkRpcError && error.domainCode === 'WRKQ_NOT_FOUND' && attempt < 2)
        continue
      throw error
    }
  }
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
    return await uploadInPieces(work, thread, name, expected, bytes, idempotencyKey)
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
  let keyChecked = false
  if (!reservation) {
    await requireUnusedKey(work, idempotencyKey)
    keyChecked = true
    for (const [index, uploadId] of uploadIds.entries()) {
      const staged = upload(store, scope, uploadId)
      fitted.set(index, await originalThoughtImage(staged.bytes, staged.contentType))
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
    for (const [index, uploadId] of uploadIds.entries()) {
      if (pending[index]?.saved) continue
      fitted.set(
        index,
        await refitStaged(work, thread, attachments, idempotencyKey, index, store, scope, uploadId)
      )
    }
  }
  for (const [index, image] of fitted) {
    const item = pending[index]
    if (!item) thoughtConflict()
    if (
      image.checksum === item.expected.checksum &&
      image.contentType === item.expected.contentType &&
      image.sizeBytes === item.expected.sizeBytes &&
      image.width === item.expected.width &&
      image.height === item.expected.height
    )
      continue
    // A reservation made before originals were kept holds the shrunken plan
    // for a staged upload that was never attached. Adopt the original plan
    // for that upload rather than failing its thought.
    if (item.saved) thoughtConflict()
    const expected = plan(image)
    item.expected = expected
    item.name = filename(idempotencyKey, index, expected)
    item.saved = savedImage(attachments, item.name, expected)
  }
  // An occupied key here is already published. Never replace a deleted attachment.
  if (!keyChecked && pending.some(({ saved }) => !saved))
    await requireUnusedKey(work, idempotencyKey)
  const images: StoredImage[] = []
  for (const [index, item] of pending.entries()) {
    let attachment = item.saved
    if (!attachment) {
      const bytes = fitted.get(index)?.bytes
      if (!bytes) throw new ThreadRequestError('thought_attachment_unconfirmed', 503)
      attachment = await writeAttachment(work, thread, item.name, item.expected, bytes)
    }
    const bytes =
      fitted.get(index)?.bytes ??
      (await readAttachmentBytes(work, thread, { id: attachment.id, ...item.expected }))
    const fittedSmall = await fitThoughtImage(bytes, item.expected.contentType)
    const smallPlan = plan(fittedSmall)
    let small: StoredImage['small']
    if (fittedSmall.checksum === item.expected.checksum) {
      small = { id: attachment.id, ...item.expected }
    } else {
      const ext = smallPlan.contentType === 'image/png' ? 'png' : 'jpg'
      const smallName = `thought-${sha256(idempotencyKey)}-${index + 1}-small.${ext}`
      const smallAttachment = await writeAttachment(
        work,
        thread,
        smallName,
        smallPlan,
        fittedSmall.bytes
      )
      small = { id: smallAttachment.id, ...smallPlan }
    }
    images.push({ id: attachment.id, ...item.expected, small })
  }
  const metadata: ThoughtImageMetadata = { v: 2, imageOnly: !body.trim(), images }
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
  if (store) {
    const scope = uploadScope ?? thoughtUploadScope(thread)
    for (const id of uploadIds) store.deleteUpload(scope, id)
  }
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

const SMALL_COPY_CACHE_BYTES = 32 * 1024 * 1024
const smallCopies = new Map<string, FittedThoughtImage>()
let smallCopyBytes = 0

export function primeSmallCopy(
  id: string,
  originalChecksum: string,
  fitted: FittedThoughtImage
): void {
  const key = `${id}:${originalChecksum}`
  const previous = smallCopies.get(key)
  if (previous) smallCopyBytes -= previous.bytes.length
  smallCopies.delete(key)
  smallCopies.set(key, fitted)
  smallCopyBytes += fitted.bytes.length
  for (const [oldestKey, oldest] of smallCopies) {
    if (smallCopyBytes <= SMALL_COPY_CACHE_BYTES || oldestKey === key) break
    smallCopies.delete(oldestKey)
    smallCopyBytes -= oldest.bytes.length
  }
}

/** The stored small copy of an original, fetched from wrkq (cached in memory). */
export async function smallCopy(
  work: WorkClient,
  thread: Thread,
  image: StoredImage
): Promise<FittedThoughtImage> {
  const shown = image.small ?? {
    id: image.id,
    contentType: image.contentType,
    sizeBytes: image.sizeBytes,
    width: image.width,
    height: image.height,
    checksum: image.checksum,
  }
  const key = `${shown.id}:${shown.checksum}`
  const hit = smallCopies.get(key)
  if (hit) {
    smallCopies.delete(key)
    smallCopies.set(key, hit)
    return hit
  }
  const fitted: FittedThoughtImage = {
    bytes: await readAttachmentBytes(work, thread, shown),
    contentType: shown.contentType,
    sizeBytes: shown.sizeBytes,
    width: shown.width,
    height: shown.height,
    checksum: shown.checksum,
  }
  primeSmallCopy(shown.id, shown.checksum, fitted)
  return fitted
}

export async function readThoughtImage(
  work: WorkClient,
  thread: Thread,
  id: string,
  commentId: string | null,
  variant: string | null = null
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
  if (variant === 'original')
    return imageResponse(await readAttachmentBytes(work, thread, image), image.contentType)
  const small = await smallCopy(work, thread, image)
  return imageResponse(small.bytes, small.contentType)
}

export async function readAttachmentBytes(
  work: WorkClient,
  thread: Thread,
  image: StoredImage
): Promise<Buffer> {
  const { id } = image
  type BytesPage = WrkqAttachment & { contentBase64: string; offset: number; eof: boolean }
  const pieces: Buffer[] = []
  let offset = 0
  let last: BytesPage | undefined
  try {
    for (;;) {
      const page: BytesPage = await work.call('wrkq.attachment.getBytes', {
        id,
        offset,
        limit: ATTACHMENT_CHUNK_BYTES,
      })
      if (page.id !== id || page.taskUuid !== thread.uuid || page.offset !== offset)
        throw new ThreadRequestError('thought_image_unconfirmed', 503)
      const piece = Buffer.from(page.contentBase64, 'base64')
      pieces.push(piece)
      offset += piece.length
      last = page
      if (page.eof) break
      if (!piece.length) throw new ThreadRequestError('thought_image_unconfirmed', 503)
    }
  } catch (error) {
    if (error instanceof ThreadRequestError) throw error
    if (missingThreadRecord(error)) throw new ThreadRequestError('thought_image_not_found', 404)
    throw error
  }
  const bytes = Buffer.concat(pieces)
  if (
    !last ||
    !matchesPlan(last, image) ||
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
      ETag: `"${sha256(bytes)}"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
