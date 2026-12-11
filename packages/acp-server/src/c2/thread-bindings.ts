/** The acp/thread extension records that bind a thread: its own seat, Vesta companion and fixture mark. */
import type { WorkClient } from '@wrkq/client'
import { THREAD_FIXTURE_LABEL, isFixtureMark, workspaceExtension } from './thread-extensions.js'
import { dedicatedThreadId } from './thread-hrc.js'
import {
  LANCE,
  type Thread,
  type ThreadExtensionLookup,
  ThreadRequestError,
  missingThreadRecord,
} from './thread-records.js'

export type SeatBinding = {
  scope: string
  mobileInitial: boolean
  coverageFromOwner: boolean
  companion?: true
}

export async function readSeatRecord(
  client: WorkClient,
  id: string,
  extensions?: ThreadExtensionLookup
): Promise<SeatBinding | null> {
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
      ? {
          scope,
          mobileInitial: ext.body['mobileInitial'] === true,
          coverageFromOwner: ext.body['coverageFromOwner'] === true,
        }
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
export function isThreadVestaScope(scope: string | null | undefined, id: string): boolean {
  return (
    typeof scope === 'string' &&
    scope.startsWith('agent:vesta:project:') &&
    dedicatedThreadId(scope) === id
  )
}
/** The thread's Vesta: its working seat when that is Vesta, else its companion, else the c2 default. */
export async function resolveThreadVestaScope(
  work: WorkClient,
  id: string,
  extensions?: ThreadExtensionLookup
): Promise<string> {
  const working = await seatRecord(work, id, extensions)
  if (isThreadVestaScope(working, id)) return working as string
  return (await vestaCompanionRecord(work, id, extensions)) ?? threadVestaScope(id)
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
export async function bindVestaCompanion(work: WorkClient, id: string, scope: string) {
  if (await vestaCompanionRecord(work, id)) return
  try {
    await work.wrkq.ext.put({
      subject: { task: id },
      ns: 'acp',
      kind: 'thread',
      id: 'vesta',
      body: { v: 1, role: 'companion', scopeRef: scope },
      ifMatch: 0,
      principalRef: LANCE,
    })
  } catch (error) {
    if (!(await vestaCompanionRecord(work, id))) throw error
  }
}
export async function hasDedicatedThreadBinding(work: WorkClient, id: string, scope: string) {
  return (
    (await seatRecord(work, id)) === scope ||
    (isThreadVestaScope(scope, id) && (await vestaCompanionRecord(work, id)) === scope)
  )
}

type Mark = Awaited<ReturnType<typeof workspaceExtension>>
/** Lance's fixture mark for this purpose. */
export function fixtureMarkFor(mark: Mark, purpose: string): boolean {
  return isFixtureMark(mark) && mark?.body['purpose'] === purpose && mark.body['by'] === LANCE
}
export async function confirmFixture(work: WorkClient, thread: Thread, purpose: string) {
  const current = await workspaceExtension(work, thread.id, 'fixture')
  if (current) {
    if (!fixtureMarkFor(current, purpose))
      throw new ThreadRequestError('fixture_mark_conflict', 409)
    return
  }
  try {
    const { ext } = await work.wrkq.ext.put({
      subject: { task: thread.id },
      ns: 'acp',
      kind: 'thread',
      id: 'fixture',
      body: { v: 1, purpose, by: LANCE },
      ifMatch: 0,
      principalRef: LANCE,
    })
    if (!fixtureMarkFor(ext, purpose)) throw new Error('fixture_mark_unconfirmed')
  } catch (error) {
    if (!fixtureMarkFor(await workspaceExtension(work, thread.id, 'fixture'), purpose)) throw error
  }
}
/** A fixture-labelled thread acts only once its mark is confirmed. */
export async function requireFixtureMark(work: WorkClient, thread: Thread) {
  if (
    thread.labels.includes(THREAD_FIXTURE_LABEL) &&
    !isFixtureMark(await workspaceExtension(work, thread.id, 'fixture'))
  )
    throw new ThreadRequestError('fixture_mark_unconfirmed', 409)
}
