import { validateLaneRef } from 'agent-scope'
import { HrcDomainError, HrcErrorCode, type HrcSessionRecord, splitSessionRef } from 'hrc-core'
import type { AcpHrcClient } from '../deps.js'
import { badRequest, json } from '../http.js'
import { isFullMobileClient } from '../mobile-auth/gate.js'
import type { CollaborationLifetime } from '../mobile-timeline-collaboration.js'
import type { RouteHandler } from '../routing/route-context.js'
import { requireHrcClient } from './mobile-hrc.js'
import {
  federatedSessionReadDeclared,
  isRemoteProjectionSource,
  remoteControlUnavailable,
  sessionHomeRefusal,
} from './mobile-session-access.js'
import { readResumeFacts } from './mobile-session-resume.js'

export async function readSessionGenerations(
  client: AcpHrcClient,
  target: { scopeRef: string; laneRef: string },
  remote = false
): Promise<HrcSessionRecord[]> {
  const records = await client.listSessions({ ...target, ...(remote ? { all: true } : {}) })
  return records
    .filter(({ scopeRef, laneRef }) => scopeRef === target.scopeRef && laneRef === target.laneRef)
    .sort((a, b) => b.generation - a.generation)
}

function exactLifetime(
  records: HrcSessionRecord[],
  { hostSessionId, generation }: { hostSessionId: string; generation: number }
): CollaborationLifetime | null {
  const index = records.findIndex(
    (row) => row.hostSessionId === hostSessionId && row.generation === generation
  )
  const record = records[index]
  if (record === undefined) return null
  const previous = records[index + 1]
  return {
    startedAt: record.createdAt,
    endedAt: records[index - 1]?.createdAt,
    predecessor:
      previous === undefined
        ? undefined
        : {
            hostSessionId: previous.hostSessionId,
            generation: previous.generation,
          },
  }
}

export function remoteCurrentLifetime(
  client: AcpHrcClient,
  target: { scopeRef: string; laneRef: string },
  record: { createdAt: string; hostSessionId: string; generation: number }
): CollaborationLifetime {
  return {
    startedAt: record.createdAt,
    async readPredecessor() {
      try {
        const records = await readSessionGenerations(client, target, true)
        return exactLifetime(records, record)?.predecessor
      } catch (error) {
        // Current remote reads are supported independently of archive discovery.
        if (sessionHomeRefusal(error) !== undefined) return undefined
        throw error
      }
    },
  }
}

/** Read-only. The live resolver continues to require the current remote generation. */
export async function readHistoryLifetime(
  client: AcpHrcClient,
  identity: { sessionRef: string; hostSessionId: string; generation: number },
  remote: boolean
): Promise<CollaborationLifetime | null> {
  const target = splitSessionRef(identity.sessionRef)
  if (!remote) return exactLifetime(await readSessionGenerations(client, target), identity)

  const current = await client.getSessionByContinuity?.(target).catch((error: unknown) => {
    if (error instanceof HrcDomainError && error.code === HrcErrorCode.UNKNOWN_SESSION)
      return undefined
    throw error
  })
  if (
    current?.generation.hostSessionId === identity.hostSessionId &&
    current.generation.generation === identity.generation
  ) {
    return remoteCurrentLifetime(client, target, current.generation)
  }

  let records: HrcSessionRecord[]
  try {
    records = await readSessionGenerations(client, target, true)
  } catch (error) {
    if (sessionHomeRefusal(error) !== undefined) throw error
    throw new HrcDomainError(
      HrcErrorCode.SESSION_HOME_UNREACHABLE,
      'The session home could not read its generation index.'
    )
  }
  if (records.length === 0) {
    throw new HrcDomainError(
      HrcErrorCode.SESSION_HOME_UNREACHABLE,
      'The session home did not return its generation index.'
    )
  }
  const lifetime = exactLifetime(records, identity)
  if (lifetime === null) badRequest('session generation not found on its home', identity)
  return lifetime
}

export const handleMobileSessionGenerations: RouteHandler = async (context) => {
  const { deps, url, peer, request } = context
  const sessionRef = url.searchParams.get('sessionRef')?.trim()
  if (!sessionRef) badRequest('sessionRef is required')
  const target = splitSessionRef(sessionRef)
  const lane = validateLaneRef(`lane:${target.laneRef}`)
  if (!lane.ok) badRequest(lane.error)

  const rawLimit = url.searchParams.get('limit')
  const limit = rawLimit === null ? 20 : Number(rawLimit)
  if (
    (rawLimit !== null && !/^\d+$/.test(rawLimit)) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 50
  ) {
    badRequest('limit must be an integer from 1 through 50')
  }
  const rawBefore = url.searchParams.get('before')
  const before = rawBefore === null ? undefined : Number(rawBefore)
  if (before !== undefined && (!/^\d+$/.test(rawBefore ?? '') || !Number.isSafeInteger(before))) {
    badRequest('before must be a non-negative safe integer')
  }

  const client = requireHrcClient(deps)
  const remote = isRemoteProjectionSource(url.searchParams.get('sourceKind'))
  if (remote && !(await federatedSessionReadDeclared(client))) {
    return remoteControlUnavailable()
  }
  if (!remote && typeof client.locateScope === 'function') {
    const { authority } = await client.locateScope(target.scopeRef)
    if (authority.state === 'bound' && !authority.isLocal) return remoteControlUnavailable()
  }

  const mayResume = isFullMobileClient({
    peer,
    authorization: request.headers.get('authorization'),
    store: deps.mobileAuthStore,
  })
  // Never fails and never outlasts its own limit: old chats open without it.
  const resumeFacts = readResumeFacts(client, { ...target, limit, before }, context.logFields)

  let records: HrcSessionRecord[]
  try {
    records = await readSessionGenerations(client, target, remote)
  } catch (error) {
    const refusal = sessionHomeRefusal(error)
    if (refusal !== undefined) return json({ ok: false, retryable: true, ...refusal }, 503)
    throw error
  }
  if (remote && records.length === 0) return remoteControlUnavailable()

  const generations = records
    .map((record, index) => ({
      hostSessionId: record.hostSessionId,
      generation: record.generation,
      startedAt: record.createdAt,
      endedAt: records[index - 1]?.createdAt ?? null,
      status: record.status,
      current: record.status === 'active',
    }))
    .filter((row) => before === undefined || row.generation < before)
    .slice(0, limit + 1)
  const more = generations.length > limit
  if (more) generations.pop()
  const facts = await resumeFacts
  return json({
    ok: true,
    sessionRef,
    ...(mayResume && facts.current ? { current: facts.current } : {}),
    generations: generations.map((row) => {
      const { resume, ...breaks } = facts.of(row) ?? {}
      return { ...row, ...(mayResume && resume ? { resume } : {}), ...breaks }
    }),
    nextBefore: more ? (generations.at(-1)?.generation ?? null) : null,
  })
}
