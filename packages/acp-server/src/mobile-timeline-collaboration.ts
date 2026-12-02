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
export function isCollaborationInLifetime(
  timestamp: string,
  lifetime: CollaborationLifetime | null | undefined
): boolean {
  if (lifetime === undefined) return true
  if (lifetime === null) return false
  const time = Date.parse(timestamp)
  const start = Date.parse(lifetime.startedAt)
  const end =
    lifetime.endedAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(lifetime.endedAt)
  const precision = /:[0-9]{2}Z$/.test(timestamp) ? 1_000 : 1
  return (
    time >= Math.floor(start / precision) * precision &&
    time < Math.floor(end / precision) * precision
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
