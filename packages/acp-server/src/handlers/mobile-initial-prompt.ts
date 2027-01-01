import type { StartRuntimeInitialPrompt } from 'hrc-core'

import { badRequest } from '../http.js'

export function parseMobileInitialPrompt(body: Record<string, unknown>): string | undefined {
  const value = body['initialPrompt']
  if (value === undefined) return undefined
  if (typeof value !== 'string')
    badRequest('initialPrompt must be a string', { field: 'initialPrompt' })
  const prompt = value.trim()
  if (Buffer.byteLength(prompt, 'utf8') > 16 * 1024) {
    badRequest('initialPrompt must be at most 16 KiB in UTF-8', { field: 'initialPrompt' })
  }
  return prompt || undefined
}

/** Installed phones show a reason they don't know as it is, after "instructions not sent:". */
const REASON_TEXT: Record<string, string> = {
  delivery_not_confirmed: 'delivery not confirmed; check the session before resending',
}

/**
 * HRC's word on the first message, as the phone reads it. The set of reasons is
 * open, and each goes through unchanged: on a repeat the phone throws the typed
 * text away for `runtime_reused` and `runtime_not_fresh`, and keeps it for any other.
 */
export function initialPromptDelivery(
  result: StartRuntimeInitialPrompt | undefined
): StartRuntimeInitialPrompt | { delivered: false; reason: string } {
  if (result?.delivered === true) {
    return { delivered: true, runId: result.runId, submissionId: result.submissionId }
  }
  const reason: string = result?.reason ?? 'delivery_not_confirmed'
  return { delivered: false, reason: REASON_TEXT[reason] ?? reason }
}
