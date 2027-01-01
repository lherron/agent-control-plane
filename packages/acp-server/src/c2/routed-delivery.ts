/**
 * Hands a routed message to the kernel's threads module. The module finds and opens the
 * seat, sends once and keeps the outcome, so asking again with the same requestId and
 * arguments is safe.
 */
import { ThreadRequestError } from './thread-records.js'
import { ThreadsUnavailable, threadRequest } from './thread-requests.js'

export type RoutedMessage = {
  requestId: string
  destination: string
  text: string
  localFiles?: true
  fixture?: { purpose: string }
}
type Delivered = Record<string, unknown> & { ok: boolean; outcome: string }
/** `unsent`: nothing was sent for this request, now or earlier. */
export type Answer = { status: number; body: Record<string, unknown>; unsent?: true }

export const unsent = (destination: string): Answer => ({
  status: 503,
  body: { ok: false, outcome: 'refused', destination, reason: 'thread_service_unavailable' },
  unsent: true,
})

/** `repeat`: an earlier call for this requestId may have reached the module. */
export async function deliverRouted(
  message: RoutedMessage,
  repeat: boolean,
  deadline: number
): Promise<Answer> {
  const { destination } = message
  let result: Delivered
  try {
    result = await threadRequest<Delivered>('deliver', message, deadline)
  } catch (error) {
    if (error instanceof ThreadRequestError) throw error
    // Nothing was sent now, but that says nothing about an earlier attempt.
    if (error instanceof ThreadsUnavailable && !repeat) return unsent(destination)
    return { status: 503, body: { ok: false, outcome: 'uncertain', destination } }
  }
  if (result.ok) return { status: 200, body: result }
  const status = result.outcome === 'refused' ? 422 : 503
  if (result['hostSessionId'] === undefined)
    return { status, body: result, ...(result.outcome === 'refused' ? { unsent: true } : {}) }
  // The clients never got a reason for a send that was tried, and the phone would show it.
  const { reason, ...body } = result
  return { status, body }
}
