import type { CollaborationLedger, CollaborationMessage, CollaborationMessagePage } from 'wrkq-lib'

type MemberPageInput = Parameters<CollaborationLedger['pageMessagesByMember']>[0]

export function isCollaborationParticipant(message: CollaborationMessage, memberRef: string) {
  return message.sender.scopeRef === memberRef || message.recipient?.scopeRef === memberRef
}

export const MOBILE_COLLABORATION_MATCH_WINDOW_MS = 120_000

type PreviousGeneration = { hostSessionId: string; generation: number }

export type CollaborationLifetime = {
  startedAt: string
  endedAt?: string | undefined
  predecessor?: PreviousGeneration | undefined
  readPredecessor?: (() => Promise<PreviousGeneration | undefined>) | undefined
}

/** WRKQ exports whole seconds, so that entire boundary second goes to the successor. */
function boundaryAt(timestamp: string, boundary: string): number {
  const precision = /:[0-9]{2}Z$/.test(timestamp) ? 1_000 : 1
  return Math.floor(Date.parse(boundary) / precision) * precision
}

export function isCollaborationInLifetime(
  timestamp: string,
  lifetime: CollaborationLifetime | null | undefined
): boolean {
  if (lifetime === undefined) return true
  if (lifetime === null) return false
  return (
    !isCollaborationBeforeLifetime(timestamp, lifetime) &&
    (lifetime.endedAt === undefined ||
      Date.parse(timestamp) < boundaryAt(timestamp, lifetime.endedAt))
  )
}

export function isCollaborationBeforeLifetime(
  timestamp: string,
  lifetime: CollaborationLifetime
): boolean {
  return Date.parse(timestamp) < boundaryAt(timestamp, lifetime.startedAt)
}

/**
 * Sent too late to belong to the lifetime or to match a prompt delivered in it.
 * The final second and the match window after it stay readable, so an envelope
 * carried by the generation's last prompt still reaches that prompt.
 */
export function isCollaborationAfterLifetime(
  timestamp: string,
  lifetime: CollaborationLifetime | null | undefined
): boolean {
  return (
    lifetime?.endedAt !== undefined &&
    Date.parse(timestamp) > Date.parse(lifetime.endedAt) + MOBILE_COLLABORATION_MATCH_WINDOW_MS
  )
}

/** Refill an exact participant page over wrkq's broader room membership pages. */
export async function pageTimelineCollaboration(
  ledger: Pick<CollaborationLedger, 'pageMessagesByMember'>,
  input: MemberPageInput & { afterMessageSeq: number },
  signal: AbortSignal
): Promise<CollaborationMessagePage> {
  const messages: CollaborationMessage[] = []
  signal.throwIfAborted()
  let page = await ledger.pageMessagesByMember(input)
  const { ledgerIncarnationId, headMessageSeq, hasMoreBefore } = page
  while (true) {
    signal.throwIfAborted()
    const matches = page.messages.filter(
      (message) =>
        message.messageSeq <= headMessageSeq && isCollaborationParticipant(message, input.memberRef)
    )
    const remaining = input.limit - messages.length
    messages.push(...matches.slice(0, remaining))
    const boundary = page.messages.at(-1)?.messageSeq
    const hasMoreAfter =
      matches.length > remaining ||
      (boundary !== undefined && page.hasMoreAfter && boundary < headMessageSeq)
    if (!hasMoreAfter || messages.length === input.limit) {
      return { messages, ledgerIncarnationId, headMessageSeq, hasMoreBefore, hasMoreAfter }
    }
    if (boundary === undefined) throw new Error('collaboration page has no scan boundary')
    page = await ledger.pageMessagesByMember({
      memberRef: input.memberRef,
      limit: input.limit,
      expectedLedgerIncarnationId: ledgerIncarnationId,
      afterMessageSeq: boundary,
    })
  }
}
