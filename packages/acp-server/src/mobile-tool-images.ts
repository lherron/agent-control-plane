import type { HrcLifecycleEvent } from 'hrc-core'
import type { MobileImageType } from './mobile-image-input-store.js'
import { matchesMobileImageSignature } from './mobile-image-signature.js'
import { isRecord, readNonBlankStringField } from './parsers/body.js'

export type MobileToolImageReference = {
  hrcSeq: number
  ledgerIncarnationId: string
  toolUseId: string
  mime: MobileImageType
  width: number
  height: number
  bytes: number
}

type ToolImage = {
  reference: MobileToolImageReference
  data: Buffer<ArrayBuffer>
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function imageFile(value: unknown): Record<string, unknown> | undefined {
  if (isRecord(value) && value['type'] === 'image' && isRecord(value['file'])) {
    return value['file']
  }
  return undefined
}

function contentImageFile(block: unknown): Record<string, unknown> | undefined {
  if (!isRecord(block) || block['type'] !== 'text') return undefined
  const text = block['text']
  if (typeof text !== 'string' || !text.trimStart().startsWith('{')) return undefined
  try {
    return imageFile(JSON.parse(text))
  } catch {
    return undefined
  }
}

function decodeImageFile(
  file: Record<string, unknown>
): { data: Buffer<ArrayBuffer>; mime: MobileImageType; width: number; height: number } | undefined {
  const mime = file['type']
  const dimensions = file['dimensions']
  const encoded = file['base64']
  if (
    (mime !== 'image/png' && mime !== 'image/jpeg') ||
    !isRecord(dimensions) ||
    typeof encoded !== 'string' ||
    encoded.length === 0 ||
    encoded.length % 4 !== 0
  ) {
    return undefined
  }
  const width = dimensions['displayWidth']
  const height = dimensions['displayHeight']
  if (!positiveInteger(width) || !positiveInteger(height)) return undefined

  const data = Buffer.from(encoded, 'base64')
  // Buffer's decoder tolerates invalid characters; require the retained canonical encoding.
  if (data.toString('base64') !== encoded || !matchesMobileImageSignature(data, mime)) {
    return undefined
  }
  return { data, mime, width, height }
}

/** Claude Read retains the image in JSON text and repeats it in result.details. */
export function readMobileToolImage(
  event: HrcLifecycleEvent,
  ledgerIncarnationId?: string
): { payload: unknown; image?: ToolImage } {
  const { payload } = event
  if (event.eventKind !== 'turn.tool_result' || !isRecord(payload)) return { payload }
  const result = payload['result']
  if (!isRecord(result)) return { payload }
  const toolUseId = readNonBlankStringField(payload, 'toolUseId')
  let image: ToolImage | undefined
  const visibleContent: unknown[] = []
  const { content, details, ...rest } = result
  const imageDetails = imageFile(details) !== undefined
  const canReference =
    ledgerIncarnationId &&
    toolUseId !== undefined &&
    event.errorCode === undefined &&
    payload['isError'] !== true

  if (Array.isArray(content)) {
    for (const block of content as unknown[]) {
      const file = contentImageFile(block)
      if (file === undefined) {
        visibleContent.push(block)
        continue
      }
      if (image !== undefined || !canReference) continue
      const decoded = decodeImageFile(file)
      if (decoded === undefined) continue
      const { data, mime, width, height } = decoded
      image = {
        reference: {
          hrcSeq: event.hrcSeq,
          ledgerIncarnationId,
          toolUseId,
          mime,
          width,
          height,
          bytes: data.length,
        },
        data,
      }
    }
  }
  const removedImage = Array.isArray(content) && visibleContent.length !== content.length
  if (!removedImage && !imageDetails) return { payload }
  return {
    payload: {
      ...payload,
      result: {
        ...rest,
        ...(content === undefined ? {} : { content: removedImage ? visibleContent : content }),
        ...(imageDetails ? {} : { details }),
      },
    },
    ...(image === undefined ? {} : { image }),
  }
}
