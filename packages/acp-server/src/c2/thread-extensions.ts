/**
 * The acp/thread extensions on a workstream: the fixture mark, the evidence
 * outputs and pins, and the progress summary, each validated on read.
 */
import { createHash } from 'node:crypto'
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
  key: string,
  kind = 'thread'
): Promise<Extension | null> {
  const result = await unlessMissing(
    work.wrkq.ext.show({
      subject: { task: id },
      ns: 'acp',
      kind,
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
      /([ \t]*)`?\b([\w.-]+@`?)?\b(?=[0-9a-f]{7,64}\b)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b`?(,?[ \t]*)/gi,
      (
        match,
        lead: string,
        repo: string | undefined,
        separator: string,
        at: number,
        line: string
      ) => (repo ? lead : separator || (/[.,;:)]/.test(line[at + match.length] ?? '') ? '' : lead))
    )
}

export function evidenceBody(ext: Pick<Extension, 'body'> | null) {
  const body = record(ext?.body)
  return body['v'] === 1 ? body : {}
}

/** A stable string for a JSON body, ignoring the top-level `v` marker. */
function bodyKey(raw: unknown): string {
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value as Record<string, unknown>)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, item]) => [key, canonical(item)])
          )
        : value
  const { v: _v, ...rest } = record(raw)
  return JSON.stringify(canonical(rest))
}

export function validOutputs(thread: Thread, raws: unknown[]) {
  const covered = new Set(coveredTaskIds(thread))
  const seenBodies = new Set<string>()
  const counts = new Map<string, number>()
  return raws.flatMap((raw) => {
    const entry = record(raw)
    const { id, task, title, delivered, reportedBy, reportedAt, addedBy, addedAt } = entry
    if (
      typeof id !== 'string' ||
      !id ||
      (task !== null && (typeof task !== 'string' || !covered.has(task))) ||
      typeof title !== 'string' ||
      typeof delivered !== 'string' ||
      typeof reportedBy !== 'string' ||
      typeof reportedAt !== 'string' ||
      typeof addedBy !== 'string' ||
      typeof addedAt !== 'string'
    )
      return []
    const key = bodyKey(raw)
    if (seenBodies.has(key)) return []
    seenBodies.add(key)
    const count = (counts.get(id) ?? 0) + 1
    counts.set(id, count)
    return [
      {
        id: count === 1 ? id : `${id}~${count}`,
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

type SeparateRecord = { id: string; body: Record<string, unknown>; etag?: number }

async function listSeparateRecords(
  work: WorkClient,
  threadId: string,
  kind: string
): Promise<SeparateRecord[]> {
  const rows: (SeparateRecord & { createdAt: string })[] = []
  let cursor: string | undefined
  do {
    const page = await work.wrkq.ext.listView({
      subject: { task: threadId },
      ns: 'acp',
      kind,
      limit: 500,
      ...(cursor ? { cursor } : {}),
    })
    for (const item of page.items) {
      const row = record(item as unknown)
      rows.push({
        id: item.id,
        body: record(item.body),
        ...(typeof row['etag'] === 'number' ? { etag: row['etag'] } : {}),
        createdAt:
          typeof row['createdAt'] === 'string'
            ? row['createdAt']
            : typeof row['updatedAt'] === 'string'
              ? row['updatedAt']
              : '',
      })
    }
    if (page.nextCursor && page.nextCursor === cursor) throw new Error('extension_cursor_repeated')
    cursor = page.nextCursor
  } while (cursor)
  return rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
}

export type ThreadEvidence = {
  evidence: Extension | null
  evidenceEtag: number
  outputs: WorkspaceOutput[]
  pins: Record<string, unknown>[]
  outputsFence: string
}

/**
 * A thread's results and pins from the combined record plus every separate
 * `thread.output` / `thread.pin` record, in combined-then-creation order.
 */
export async function loadThreadEvidence(
  work: WorkClient,
  thread: Thread
): Promise<ThreadEvidence> {
  const [evidence, outputRecords, pinRecords] = await Promise.all([
    workspaceExtension(work, thread.id, 'evidence'),
    listSeparateRecords(work, thread.id, 'thread.output'),
    listSeparateRecords(work, thread.id, 'thread.pin'),
  ])
  const body = evidenceBody(evidence)
  const raws = [
    ...list(body['outputs']),
    ...outputRecords.map((row) =>
      typeof row.body['id'] === 'string' ? row.body : { ...row.body, id: row.id }
    ),
  ]
  const pins: Record<string, unknown>[] = []
  const seenPins = new Set<string>()
  for (const raw of [
    ...list(body['pins']),
    ...pinRecords.map((row) => {
      const { v: _v, ...rest } = row.body
      return rest
    }),
  ]) {
    const pin = record(raw)
    const key =
      typeof pin['kind'] === 'string' && typeof pin['ref'] === 'string'
        ? `${pin['kind']}\n${pin['ref']}`
        : null
    if (key) {
      if (seenPins.has(key)) continue
      seenPins.add(key)
    }
    pins.push(pin)
  }
  const outputsFence = createHash('sha256')
    .update(
      JSON.stringify([
        evidence?.etag ?? 0,
        outputRecords.map((row) => [row.id, row.etag ?? null, bodyKey(row.body)]),
        pinRecords.map((row) => [row.id, row.etag ?? null, bodyKey(row.body)]),
      ])
    )
    .digest('hex')
  return {
    evidence,
    evidenceEtag: evidence?.etag ?? 0,
    outputs: validOutputs(thread, raws),
    pins,
    outputsFence,
  }
}

/** The record id of a pin: `p-` plus the first 32 hex chars of its source hash. */
export function pinRecordId(source: Pick<WorkspaceSource, 'kind' | 'ref'>): string {
  return `p-${createHash('sha256').update(`${source.kind}\n${source.ref}`).digest('hex').slice(0, 32)}`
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

/**
 * Add Lance's pin as its own `thread.pin` record. `expectEtag` is still
 * accepted but no longer fences the write: two pins cannot overwrite each
 * other, and a source already pinned in either store answers with its pin.
 */
export async function pinWorkspaceSource(
  work: WorkClient,
  thread: Thread,
  expectEtag: number,
  source: WorkspaceSource
) {
  void expectEtag
  const loaded = await loadThreadEvidence(work, thread)
  const same = (value: unknown) => {
    const pin = record(value)
    return pin['kind'] === source.kind && pin['ref'] === source.ref
  }
  const existing = loaded.pins.find(same)
  if (existing) return { ok: true, evidence: loaded.evidence, pin: existing }
  const pin = { ...source, addedBy: LANCE, addedAt: new Date().toISOString() }
  const id = pinRecordId(source)
  try {
    await work.wrkq.ext.put({
      subject: { task: thread.id },
      ns: 'acp',
      kind: 'thread.pin',
      id,
      ifMatch: 0,
      principalRef: LANCE,
      body: { v: 1, ...pin },
    })
    return { ok: true, evidence: loaded.evidence, pin }
  } catch (error) {
    const fresh = await workspaceExtension(work, thread.id, id, 'thread.pin')
    if (fresh && same(fresh.body)) {
      const { v: _v, ...saved } = fresh.body
      return { ok: true, evidence: loaded.evidence, pin: saved }
    }
    throw error
  }
}
