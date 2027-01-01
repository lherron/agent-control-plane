import { createHash } from 'node:crypto'
import type { WorkClient } from '@wrkq/client'
import { writeLogLine } from 'acp-core'
import {
  MOBILE_IMAGE_INPUT,
  type MobileImageInputStore,
  type PinnedThreadImage,
} from '../mobile-image-input-store.js'
import { fitThoughtImage, originalThoughtImage } from './thread-image-fit.js'
import {
  LANCE,
  THREAD_NOTE_IMAGE_LABEL,
  type Thread,
  ThreadRequestError,
  ownerConflict,
  reason,
  threadNoteManifest,
  unlessMissing,
} from './thread-records.js'
import { sequenceThread } from './thread-sequence.js'
import {
  type StoredImage,
  type ThoughtImageRef,
  imageResponse,
  isStoredImage,
  matchesPlan,
  readAttachmentBytes,
  smallCopy,
  threadAttachments,
  writeAttachment,
} from './thread-thought-images.js'

export function threadCreateUploadScope(requestId: string): string {
  return `thread-create:${requestId}`
}

function ownerUuid(key: string): string {
  const hex = createHash('sha256').update(`acp/thread/note-create/${key}`).digest('hex')
  // WRKQ's forceUuid validator requires the UUIDv4 wire shape.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

async function fitUploads(store: MobileImageInputStore, requestId: string, uploadIds: string[]) {
  const fitted: PinnedThreadImage[] = []
  for (const id of uploadIds) {
    const upload = store.readUpload(threadCreateUploadScope(requestId), id)
    if (!upload) throw new ThreadRequestError('thread_image_upload_not_found', 404)
    fitted.push(await originalThoughtImage(upload.bytes, upload.contentType))
  }
  return fitted
}

async function fetchIfPresent(work: WorkClient, thread: Thread, image: StoredImage) {
  try {
    return await readAttachmentBytes(work, thread, image)
  } catch (error) {
    if (error instanceof ThreadRequestError && error.status === 404) return undefined
    throw error
  }
}

async function saveNoteImage(
  work: WorkClient,
  thread: Thread,
  key: string,
  index: number,
  { bytes, ...plan }: PinnedThreadImage
): Promise<StoredImage> {
  const ext = plan.contentType === 'image/png' ? 'png' : 'jpg'
  let previous = ''
  // A removed receipt can still replay. Both key and physical path must
  // change, since the owner's unlink can outlive the old row's deletion.
  for (;;) {
    const name = `note-${key}-${index + 1}${previous}.${ext}`
    const attachment = await writeAttachment(
      work,
      thread,
      name,
      plan,
      bytes,
      `acp/thread/note-image/${name}`
    )
    const fittedSmall = await fitThoughtImage(bytes, plan.contentType)
    const { bytes: smallBytes, ...smallPlan } = fittedSmall
    let small: StoredImage['small']
    if (fittedSmall.checksum === plan.checksum) {
      small = { id: attachment.id, ...plan }
    } else {
      const smallExt = smallPlan.contentType === 'image/png' ? 'png' : 'jpg'
      const smallName = `note-${key}-${index + 1}${previous}-small.${smallExt}`
      const smallAttachment = await writeAttachment(
        work,
        thread,
        smallName,
        smallPlan,
        smallBytes,
        `acp/thread/note-image/${smallName}`
      )
      small = { id: smallAttachment.id, ...smallPlan }
    }
    const image = { ...plan, id: attachment.id, small }
    if (await fetchIfPresent(work, thread, image)) return image
    previous = `-${attachment.id}`
  }
}

type CreateParams = Parameters<WorkClient['wrkq']['task']['create']>[0]

export function createImageWorkstream(
  work: WorkClient,
  store: MobileImageInputStore | undefined,
  input: CreateParams & { idempotencyKey: string },
  {
    requestId,
    signature,
    uploadIds,
  }: { requestId: string; signature: string; uploadIds: string[] },
  markFixture: (thread: Thread) => Promise<void>
) {
  const key = input.idempotencyKey
  const uuid = ownerUuid(key)
  const conflict = () => new ThreadRequestError('request_id_conflict', 409)
  const pending = () => new ThreadRequestError('thread_image_create_unconfirmed', 503)
  const read = () => work.wrkq.task.show({ task: uuid })
  const create = async () => {
    try {
      return await work.wrkq.task.create({
        ...input,
        state: 'draft',
        forceUuid: uuid,
        labels: [...(input.labels ?? []), THREAD_NOTE_IMAGE_LABEL],
      })
    } catch (error) {
      if (ownerConflict(error)) throw conflict()
      throw error
    }
  }
  return sequenceThread(store ?? work, uuid, async () => {
    let thread = await unlessMissing(read())
    if (thread) {
      if (thread.kind !== 'workstream' || !thread.labels.includes(THREAD_NOTE_IMAGE_LABEL))
        throw conflict()
      // The original path encodes the form fingerprint. The owner checks the
      // receipt before resolving that path, even after the workstream moves.
      const receipt = await create()
      if (receipt.uuid !== uuid || receipt.id !== thread.id) throw pending()
      if (await threadNoteManifest(work, thread)) {
        store?.releaseThreadImagePin(key, signature)
        for (const id of uploadIds) store?.deleteUpload(threadCreateUploadScope(requestId), id)
        return thread
      }
    }
    if (!store) throw new ThreadRequestError('upload_unavailable', 503)
    let pin = store.readThreadImagePin(key)
    if (!pin && !thread) {
      const images = await fitUploads(store, requestId, uploadIds)
      pin = store.pinThreadImages(key, { fingerprint: signature, images })
      if (!pin) throw new ThreadRequestError('thread_image_pin_storage_full', 507)
    }
    if (!pin) throw pending()
    if (pin.fingerprint !== signature) throw conflict()

    try {
      if (!thread) {
        try {
          const receipt = await create()
          if (receipt.uuid !== uuid) throw pending()
        } catch (error) {
          if (error instanceof ThreadRequestError && error.message === 'request_id_conflict')
            store.releaseThreadImagePin(key, signature)
          throw error
        }
        thread = await read()
      }
      if (thread.state !== 'draft' && thread.state !== 'open') throw pending()
      await markFixture(thread)

      const manifest: StoredImage[] = []
      for (const [index, image] of pin.images.entries()) {
        manifest.push(await saveNoteImage(work, thread, key, index, image))
      }
      if (thread.state === 'draft') {
        thread = await work.wrkq.task.update({
          task: thread.id,
          actor: LANCE,
          expectEtag: thread.etag,
          patch: { state: 'open' },
        })
      }
      // A task fence does not cover an independent attachment removal. Use
      // the owner attachment set and verified files after promotion.
      const attachments = await threadAttachments(work, thread)
      for (const image of manifest) {
        const attachment = attachments.get(image.id)
        if (!attachment || !matchesPlan(attachment, image)) throw pending()
        if (!(await fetchIfPresent(work, thread, image))) throw pending()
      }
      await work.wrkq.ext.put({
        subject: { task: thread.id },
        ns: 'acp',
        kind: 'thread',
        id: 'note-images',
        ifMatch: 0,
        principalRef: LANCE,
        body: { v: 1, images: manifest },
      })
      if (!(await threadNoteManifest(work, thread))) throw pending()
      store.releaseThreadImagePin(key, signature)
      for (const id of uploadIds) store.deleteUpload(threadCreateUploadScope(requestId), id)
      return thread
    } catch (error) {
      if (error instanceof ThreadRequestError && error.message === 'request_id_conflict')
        throw error
      // A write may have committed. Preserve the pinned plan for exact replay.
      writeLogLine(
        {
          level: 'warn',
          component: 'acp-c2',
          event: 'thread.note_images.create_unconfirmed',
          data: { threadId: thread?.id, requestId, reason: reason(error) },
        },
        'stdout'
      )
      throw pending()
    }
  })
}

async function noteImages(work: WorkClient, thread: Thread): Promise<StoredImage[] | undefined> {
  const images = (await threadNoteManifest(work, thread))?.['images']
  if (
    !Array.isArray(images) ||
    !images.length ||
    images.length > MOBILE_IMAGE_INPUT.maxImagesPerInput ||
    !images.every(isStoredImage)
  )
    return undefined
  return images
}

export async function threadNoteAttachments(
  work: WorkClient,
  thread: Thread
): Promise<ThoughtImageRef[] | undefined> {
  const images = await noteImages(work, thread)
  if (!images) return undefined
  const attachments = await threadAttachments(work, thread)
  return images.flatMap(({ small, ...original }) => {
    const attachment = attachments.get(original.id)
    if (!attachment || !matchesPlan(attachment, original)) return []
    const shown = small ?? { ...original, id: original.id }
    return [
      {
        kind: 'image',
        id: original.id,
        contentType: shown.contentType,
        sizeBytes: shown.sizeBytes,
        width: shown.width,
        height: shown.height,
        url: `/v1/mobile/c2/threads/${thread.id}/thought-images/${original.id}?source=note`,
      },
    ]
  })
}

export async function readThreadNoteImage(
  work: WorkClient,
  thread: Thread,
  id: string,
  variant: string | null = null
) {
  const images = await noteImages(work, thread)
  const image = images?.find((item) => item.id === id)
  if (!image) throw new ThreadRequestError('thought_image_not_found', 404)
  if (variant === 'original') {
    const bytes = await fetchIfPresent(work, thread, image)
    if (!bytes) throw new ThreadRequestError('thought_image_not_found', 404)
    return imageResponse(bytes, image.contentType)
  }
  const small = await smallCopy(work, thread, image)
  return imageResponse(small.bytes, small.contentType)
}

export async function threadNoteImagePrompt(work: WorkClient, thread: Thread): Promise<string> {
  const images = await noteImages(work, thread)
  if (!images) return ''
  const readable: string[] = []
  for (const image of images) {
    if (await fetchIfPresent(work, thread, image)) readable.push(image.id)
  }
  if (!readable.length) return ''
  return `\n\nImages attached to the thread note: ${readable.join(', ')}. Save each with \`prae task attachment get <ATT-id> --output-file <path>\`, then open the saved file.`
}
