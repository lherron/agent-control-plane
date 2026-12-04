/** Lance's workstream records in wrkq and the owner-error vocabulary every thread module shares. */
import { type WorkClient, WorkRpcError } from '@wrkq/client'
import { HrcDomainError } from 'hrc-core'

export class ThreadRequestError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message)
  }
}
export type Thread = Awaited<ReturnType<WorkClient['wrkq']['task']['show']>>
export const LANCE = 'agent:lance'
export const TERMINAL = new Set(['completed', 'archived', 'cancelled', 'deleted'])

export function missingThreadRecord(error: unknown): boolean {
  return error instanceof WorkRpcError && /NOT_FOUND/.test(error.domainCode ?? '')
}
/** An owner fence refusal: the record moved past the etag the caller read. */
export function ownerConflict(error: unknown): boolean {
  return error instanceof WorkRpcError && /CONFLICT/.test(error.domainCode ?? '')
}
export function reason(error: unknown): string {
  if (error instanceof HrcDomainError) return error.code
  if (error instanceof WorkRpcError) return error.domainCode ?? 'owner_protocol'
  return String(error)
}
export function knownRefusal(error: unknown): boolean {
  return (
    error instanceof HrcDomainError ||
    (error instanceof WorkRpcError && error.domainCode !== undefined)
  )
}
export async function readThread(client: WorkClient, id: string): Promise<Thread> {
  const thread = await client.wrkq.task.show({ task: id })
  if (thread.kind !== 'workstream') throw new ThreadRequestError('not_a_thread')
  return thread
}
/** Every workstream the owner lists for the query, across its pages. */
export async function listWorkstreams(
  client: WorkClient,
  query: { state?: 'open' | 'completed'; summary?: true } = {}
): Promise<Thread[]> {
  const rows: Thread[] = []
  let cursor: string | undefined
  do {
    const page = await client.wrkq.task.list({
      kind: 'workstream',
      ...query,
      limit: 200,
      ...(cursor ? { cursor } : {}),
    })
    rows.push(...page.items)
    cursor = page.nextCursor
  } while (cursor)
  return rows
}
