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
/** wrkq or HRC refused a write the kernel's threads module made for this request. */
export class ThreadOwnerError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}
export type Thread = Awaited<ReturnType<WorkClient['wrkq']['task']['show']>>
export type ThreadExtensionLookup = (
  threadId: string,
  key: string
) => { body: Record<string, unknown> } | null
export const LANCE = 'agent:lance'
export const TERMINAL = new Set(['completed', 'archived', 'cancelled', 'deleted'])
export const THREAD_NOTE_IMAGE_LABEL = 'acp-thread-note-images'

export function missingThreadRecord(error: unknown): boolean {
  return (
    (error instanceof WorkRpcError || error instanceof ThreadOwnerError) &&
    /NOT_FOUND/.test(reason(error))
  )
}
/** The owner's answer, or null when the record it names does not exist. */
export async function unlessMissing<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read
  } catch (error) {
    if (missingThreadRecord(error)) return null
    throw error
  }
}
/** An owner JSON value as an object; anything else reads as empty. */
export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
/** An owner JSON value as an array; anything else reads as empty. */
export function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}
/** The well-formed task and workstream ids a thread covers, once each. */
export function coveredTaskIds(thread: Thread): string[] {
  return [
    ...new Set(
      (thread.covers?.tasks ?? []).filter((id) =>
        /^(?:W-\d{5,}|T-\d{5,}(?:\.[A-Za-z0-9_-]+)?)$/.test(id)
      )
    ),
  ]
}
/** An owner fence refusal: the record moved past the etag the caller read. */
export function ownerConflict(error: unknown): boolean {
  return error instanceof WorkRpcError && /CONFLICT/.test(error.domainCode ?? '')
}
export function reason(error: unknown): string {
  if (error instanceof HrcDomainError || error instanceof ThreadOwnerError) return error.code
  if (error instanceof WorkRpcError) return error.domainCode ?? 'owner_protocol'
  return String(error)
}
export function knownRefusal(error: unknown): boolean {
  return (
    error instanceof HrcDomainError ||
    error instanceof ThreadOwnerError ||
    (error instanceof WorkRpcError && error.domainCode !== undefined)
  )
}
export async function threadNoteManifest(
  client: WorkClient,
  thread: Thread,
  extensions?: ThreadExtensionLookup
) {
  if (!thread.labels.includes(THREAD_NOTE_IMAGE_LABEL)) return undefined
  const extension = extensions
    ? extensions(thread.id, 'note-images')
    : (
        await unlessMissing(
          client.wrkq.ext.show({
            subject: { task: thread.id },
            ns: 'acp',
            kind: 'thread',
            id: 'note-images',
          })
        )
      )?.ext
  return extension?.body['v'] === 1 ? extension.body : null
}

export async function readThread(client: WorkClient, id: string): Promise<Thread> {
  const thread = await client.wrkq.task.show({ task: id })
  if (thread.kind !== 'workstream') throw new ThreadRequestError('not_a_thread')
  if ((await threadNoteManifest(client, thread)) === null)
    throw new ThreadRequestError('thread_not_found', 404)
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
