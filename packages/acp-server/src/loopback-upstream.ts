/**
 * The one loopback-upstream guard for mobile proxies (jobhunt's bespoke routes and
 * the plugin-page asset proxy): an upstream is a loopback HTTP(S) origin without
 * credentials, each request is a single hop with no redirect handling, pooling or
 * retry, it carries the server-owned `user:lance` principal and only the headers the
 * caller names, and a fixed deadline bounds it.
 */
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { posix } from 'node:path'

import { isLoopbackPeer } from './routing/peer.js'

export const UPSTREAM_PRINCIPAL = 'user:lance'

/** The reason `url` is not an acceptable upstream, or `undefined` when it is. */
export function loopbackUpstreamRefusal(url: URL): string | undefined {
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    (url.hostname !== 'localhost' && !isLoopbackPeer({ address: url.hostname })) ||
    url.username !== '' ||
    url.password !== ''
  ) {
    return 'upstream must name a loopback HTTP host without credentials'
  }
  return undefined
}

/** Every refusal ACP adds has the wire's own error shape, so the phone maps one shape. */
export function relayError(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>
): Response {
  return Response.json(
    { ok: false, error: { code, message, ...(details !== undefined ? { details } : {}) } },
    { status, headers: { 'cache-control': 'no-store' } }
  )
}

export function resolveUpstreamPath(prefix: string, ref: string): string | undefined {
  let segments: string[]
  try {
    segments = ref.split('/').map((segment) => decodeURIComponent(segment))
  } catch {
    return undefined
  }
  // A decoded segment may hold `/`; split again so `..%2F` is seen as `..`.
  const decoded = segments.join('/')
  if (decoded === '' || /[\0\\]/.test(decoded)) return undefined
  const base = prefix.endsWith('/') ? prefix : `${prefix}/`
  const joined = posix.normalize(base + decoded)
  if (!joined.startsWith(base)) return undefined
  return joined
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

export type UpstreamRequest = {
  base: URL
  path: string
  method: string
  headers: Record<string, string>
  body?: Buffer | undefined
  deadlineMs: number
  /** Refuse a response body larger than this many bytes (UpstreamTooLargeError). */
  maxResponseBytes?: number | undefined
}

export type UpstreamResponse = { status: number; headers: IncomingHttpHeaders; body: Buffer }

export class UpstreamDeadlineError extends Error {}
export class UpstreamTooLargeError extends Error {}

function send(
  input: UpstreamRequest,
  onResponse: (res: IncomingMessage, settle: (error?: Error) => void) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    let done = false
    const settle = (error?: Error) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (error === undefined) resolve()
      else reject(error)
    }
    const request = input.base.protocol === 'https:' ? httpsRequest : httpRequest
    const req = request(
      {
        protocol: input.base.protocol,
        hostname: input.base.hostname.replace(/^\[|\]$/g, ''),
        port: input.base.port || undefined,
        method: input.method,
        path: input.path,
        agent: false,
        headers: { ...input.headers, 'X-Principal': UPSTREAM_PRINCIPAL },
      },
      (res) => {
        res.on('error', settle)
        onResponse(res, settle)
      }
    )
    const timer = setTimeout(() => {
      const error = new UpstreamDeadlineError('upstream deadline exceeded')
      settle(error)
      req.destroy(error)
    }, input.deadlineMs)
    req.on('error', settle)
    req.end(input.body)
  })
}

/** One request whose deadline covers the whole response, which is buffered. */
export async function upstreamHop(input: UpstreamRequest): Promise<UpstreamResponse> {
  let response: UpstreamResponse | undefined
  await send(input, (res, settle) => {
    const chunks: Buffer[] = []
    let size = 0
    res.on('data', (chunk: Buffer) => {
      size += chunk.byteLength
      if (input.maxResponseBytes !== undefined && size > input.maxResponseBytes) {
        const error = new UpstreamTooLargeError('upstream response exceeds the size bound')
        settle(error)
        res.destroy(error)
        return
      }
      chunks.push(chunk)
    })
    res.on('end', () => {
      response = {
        status: res.statusCode ?? 502,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }
      settle()
    })
  })
  return response as UpstreamResponse
}

/**
 * One request whose deadline covers the response head; the body streams to the
 * caller and is destroyed when the caller cancels it.
 */
export async function upstreamStream(
  input: UpstreamRequest & { bodyIdleMs?: number; abortResponseStream?: (() => void) | undefined }
): Promise<{ status: number; headers: IncomingHttpHeaders; body: ReadableStream<Uint8Array> }> {
  let head: IncomingMessage | undefined
  await send(input, (res, settle) => {
    head = res
    settle()
  })
  const res = head as IncomingMessage
  const idleMs = input.bodyIdleMs
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  function clearIdle() {
    clearTimeout(idleTimer)
  }
  function armIdle() {
    if (idleMs === undefined) return
    clearIdle()
    idleTimer = setTimeout(() => {
      res.destroy(new UpstreamDeadlineError('upstream body idle deadline exceeded'))
    }, idleMs)
  }

  let open = true
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      armIdle()
      res.on('data', (chunk: Buffer) => {
        if (!open) return
        controller.enqueue(new Uint8Array(chunk))
        if (idleMs !== undefined && (controller.desiredSize ?? 0) <= 0) {
          // Stop reading while the phone applies backpressure. Time spent
          // waiting for the phone does not count as upstream idle time.
          res.pause()
          clearIdle()
        } else {
          armIdle()
        }
      })
      res.on('end', () => {
        clearIdle()
        if (open) controller.close()
        open = false
      })
      res.on('error', (error) => {
        clearIdle()
        if (!open) return
        open = false
        if (input.abortResponseStream === undefined) {
          controller.error(error)
        } else {
          // A Bun HTTP response can turn a JavaScript stream error into a
          // valid final chunk. Leave the stream open for the transport abort.
          input.abortResponseStream()
        }
      })
    },
    pull() {
      if (idleMs !== undefined && res.isPaused()) {
        armIdle()
        res.resume()
      }
    },
    cancel() {
      clearIdle()
      open = false
      res.destroy()
    },
  })
  return { status: res.statusCode ?? 502, headers: res.headers, body }
}
