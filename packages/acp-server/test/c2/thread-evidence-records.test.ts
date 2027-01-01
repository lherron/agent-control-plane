/**
 * T-16121: a thread's results and pins live in the combined `evidence`
 * record plus one wrkq record per result (`thread.output`) and per pin
 * (`thread.pin`). The helper merges both without dropping an id.
 */
import { expect, test } from 'bun:test'
import { type WorkClient, WorkRpcError } from '@wrkq/client'

import {
  loadThreadEvidence,
  pinRecordId,
  pinWorkspaceSource,
} from '../../src/c2/thread-extensions.js'
import type { Thread } from '../../src/c2/thread-records.js'
import { workspaceActivity } from '../../src/c2/thread-workspace-activity.js'
import { workspaceDetail } from '../../src/c2/thread-workspace.js'

type Row = Record<string, unknown>

const thread = {
  id: 'W-00001',
  kind: 'workstream',
  covers: { tasks: ['T-00010'] },
} as unknown as Thread

function rpc(code: string, method: string) {
  return new WorkRpcError({ code: -32000, message: code, data: { code } }, { method })
}

const output = (id: string, title: string, at = '2026-11-21T12:00:00Z'): Row => ({
  id,
  task: 'T-00010',
  title,
  delivered: `Delivered ${title}`,
  reportedBy: 'agent:cody',
  reportedAt: at,
  addedBy: 'agent:cody',
  addedAt: at,
  sources: [],
})

function owner() {
  const store = new Map<string, { body: Row; etag: number; createdAt: string }>()
  const key = (kind: string, id: string) => `${kind}|${id}`
  const seed = (kind: string, id: string, body: Row, createdAt = '2026-11-20T00:00:00Z') =>
    store.set(key(kind, id), { body, etag: 1, createdAt })
  seed('thread', 'evidence', {
    v: 1,
    outputs: [
      output('o-a', 'first'),
      output('o-a', 'second same id', '2026-11-21T13:00:00Z'),
      output('o-b', 'combined only', '2026-11-21T14:00:00Z'),
    ],
    pins: [{ kind: 'url', ref: 'https://a.test', label: 'A' }],
  })
  // Same body as the combined `o-b`, apart from `v`: shown once.
  seed(
    'thread.output',
    'o-b',
    { v: 1, ...output('o-b', 'combined only', '2026-11-21T14:00:00Z') },
    '2026-11-22T00:00:00Z'
  )
  seed(
    'thread.output',
    'o-a',
    { v: 1, ...output('o-a', 'separate third', '2026-11-22T01:00:00Z') },
    '2026-11-22T01:00:00Z'
  )
  seed(
    'thread.output',
    'o-c',
    { v: 1, ...output('o-c', 'separate only', '2026-11-22T02:00:00Z') },
    '2026-11-22T02:00:00Z'
  )
  seed('thread.pin', pinRecordId({ kind: 'url', ref: 'https://a.test', label: 'A' }), {
    v: 1,
    kind: 'url',
    ref: 'https://a.test',
    label: 'A again',
    addedBy: 'agent:lance',
    addedAt: '2026-11-22T00:00:00Z',
  })
  seed('thread.pin', pinRecordId({ kind: 'comment', ref: 'C-1', label: 'x' }), {
    v: 1,
    kind: 'comment',
    ref: 'C-1',
    label: 'thought',
    addedBy: 'agent:lance',
    addedAt: '2026-11-22T00:00:00Z',
  })

  const wrkq = {
    ext: {
      show: ({ kind, id }: { kind: string; id: string }) => {
        const row = store.get(key(kind, id))
        if (!row) throw rpc('WRKQ_NOT_FOUND', 'wrkq.ext.show')
        return { ext: structuredClone(row) }
      },
      listView: ({ kind }: { kind: string }) => ({
        items: [...store.entries()]
          .filter(([k]) => k.startsWith(`${kind}|`))
          .map(([k, row]) => ({
            id: k.slice(kind.length + 1),
            subject: { type: 'task', id: 'W-00001' },
            ...structuredClone(row),
          })),
        nextCursor: undefined,
      }),
      put: (input: { kind: string; id: string; ifMatch: number; body: Row }) => {
        const k = key(input.kind, input.id)
        const etag = store.get(k)?.etag ?? 0
        if (etag !== input.ifMatch) throw rpc('WRKQ_CONFLICT', 'wrkq.ext.put')
        const row = { body: input.body, etag: etag + 1, createdAt: '2026-11-23T00:00:00Z' }
        store.set(k, row)
        return { ext: structuredClone(row) }
      },
    },
  }
  return { work: { wrkq } as unknown as WorkClient, store }
}

