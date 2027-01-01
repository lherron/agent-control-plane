import { createConnection } from 'node:net'

export class SeatRestartRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail: Record<string, unknown> = {},
    readonly feed: unknown[] = []
  ) {
    super(message)
  }
}

export class SeatRestartUnanswered extends Error {}

/** The kernel refused the connection, so it never saw the call. */
export class KernelUnreachable extends Error {}

export class KernelProtocolError extends SeatRestartUnanswered {}
export class KernelRequestTimeout extends SeatRestartUnanswered {}

/** True when a failed call may still have committed its write. */
export function effectUnknown(error: unknown): boolean {
  return (
    error instanceof SeatRestartUnanswered ||
    (error instanceof SeatRestartRefusal &&
      (error.code === 'call_timeout' || error.detail['effect'] === 'unknown'))
  )
}

export type KernelReply =
  | { ok: true; result: unknown }
  | {
      ok: false
      error: { code: string; message: string; details?: Record<string, unknown> }
      feed?: unknown
    }

/**
 * Only the `acp` command fills in the live kernel. Code that runs any other way must name one,
 * because a call here creates real threads and starts real seats.
 */
export function kernelSocket(): string {
  return process.env['PRAESIDIUM_KERNEL_SOCKET'] ?? '/PRAESIDIUM_KERNEL_SOCKET/is-not-set'
}

/** Lance through one of his own clients, or a live seat of this node. */
export type KernelCaller =
  | { principalRef: 'agent:lance'; via: 'acp' }
  | { principalRef: string; scopeRef: string }

const LANCE_VIA_ACP: KernelCaller = { principalRef: 'agent:lance', via: 'acp' }

/**
 * One call to the local kernel over its socket, as `agent:lance` via `acp` by default.
 * A refusal rejects with {@link SeatRestartRefusal} (the module's HTTP status
 * travels in `detail.status`); a call that may have committed but never
 * answered rejects with {@link SeatRestartUnanswered}; a failure to connect
 * at all rejects with {@link KernelUnreachable}, so callers can tell "nothing was sent"
 * from "outcome unknown".
 */
export function kernelCall(
  op: string,
  args: Record<string, unknown>,
  timeoutMs = 40_000,
  caller = LANCE_VIA_ACP
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(kernelSocket())
    const timeout = setTimeout(() => {
      reject(new KernelRequestTimeout('kernel request timed out'))
      socket.destroy()
    }, timeoutMs)
    let sent = false
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('connect', () => {
      sent = true
      const request = {
        id: 1,
        op,
        args: { ...args, caller },
      }
      socket.write(`${JSON.stringify(request)}\n`)
    })
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline === -1) return
      try {
        const reply = JSON.parse(buffer.slice(0, newline)) as KernelReply
        if (reply.ok === true) {
          resolve(reply.result)
        } else if (reply.ok === false) {
          const { code, message, details } = reply.error
          if (typeof code !== 'string' || typeof message !== 'string') {
            throw new TypeError('invalid kernel refusal')
          }
          const feed = Array.isArray(reply.feed) ? reply.feed : undefined
          reject(new SeatRestartRefusal(code, message, details, feed))
        } else {
          throw new TypeError('invalid kernel reply')
        }
      } catch {
        reject(new KernelProtocolError('invalid kernel reply'))
      } finally {
        socket.destroy()
      }
    })
    socket.on('error', (error) => {
      reject(new (sent ? SeatRestartUnanswered : KernelUnreachable)(error.message))
    })
    socket.on('close', () => {
      clearTimeout(timeout)
      reject(new SeatRestartUnanswered('kernel connection closed before answering'))
    })
  })
}
