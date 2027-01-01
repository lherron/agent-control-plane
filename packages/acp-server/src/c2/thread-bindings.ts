/** The acp/thread extension records that bind a thread: its own seat and its Vesta companion. */
import type { WorkClient } from '@wrkq/client'
import { workspaceExtension } from './thread-extensions.js'
import { dedicatedThreadId } from './thread-hrc.js'
import {
  type ThreadExtensionLookup,
  ThreadRequestError,
  missingThreadRecord,
} from './thread-records.js'

export async function readSeatRecord(
  client: WorkClient,
  id: string,
  extensions?: ThreadExtensionLookup
): Promise<{ scope: string; coverageFromOwner: boolean } | null> {
  try {
    const ext = extensions
      ? extensions(id, 'seat')
      : (
          await client.wrkq.ext.show({
            subject: { task: id },
            ns: 'acp',
            kind: 'thread',
            id: 'seat',
          })
        ).ext
    const scope = ext?.body['scopeRef']
    return ext && typeof scope === 'string' && dedicatedThreadId(scope) === id
      ? { scope, coverageFromOwner: ext.body['coverageFromOwner'] === true }
      : null
  } catch (error) {
    if (missingThreadRecord(error)) return null
    throw error
  }
}
export async function seatRecord(
  client: WorkClient,
  id: string,
  extensions?: ThreadExtensionLookup
): Promise<string | null> {
  return (await readSeatRecord(client, id, extensions))?.scope ?? null
}

/** The default thread Vesta scope: a project-less thread's Vesta lives in c2. */
export function threadVestaScope(id: string): string {
  return `agent:vesta:project:c2:task:${id}`
}
/** A Vesta seat dedicated to this thread, in whichever project it was placed or moved to. */
function isThreadVestaScope(scope: string | null | undefined, id: string): boolean {
  return (
    typeof scope === 'string' &&
    scope.startsWith('agent:vesta:project:') &&
    dedicatedThreadId(scope) === id
  )
}
export async function vestaCompanionRecord(
  work: WorkClient,
  id: string,
  extensions?: ThreadExtensionLookup
) {
  const ext = extensions ? extensions(id, 'vesta') : await workspaceExtension(work, id, 'vesta')
  if (!ext) return null
  const scope = ext.body['scopeRef']
  if (
    ext.body['v'] !== 1 ||
    ext.body['role'] !== 'companion' ||
    typeof scope !== 'string' ||
    !isThreadVestaScope(scope, id)
  )
    throw new ThreadRequestError('vesta_binding_conflict', 409)
  return scope
}
export async function hasDedicatedThreadBinding(work: WorkClient, id: string, scope: string) {
  return (
    (await seatRecord(work, id)) === scope ||
    (isThreadVestaScope(scope, id) && (await vestaCompanionRecord(work, id)) === scope)
  )
}
