/**
 * The acp/thread extensions on a workstream: the fixture mark, the evidence
 * outputs and pins, and the progress summary, each validated on read.
 */
import type { WorkClient } from '@wrkq/client'
import {
  LANCE,
  type Thread,
  type ThreadExtensionLookup,
  coveredTaskIds,
  list,
  record,
  unlessMissing,
} from './thread-records.js'
import type { WorkspaceSource } from './thread-workspace-sources.js'

export type Extension = Awaited<ReturnType<WorkClient['wrkq']['ext']['show']>>['ext']
export type WorkspaceOutput = ReturnType<typeof validOutputs>[number]

export const THREAD_FIXTURE_LABEL = 'acp-thread-fixture'

export async function workspaceExtension(
  work: WorkClient,
  id: string,
  key: string
): Promise<Extension | null> {
  const result = await unlessMissing(
    work.wrkq.ext.show({
      subject: { task: id },
      ns: 'acp',
      kind: 'thread',
      id: key,
    })
  )
  return result?.ext ?? null
}

/** Read the list's extension facts once; missing keys are known only after the last page. */
export async function readThreadListExtensions(work: WorkClient): Promise<ThreadExtensionLookup> {
  const records = new Map<string, Map<string, { body: Record<string, unknown> }>>()
  let cursor: string | undefined
  do {
    const page = await work.wrkq.ext.listView({
      ns: 'acp',
      kind: 'thread',
      limit: 500,
      ...(cursor ? { cursor } : {}),
    })
    for (const row of page.items) {
      if (row.subject.type !== 'task') continue
      const subject = records.get(row.subject.id) ?? new Map()
      subject.set(row.id, row)
      records.set(row.subject.id, subject)
    }
    if (page.nextCursor && page.nextCursor === cursor) throw new Error('extension_cursor_repeated')
    cursor = page.nextCursor
  } while (cursor)
  return (id, key) => records.get(id)?.get(key) ?? null
}

export function isFixtureMark(ext: Pick<Extension, 'body'> | null): boolean {
  const { body } = ext ?? {}
  return (
    body?.['v'] === 1 &&
    typeof body['purpose'] === 'string' &&
    Boolean(body['purpose'].trim()) &&
    typeof body['by'] === 'string' &&
    Boolean(body['by'].trim())
  )
}

/** Reported text without revision, commit and hash noise. */
export function outputText(text: string): string {
  return text
    .split('\n')
    .filter((line) => !/^\s*(?:[-*]\s*)?(?:revision|commit|pin|sha)(?: hash)?\s*[:=]/i.test(line))
    .join('\n')
    .replace(
      /`?\b([\w.-]+@`?)?\b(?=[0-9a-f]{7,64}\b)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b`?(,?[ \t]*)/gi,
      (_match, repo, separator) => (repo ? '' : separator)
    )
}

export function evidenceBody(ext: Pick<Extension, 'body'> | null) {
  const body = record(ext?.body)
  return body['v'] === 1 ? body : {}
}

export function validOutputs(thread: Thread, ext: Pick<Extension, 'body'> | null) {
  const covered = new Set(coveredTaskIds(thread))
  const seen = new Set<string>()
  return list(evidenceBody(ext)['outputs']).flatMap((raw) => {
    const entry = record(raw)
    const { id, task, title, delivered, reportedBy, reportedAt, addedBy, addedAt } = entry
    if (
      typeof id !== 'string' ||
      !id ||
      seen.has(id) ||
      (task !== null && (typeof task !== 'string' || !covered.has(task))) ||
      typeof title !== 'string' ||
      typeof delivered !== 'string' ||
      typeof reportedBy !== 'string' ||
      typeof reportedAt !== 'string' ||
      typeof addedBy !== 'string' ||
      typeof addedAt !== 'string'
    )
      return []
    seen.add(id)
    return [
      {
        id,
        task,
        title: outputText(title),
        delivered: outputText(delivered),
        build: typeof entry['build'] === 'string' ? outputText(entry['build']) : null,
        reportedBy,
        reportedAt,
        addedBy,
        addedAt,
        limitation:
          typeof entry['limitation'] === 'string' ? outputText(entry['limitation']) : null,
        verification: list(entry['verification']).flatMap((raw) => {
          const { status, text } = record(raw)
          return (status === 'verified' || status === 'qualified' || status === 'failed') &&
            typeof text === 'string'
            ? [{ status, text: outputText(text) }]
            : []
        }),
        sources: list(entry['sources']),
      },
    ]
  })
}

function boundedText(value: unknown, limit: number): string | null {
  return typeof value === 'string' && value.length <= limit ? value : null
}

export function progressDto(ext: Extension | null) {
  if (
    !ext ||
    ext.body['v'] !== 1 ||
    typeof ext.body['summary'] !== 'string' ||
    ext.body['summary'].length > 280
  )
    return null
  const by = ext.updatedByPrincipalRef ?? null
  const name = by?.split(':')[1] ?? null
  return {
    v: 1,
    summary: ext.body['summary'],
    next: boundedText(ext.body['next'], 200),
    sources: list(ext.body['sources']),
    history: list(ext.body['history'])
      .slice(0, 20)
      .flatMap((value) => {
        const { summary, next, by, at } = record(value)
        return typeof summary === 'string' &&
          summary.length <= 280 &&
          typeof at === 'string' &&
          typeof by === 'string'
          ? [
              {
                summary,
                next: boundedText(next, 200),
                by,
                at,
              },
            ]
          : []
      }),
    etag: ext.etag,
    updatedBy: by,
    updatedByName: name ? name[0]?.toUpperCase() + name.slice(1) : null,
    updatedAt: ext.updatedAt,
  }
}

/** Add Lance's pin to the evidence extension once, fenced by the etag he read. */
export async function pinWorkspaceSource(
  work: WorkClient,
  thread: Thread,
  expectEtag: number,
  source: WorkspaceSource
) {
  const current = await workspaceExtension(work, thread.id, 'evidence')
  const body = evidenceBody(current)
  const pins = list(body['pins'])
  const same = (value: unknown) => {
    const pin = record(value)
    return pin['kind'] === source.kind && pin['ref'] === source.ref
  }
  const existing = pins.find(same)
  if (existing) return { ok: true, evidence: current, pin: existing }
  if ((current?.etag ?? 0) !== expectEtag || (current && body['v'] !== 1))
    return { ok: false, outcome: 'conflict', current }
  const pin = { ...source, addedBy: LANCE, addedAt: new Date().toISOString() }
  try {
    const { ext } = await work.wrkq.ext.put({
      subject: { task: thread.id },
      ns: 'acp',
      kind: 'thread',
      id: 'evidence',
      ifMatch: expectEtag,
      principalRef: LANCE,
      body: { ...body, v: 1, outputs: list(body['outputs']), pins: [...pins, pin] },
    })
    return { ok: true, evidence: ext, pin }
  } catch (error) {
    const fresh = await workspaceExtension(work, thread.id, 'evidence')
    const saved = list(evidenceBody(fresh)['pins']).find(same)
    if (saved) return { ok: true, evidence: fresh, pin: saved }
    if ((fresh?.etag ?? 0) !== expectEtag) return { ok: false, outcome: 'conflict', current: fresh }
    throw error
  }
}
