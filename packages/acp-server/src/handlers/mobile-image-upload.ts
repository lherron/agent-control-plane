import { createHash } from 'node:crypto'
import { json } from '../http.js'
import {
  MOBILE_IMAGE_INPUT,
  type MobileImageInputStore,
  type MobileImageType,
} from '../mobile-image-input-store.js'
import type { RouteHandler } from '../routing/route-context.js'
import {
  findLocalMobileSessionByHostSessionId,
  requireHostSessionIdParam,
} from './mobile-session-access.js'
import { supportsMobileImageInput, supportsMobileQueueInput } from './mobile-session-projection.js'

function uploadError(status: number, code: string, message: string): Response {
  return json({ ok: false, code, message }, status)
}

function storageUnavailable(): Response {
  return uploadError(
    503,
    'upload_unavailable',
    'Mobile image storage or its local HRC connection is unavailable.'
  )
}

function imageTooLarge(): Response {
  return uploadError(413, 'image_too_large', 'Image exceeds 10 MiB.')
}

function uploadConflict(): Response {
  return uploadError(409, 'upload_conflict', 'Upload key was used for a different image.')
}

function matchesImageSignature(bytes: Uint8Array, contentType: MobileImageType): boolean {
  const magic =
    contentType === 'image/png'
      ? [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
      : [0xff, 0xd8, 0xff]
  return magic.every((byte, index) => bytes[index] === byte)
}

async function readImage(request: Request): Promise<Uint8Array | undefined> {
  if (Number(request.headers.get('content-length')) > MOBILE_IMAGE_INPUT.maxBytes) return undefined
  const reader = request.body?.getReader()
  if (reader === undefined) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MOBILE_IMAGE_INPUT.maxBytes) {
        await reader.cancel()
        return undefined
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

export async function storeMobileImageUpload(
  request: Request,
  store: MobileImageInputStore,
  scope: string,
  refuse?: () => Promise<Response | undefined>
): Promise<Response> {
  const key = request.headers.get('idempotency-key')?.trim()
  if (key === undefined || key.length === 0 || key.length > 128) {
    return uploadError(
      400,
      'invalid_upload_key',
      'Idempotency-Key must have 1 through 128 characters.'
    )
  }
  const contentType = request.headers.get('content-type')?.trim().toLowerCase()
  if (contentType !== 'image/png' && contentType !== 'image/jpeg') {
    return uploadError(415, 'unsupported_image', 'Expected a PNG or JPEG image.')
  }
  try {
    const bytes = await readImage(request)
    if (bytes === undefined) return imageTooLarge()
    if (!matchesImageSignature(bytes, contentType)) {
      return uploadError(
        415,
        'unsupported_image',
        'Image signature does not match its Content-Type.'
      )
    }
    const digest = createHash('sha256').update(bytes).digest('hex')
    const replay = store.replayUpload(scope, key, contentType, digest)
    if (replay !== undefined) {
      return replay.kind === 'replay' ? json(replay.upload) : uploadConflict()
    }

    const refusal = await refuse?.()
    if (refusal !== undefined) return refusal
    const result = store.upload(scope, key, contentType, digest, bytes)
    switch (result.kind) {
      case 'conflict':
        return uploadConflict()
      case 'full':
        return uploadError(507, 'upload_storage_full', 'Mobile image storage is full.')
      default:
        return json(result.upload, result.kind === 'created' ? 201 : 200)
    }
  } catch {
    return storageUnavailable()
  }
}

export const handleMobileImageUpload: RouteHandler = async ({ deps, request, params }) => {
  const store = deps.mobileImageInputStore
  const hrc = deps.hrcClient
  if (store === undefined || hrc === undefined) return storageUnavailable()
  const host = requireHostSessionIdParam(params)
  return storeMobileImageUpload(request, store, host, async () => {
    const target = await findLocalMobileSessionByHostSessionId(hrc, host)
    if (target === undefined) {
      return uploadError(404, 'session_not_found', 'Local session not found.')
    }
    if (!supportsMobileImageInput(target.runtime) && !supportsMobileQueueInput(target.runtime)) {
      return uploadError(
        409,
        'image_input_unsupported',
        'This session cannot accept mobile images.'
      )
    }
  })
}

export const handleMobileImageRead: RouteHandler = ({ deps, params }) => {
  const store = deps.mobileImageInputStore
  if (store === undefined) return storageUnavailable()
  const host = requireHostSessionIdParam(params)
  try {
    const image = store.readUpload(host, params['uploadId'] ?? '')
    if (image === undefined)
      return uploadError(404, 'upload_not_found', 'Upload not found or expired.')
    return new Response(new Uint8Array(image.bytes), {
      headers: {
        'content-type': image.contentType,
        'content-length': String(image.bytes.byteLength),
        'cache-control': 'private, no-store',
      },
    })
  } catch {
    return storageUnavailable()
  }
}
