import { HrcDomainError } from 'hrc-core'

type Refusal = { code: string; detail?: unknown }

/** Bun's unix-socket connect failures: nothing reached HRC. */
function isUnreachable(error: unknown): boolean {
  if (error instanceof HrcDomainError) return false
  const code = (error as { code?: unknown } | null)?.code
  if (
    typeof code === 'string' &&
    /^(ECONNREFUSED|ENOENT|ECONNRESET_BEFORE_WRITE|FailedToOpenSocket|ConnectionRefused)$/.test(
      code
    )
  ) {
    return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return /ECONNREFUSED|ENOENT|FailedToOpenSocket|Unable to connect|ConnectionRefused|No such file/i.test(
    message
  )
}

export function inputRefusal(error: unknown): Refusal {
  if (error instanceof HrcDomainError) return { code: error.code, detail: error.detail }
  if (isUnreachable(error)) return { code: 'not_submitted', detail: { reason: 'hrc_unavailable' } }
  throw error
}

export async function boundedHrcCall<T>(
  call: Promise<T>,
  what: string,
  timeoutMs: number
): Promise<T> {
  call.catch(() => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} did not answer within ${timeoutMs}ms`)),
      timeoutMs
    )
  })
  try {
    return await Promise.race([call, deadline])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