test('merged results keep every distinct body and uniquify ids in order', async () => {
  const { work } = owner()
  const loaded = await loadThreadEvidence(work, thread)
  expect(loaded.outputs.map((row) => [row.id, row.title])).toEqual([
    ['o-a', 'first'],
    ['o-a~2', 'second same id'],
    ['o-b', 'combined only'],
    ['o-a~3', 'separate third'],
    ['o-c', 'separate only'],
  ])
  expect(loaded.evidenceEtag).toBe(1)
  expect(loaded.pins.map((pin) => [pin['kind'], pin['ref']])).toEqual([
    ['url', 'https://a.test'],
    ['comment', 'C-1'],
  ])
})

/** A fuller fake for the detail and activity surfaces over the same store shape. */
function surfaceOwner(seedEvidence: Row, history: Row[] = []) {
  const store = new Map<string, { body: Row; etag: number; createdAt: string }>()
  const seed = (kind: string, id: string, body: Row) =>
    store.set(`${kind}|${id}`, { body, etag: 1, createdAt: '2026-11-20T00:00:00Z' })
  seed('thread', 'evidence', seedEvidence)
  const covered = {
    id: 'T-00010',
    kind: 'task',
    state: 'open',
    title: 'Covered',
    path: 'acp/rev1/T-00010',
    createdAt: '2026-11-20T10:00:00Z',
    updatedAt: '2026-11-20T10:00:00Z',
    etag: 1,
    labels: [],
    meta: {},
  }
  const wrkq = {
    task: {
      show: ({ task: id }: { task: string }) => {
        if (id !== 'T-00010') throw rpc('WRKQ_NOT_FOUND', 'wrkq.task.show')
        return structuredClone(covered)
      },
    },
    comment: {
      show: async () => {
        throw rpc('WRKQ_NOT_FOUND', 'wrkq.comment.show')
      },
    },
    envelope: { listView: () => ({ items: [] }) },
    room: { logView: () => ({ room: { uuid: 'uuid-W-00001' }, items: [] }) },
    ext: {
      show: async ({ kind, id }: { kind: string; id: string }) => {
        const row = store.get(`${kind}|${id}`)
        if (!row) throw rpc('WRKQ_NOT_FOUND', 'wrkq.ext.show')
        return { ext: structuredClone(row) }
      },
      listView: ({ kind }: { kind: string }) => ({
        items: [...store.entries()]
          .filter(([k]) => k.startsWith(`${kind}|`))
          .map(([k, row]) => ({
            id: k.slice(kind.length + 1),
            subject: { type: 'task', id: 'W-00001' },
            ...structuredClone(row),
          })),
        nextCursor: undefined,
      }),
      put: (input: { kind: string; id: string; ifMatch: number; body: Row }) => {
        const k = `${input.kind}|${input.id}`
        const etag = store.get(k)?.etag ?? 0
        if (etag !== input.ifMatch) throw rpc('WRKQ_CONFLICT', 'wrkq.ext.put')
        const row = { body: input.body, etag: etag + 1, createdAt: '2026-11-23T00:00:00Z' }
        store.set(k, row)
        return { ext: structuredClone(row) }
      },
    },
  }
  const work = {
    wrkq,
    call: async (method: string) => {
      if (method === 'wrkq.comment.listView') return { items: [] }
      if (method === 'wrkq.history.listView') return { items: structuredClone(history) }
      throw new Error(`unexpected ${method}`)
    },
  } as unknown as WorkClient
  return { work, store, seed }
}

const detailThread = {
  id: 'W-00001',
  kind: 'workstream',
  state: 'open',
  title: 'Thread',
  description: 'note',
  etag: 7,
  labels: [],
  meta: {},
  createdAt: '2026-11-20T10:00:00Z',
  updatedAt: '2026-11-20T10:00:00Z',
  completedAt: null,
  covers: { tasks: ['T-00010'] },
} as unknown as Thread

