/** The acp/thread record that names a thread's own seat. */
import type { WorkClient } from '@wrkq/client'
import { dedicatedThreadId } from './thread-hrc.js'
import { type ThreadExtensionLookup, missingThreadRecord } from './thread-records.js'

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
