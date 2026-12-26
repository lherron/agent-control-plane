import { basename } from 'node:path'
import type { MobileTimelineAtomRecord, MobileTimelineProjectionIdentity } from 'acp-state-store'
import { HrcDomainError, HrcErrorCode, type HrcSessionRecord } from 'hrc-core'
import type { AcpHrcClient, ResolvedAcpServerDeps } from '../deps.js'
import { AcpHttpError, notFound } from '../http.js'
import {
  type MessageFile,
  canonicalCheckouts,
  inspectFile,
  messageContent,
  messageLinks,
  viewedImagePath,
} from '../mobile-message-files.js'
import type { RouteHandler } from '../routing/route-context.js'
import { loadWrkqProjectRegistry } from './agent-inspection.js'
import { requireHrcClient } from './mobile-hrc.js'
import { resolveMobileSessionForRead } from './mobile-session-access.js'
import { sessionRef } from './mobile-session-projection.js'
import type { MobileTimelineFrame } from './mobile-timeline.js'

// Share one registry read within a response. Artifact-only pages need none.
function checkoutReader(client: ResolvedAcpServerDeps['workClient']) {
  let roots: ReturnType<typeof canonicalCheckouts> | undefined
  return () => {
    roots ??= loadWrkqProjectRegistry(client).then(canonicalCheckouts)
    return roots
  }
}

function matches(record: HrcSessionRecord, identity: MobileTimelineProjectionIdentity) {
  return (
    record.hostSessionId === identity.hostSessionId &&
    record.generation === identity.generation &&
    sessionRef(record.scopeRef, record.laneRef) === identity.sessionRef
  )
}

type FileTarget = {
  link: Omit<ReturnType<typeof messageLinks>[number], 'target'>
  target: string
  viewedAt?: string
}

/** The local files one HRC event names, in the order the file route indexes them. */
function fileTargets(eventKind: string | undefined, payload: unknown, text: string, ts: string) {
  if (eventKind === 'turn.message')
    return messageLinks(payload, text).map(({ target, ...link }): FileTarget => ({ link, target }))
  const path = viewedImagePath(eventKind, payload)
  if (path === undefined) return []
  const link = { index: 0, start: 0, length: 0, label: basename(path) }
  return [{ link, target: path, viewedAt: ts } satisfies FileTarget]
}

// Only decorate outgoing copies. Retained pages, replay receipts and live
// subscribers share the same immutable source atoms.
export async function withMessageFiles(
  atoms: MobileTimelineAtomRecord[],
  hrc: AcpHrcClient,
  identity: MobileTimelineProjectionIdentity,
  remote: boolean,
  client: ResolvedAcpServerDeps['workClient']
) {
  const work: { file: MessageFile; target: string; viewedAt: string | undefined }[] = []
  const result = atoms.map((atom) => {
    if (atom.sourceKind !== 'hrc') return atom
    const frame = atom.payload['frame'] as MobileTimelineFrame | undefined
    const block = frame?.blocks?.[0]
    if (
      !(frame?.frameKind === 'assistant_message' && block?.kind === 'markdown') &&
      !(frame?.frameKind === 'tool_result' && block?.kind === 'tool_result') &&
      !(frame?.frameKind === 'tool_call' && block?.kind === 'tool_call')
    )
      return atom
    const targets = fileTargets(
      frame.sourceEvents?.[0]?.eventKind,
      block.payload,
      typeof block.text === 'string' ? block.text : '',
      frame.ts
    )
    if (!targets.length) return atom
    // stampHrcAtom encodes hrc:<incarnation>:<seq>, including retained pages.
    const ledgerIncarnationId = atom.atomId.slice(4, -String(atom.sourceSeq).length - 1)
    const files = targets.map(({ link, target, viewedAt }) => {
      const file: MessageFile = {
        ...link,
        hrcSeq: atom.sourceSeq,
        ledgerIncarnationId,
        status: remote ? 'remote' : 'pending',
      }
      work.push({ file, target, viewedAt })
      return file
    })
    return {
      ...atom,
      payload: {
        ...atom.payload,
        frame: { ...frame, blocks: [{ ...block, files }, ...frame.blocks.slice(1)] },
      },
    }
  })
  if (!work.length || remote) return result
  const checkouts = checkoutReader(client)
  let stopped = false
  let next = 0
  const enrich = async () => {
    const record = await hrc.getSession(identity.hostSessionId)
    if (!matches(record, identity)) return
    const worker = async () => {
      while (!stopped) {
        const item = work[next++]
        if (!item) return
        const { info } = await inspectFile(
          item.target,
          record.scopeRef,
          checkouts,
          'metadata',
          item.viewedAt
        )
        if (!stopped) Object.assign(item.file, info)
      }
    }
    await Promise.all(Array.from({ length: Math.min(work.length, 4) }, worker))
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      enrich(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 35)
      }),
    ])
  } catch {
    // Missing local ownership or a transient owner failure never breaks history.
  } finally {
    stopped = true
    clearTimeout(timer)
  }
  return result
}

