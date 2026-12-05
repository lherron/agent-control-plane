/** The opaque page cursor every thread surface hands its clients, bound to one surface and thread. */
import { ThreadRequestError, record } from './thread-records.js'

export function workspaceCursor<T>(
  kind: string,
  id: string,
  raw: string | null,
  parse: (data: unknown) => T | null
): T | null {
  if (raw === null) return null
  if (raw.length > 8192 || !/^[\w-]+$/.test(raw)) throw new ThreadRequestError('invalid_cursor')
  try {
    const { surface, thread, data } = record(
      JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    )
    const decoded = surface === kind && thread === id ? parse(data) : null
    if (decoded !== null) return decoded
  } catch {
    // Invalid encodings and malformed payloads have the same refusal.
  }
  throw new ThreadRequestError('invalid_cursor')
}

export function encodeWorkspaceCursor(surface: string, thread: string, data: unknown): string {
  return Buffer.from(JSON.stringify({ surface, thread, data })).toString('base64url')
}
