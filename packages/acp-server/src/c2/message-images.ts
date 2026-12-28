import type { RouteContext } from '../routing/route-context.js'
import { threadCreateUploadScope } from './thread-note-images.js'
import { ThreadRequestError } from './thread-records.js'
import { parseThoughtImageUploads } from './thread-thought-images.js'

export function renderImageMessage(text: string, paths: string[]): string {
  if (!paths.length) return text
  const lines = paths.map((path, i) => `Image ${i + 1}: ${path}`).join('\n')
  return text.trim() ? `${text}\n\n${lines}` : lines
}

export function resolveUploadedImagePaths(
  deps: RouteContext['deps'],
  body: Record<string, unknown>
): string[] {
  const ids = parseThoughtImageUploads(body['imageUploadIds'])
  if (!ids.length) return []
  const requestId = body['requestId']
  if (typeof requestId !== 'string' || !requestId)
    throw new ThreadRequestError('requestId_required')
  const store = deps.mobileImageInputStore
  if (!store) throw new ThreadRequestError('images_unavailable', 422)
  return ids.map((id) => {
    const path = store.routeImagePath(threadCreateUploadScope(requestId), id)
    if (!path) throw new ThreadRequestError('image_not_found', 404)
    return path
  })
}

// Resolve without creating a seat. HRC marks a foreign resolve with homeNodeId.
export async function messageWithImages(
  deps: RouteContext['deps'],
  body: Record<string, unknown>,
  sessionRef: string,
  text: string
): Promise<string> {
  const paths = resolveUploadedImagePaths(deps, body)
  if (!paths.length) return text
  const seat = await deps.hrcClient
    ?.resolveSession({ sessionRef, create: false })
    .catch(() => undefined)
  if (seat && !seat.found) {
    const scope = sessionRef.split('/lane:')[0]
    const location = scope && (await deps.hrcClient?.locateScope(scope).catch(() => undefined))
    if (!location || location.authority.state === 'unknown')
      throw new ThreadRequestError('image_target_unknown', 422)
    if (location.authority.state === 'bound') {
      if (!location.authority.isLocal)
        throw new ThreadRequestError('remote_seat_images_unsupported', 422)
    } else if (location.federationConfigured) {
      const { designation, declared, localNodeId } = location
      const home =
        designation.outcome === 'designated'
          ? designation.record.homeNodeId
          : 'nodeId' in declared
            ? declared.nodeId
            : undefined
      if (!home || designation.outcome === 'unknown')
        throw new ThreadRequestError('image_target_unknown', 422)
      if (home !== localNodeId) throw new ThreadRequestError('remote_seat_images_unsupported', 422)
    }
  }
  if (!seat) throw new ThreadRequestError('image_target_unknown', 422)
  if (seat.found && seat.homeNodeId)
    throw new ThreadRequestError('remote_seat_images_unsupported', 422)
  return renderImageMessage(text, paths)
}