test('detail shows the newest 30 results and every pin', async () => {
  const at = (i: number) => new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString()
  const outputs = Array.from({ length: 35 }, (_, i) => ({
    ...output(`o-${String(i).padStart(2, '0')}`, `result ${i}`, at(i)),
    task: null,
  }))
  const pins = Array.from({ length: 20 }, (_, i) => ({
    kind: 'url',
    ref: `https://p${i}.test`,
    label: `pin ${i}`,
  }))
  const { work, seed } = surfaceOwner({ v: 1, outputs, pins })
  for (let i = 0; i < 11; i++)
    seed('thread.pin', pinRecordId({ kind: 'comment', ref: `C-${100 + i}`, label: 'x' }), {
      v: 1,
      kind: 'comment',
      ref: `C-${100 + i}`,
      label: `pin ${20 + i}`,
      addedBy: 'agent:lance',
      addedAt: at(0),
    })
  const detail = await workspaceDetail(
    work,
    detailThread,
    Promise.resolve({ project: 'acp', projects: [], seat: null }),
    async () => false
  )
  const entries = detail.outputs.flatMap((group) => group.entries)
  expect(entries).toHaveLength(30)
  expect(entries[0]?.id).toBe('o-34')
  expect(entries.at(-1)?.id).toBe('o-05')
  expect(detail.pins).toHaveLength(31)
})

test('activity fences its cursor on separate records and maps their history', async () => {
  const at = (i: number) => new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString()
  const outputs = Array.from({ length: 60 }, (_, i) =>
    output(`o-${String(i).padStart(2, '0')}`, `result ${i}`, at(i))
  )
  const history = [
    {
      id: 1,
      event_type: 'task.ext.put',
      resource_id: 'W-00001',
      timestamp: '2026-11-23T00:00:00Z',
      principal_ref: 'agent:cody',
      payload: JSON.stringify({ ns: 'acp', kind: 'thread.output', id: 'o-59' }),
    },
    {
      id: 2,
      event_type: 'task.ext.delete',
      resource_id: 'W-00001',
      timestamp: '2026-11-23T00:01:00Z',
      principal_ref: 'agent:cody',
      payload: JSON.stringify({ ns: 'acp', kind: 'thread.output', id: 'o-gone' }),
    },
  ]
  const { work, seed } = surfaceOwner({ v: 1, outputs, pins: [] }, history)
  const first = await workspaceActivity(work, thread, null)
  // A stored result shows once, as itself; its removal shows as an event.
  const events = first.items.filter((item) => item.ref.startsWith('event:'))
  expect(events.map(({ kind, ref }) => ({ kind, ref }))).toEqual([
    { kind: 'output', ref: 'event:2' },
  ])
  expect(first.nextCursor).not.toBeNull()
  seed('thread.output', 'o-new', { v: 1, ...output('o-new', 'new', '2026-11-23T01:00:00Z') })
  await expect(workspaceActivity(work, thread, first.nextCursor)).rejects.toMatchObject({
    message: 'cursor_changed',
    status: 409,
  })
})

test('pin writes its own record, ignores a stale etag, and repeats safely', async () => {
  const { work, store } = owner()
  const source = { kind: 'url', ref: 'https://new.test', label: 'new' } as const
  const first = await pinWorkspaceSource(work, thread, 999, { ...source })
  expect(first.ok).toBe(true)
  if (first.ok) expect(first.pin).toMatchObject(source)
  const id = pinRecordId({ ...source })
  expect(store.get(`thread.pin|${id}`)?.body).toMatchObject({ v: 1, ...source })
  const again = await pinWorkspaceSource(work, thread, 0, { ...source })
  expect(again.ok).toBe(true)
  expect([...store.keys()].filter((k) => k.startsWith('thread.pin|'))).toHaveLength(3)
  const existing = await pinWorkspaceSource(work, thread, 0, {
    kind: 'url',
    ref: 'https://a.test',
    label: 'other label',
  })
  expect(existing.ok).toBe(true)
})