const missing = 'Message file not found.'
const refusalStatus = {
  missing: 404,
  too_large: 413,
  unsupported: 415,
  denied: 403,
  remote: 409,
  changed: 409,
} as const
function failure(code: string, status: number) {
  return Response.json(
    { ok: false, code },
    { status, headers: { 'Cache-Control': 'private, no-store' } }
  )
}

export const handleMobileMessageFile: RouteHandler = async ({ deps, params, url }) => {
  const hostSessionId = params['hostSessionId'] ?? ''
  const query = url.searchParams
  const selected = query.get('sessionRef')
  const incarnation = query.get('ledgerIncarnationId')
  const sequence = params['hrcSeq'] ?? ''
  const occurrence = params['index'] ?? ''
  const generationText = query.get('generation') ?? ''
  const hrcSeq = Number(sequence)
  const index = Number(occurrence)
  const generation = Number(generationText)
  if (
    !selected ||
    !incarnation ||
    !hostSessionId ||
    !/^[1-9]\d*$/.test(sequence) ||
    !Number.isSafeInteger(hrcSeq + 1) ||
    !/^\d+$/.test(generationText) ||
    !Number.isSafeInteger(generation) ||
    !/^\d+$/.test(occurrence) ||
    index >= 32
  )
    notFound(missing)
  const hrc = requireHrcClient(deps)
  try {
    // HRC's by-host lookup is local-only. A federated event alone never
    // authorizes reading a similarly named file on this machine.
    const { record, remote } = await resolveMobileSessionForRead(hrc, {
      hostSessionId,
      sessionRef: selected,
    })
    if (!matches(record, { sessionRef: selected, hostSessionId, generation })) notFound(missing)
    if (remote) return failure('remote', 409)
    const laneRef = record.laneRef.replace(/^lane:/, '')
    const tail = await hrc.tailEvents({
      hostSessionId,
      generation,
      scopeRef: record.scopeRef,
      laneRef,
      ledgerIncarnationId: incarnation,
      beforeHrcSeq: hrcSeq + 1,
      limit: 1,
    })
    const event = tail.events[0]
    if (
      tail.ledgerIncarnationId !== incarnation ||
      !event ||
      event.hrcSeq !== hrcSeq ||
      event.hostSessionId !== hostSessionId ||
      event.generation !== generation ||
      event.scopeRef !== record.scopeRef ||
      event.laneRef.replace(/^lane:/, '') !== laneRef
    )
      notFound(missing)
    const file = fileTargets(
      event.eventKind,
      event.payload,
      messageContent(event.payload) ?? '',
      event.ts
    )[index]
    if (!file) notFound(missing)
    const { data, info } = await inspectFile(
      file.target,
      record.scopeRef,
      checkoutReader(deps.workClient),
      'download',
      file.viewedAt
    )
    if (info.status !== 'ready' && info.status !== 'pending')
      return failure(info.status, refusalStatus[info.status])
    if (!data || !info.mime) notFound(missing)
    return new Response(data, {
      headers: {
        'Cache-Control': 'private, no-store',
        'Content-Type': info.mime,
        'Content-Length': String(data.length),
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': 'attachment',
      },
    })
  } catch (error) {
    if (error instanceof AcpHttpError && error.code === 'malformed_request') notFound(missing)
    if (error instanceof HrcDomainError) {
      if (error.code === HrcErrorCode.UNKNOWN_HOST_SESSION) notFound(missing)
      if (
        error.code === HrcErrorCode.CURSOR_INVALID ||
        error.code === HrcErrorCode.INVALID_SELECTOR
      )
        notFound(missing)
    }
    throw error
  }
}
