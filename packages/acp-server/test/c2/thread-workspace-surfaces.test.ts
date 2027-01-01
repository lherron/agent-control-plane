/**
 * Characterization: the workspace surfaces beyond the unpaged detail the T-15333
 * golden master covers (T-15600) — activity, paged timeline, done, source open,
 * pin, thought add and both detail shapes — against an in-memory wrkq owner
 * that holds comments, envelopes, history and workstream reads.
 */
import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test'
import { join } from 'node:path'
import { type WorkClient, WorkRpcError } from '@wrkq/client'

import { pinWorkspaceSource } from '../../src/c2/thread-extensions.js'
import type { Thread } from '../../src/c2/thread-records.js'
import { workspaceActivity } from '../../src/c2/thread-workspace-activity.js'
import { addWorkspaceThought } from '../../src/c2/thread-workspace-rows.js'
import { openWorkspaceSource } from '../../src/c2/thread-workspace-sources.js'
import { readWorkspaceTimeline, workspaceDone } from '../../src/c2/thread-workspace-timeline.js'
import { workspaceDetail } from '../../src/c2/thread-workspace.js'
import { CLOCK, golden } from './thread-service-world.js'

type Row = Record<string, unknown>
const LANCE = 'agent:lance'
const CODY = 'agent:cody'
const SEAT = 'agent:cody:project:acp:task:W-00001'

beforeAll(() => setSystemTime(CLOCK))
afterAll(() => setSystemTime())

function missing(method: string) {
  return new WorkRpcError(
    { code: -32000, message: 'WRKQ_NOT_FOUND', data: { code: 'WRKQ_NOT_FOUND' } },
    { method }
  )
}

function task(id: string, row: Row = {}): Thread {
  return {
    id,
    kind: 'task',
    state: 'open',
    title: `Task ${id}`,
    path: `acp/rev1/${id}`,
    createdAt: '2026-11-20T10:00:00Z',
    updatedAt: '2026-11-20T10:00:00Z',
    etag: 1,
    labels: [],
    meta: {},
    assigneePrincipalRef: CODY,
    ...row,
  } as unknown as Thread
}

const thread = task('W-00001', {
  kind: 'workstream',
  state: 'completed',
  title: 'Ship the thing',
  description: 'note',
  outcome: 'Shipped',
  completedAt: '2026-11-23T10:00:00Z',
  etag: 7,
  covers: { tasks: ['T-00010', 'T-00011', 'T-00012', 'bogus'] },
  meta: { tags: ['alpha', 3] },
})

const comment = (
  id: string,
  taskId: string,
  at: string,
  by: string,
  body: string,
  row: Row = {}
) => ({
  id,
  task: taskId,
  body,
  createdAt: at,
  createdByPrincipalRef: by,
  deletedAt: null,
  ...row,
})

const envelope = (
  id: string,
  room: string,
  at: string,
  from: Row,
  body: string,
  row: Row = {}
) => ({
  id,
  roomKind: 'task',
  roomKey: room,
  roomUuid: `uuid-${room}`,
  taskId: room,
  createdAt: at,
  from,
  obligation: 'fyi',
  body,
  ...row,
})

function owner() {
  const calls: string[] = []
  const tasks = new Map<string, Thread>(
    [
      thread,
      task('T-00010', {
        state: 'completed',
        completedAt: '2026-11-21T12:00:00Z',
        claimedScope: 'agent:cody:project:acp:task:T-00010',
      }),
      task('T-00011', { state: 'in_progress', title: 'Pin 0123abcdef9 next' }),
      task('T-00012', { state: 'completed', completedAt: '2026-11-22T09:00:00Z' }),
    ].map((row) => [row.id, row])
  )
  const comments = [
    comment('C-1', 'W-00001', '2026-11-20T11:00:00Z', LANCE, 'First thought'),
    comment(
      'C-2',
      'W-00001',
      '2026-11-21T08:00:00Z',
      CODY,
      'Working note on T-00010 for C-1: the long-form update that runs past eighty characters easily.',
      { scope: SEAT }
    ),
    comment('C-3', 'W-00001', '2026-11-22T08:00:00Z', LANCE, 'Second thought'),
    comment(
      'C-10',
      'T-00010',
      '2026-11-21T11:00:00Z',
      CODY,
      'Done: built it at abc1234def\nrevision: deadbeefcafe\nshipped',
      { scope: 'agent:cody:project:acp:task:T-00010' }
    ),
    comment('C-11', 'T-00010', '2026-11-21T11:30:00Z', 'agent:mable', 'Grade PASS: verified'),
    comment('C-12', 'T-00010', '2026-11-22T11:00:00Z', CODY, 'Correction: also fixed docs', {
      scope: 'agent:cody:project:acp:task:T-00010',
    }),
    comment('C-20', 'T-99999', '2026-11-21T11:00:00Z', CODY, 'Foreign task'),
  ]
  const envelopes = [
    envelope(
      'EN-1',
      'W-00001',
      '2026-11-21T09:00:00Z',
      { principalRef: 'agent:vesta', scopeRef: 'vesta@acp:W-00001' },
      'c2-ask/1 Should we ship?\n\n--- packet (ACP, bounded) ---\nhidden packet'
    ),
    envelope(
      'EN-2',
      'W-00001',
      '2026-11-22T10:00:00Z',
      { principalRef: CODY, scopeRef: 'cody@acp:W-00001' },
      'Seat report: everything is green across the board and the docs landed, long enough to count.'
    ),
    envelope(
      'EN-3',
      'T-00010',
      '2026-11-21T12:30:00Z',
      { principalRef: 'agent:mable' },
      'Ruling: approved'
    ),
  ]
  const ext = new Map<string, Row>([
    [
      'W-00001|thread|evidence',
      {
        etag: 3,
        body: {
          v: 1,
          outputs: [
            {
              id: 'O-1',
              task: 'T-00010',
              title: 'Shipped abc1234def',
              delivered: 'Delivered the build',
              build: 'build 9',
              reportedBy: CODY,
              reportedAt: '2026-11-21T12:10:00Z',
              addedBy: CODY,
              addedAt: '2026-11-21T12:10:00Z',
              limitation: 'none',
              verification: [
                { status: 'verified', text: 'smoke ok' },
                { status: 'bogus', text: 'dropped' },
              ],
              sources: [
                { kind: 'comment', ref: 'C-10', label: 'report' },
                { kind: 'envelope', ref: 'EN-1', label: 'ask' },
                { kind: 'url', ref: 'https://x.test/a', label: 'link' },
                { kind: 'url', ref: 'http://x.test/a', label: 'insecure' },
                { kind: 'task_report', ref: 'T-00010', label: 'final' },
                { kind: 'artifact', ref: 'T-00010:out.txt', label: 'artifact' },
                { kind: 'revision', ref: 'abc', label: 'rev' },
                { kind: 'review', ref: 'C-20', label: 'foreign' },
              ],
            },
            {
              id: 'O-2',
              task: null,
              title: 'Thread note',
              delivered: 'Thread-level output',
              reportedBy: CODY,
              reportedAt: '2026-11-22T12:00:00Z',
              addedBy: CODY,
              addedAt: '2026-11-22T12:00:00Z',
              sources: [],
            },
            { id: 'O-3', task: 'T-55555', title: 'uncovered' },
          ],
          pins: [{ kind: 'url', ref: 'https://pin.test', label: 'pinned' }],
        },
      },
    ],
    [
      'W-00001|thread|progress',
      {
        etag: 2,
        updatedByPrincipalRef: 'agent:cody',
        updatedAt: '2026-11-21T10:00:00Z',
        body: {
          v: 1,
          summary: 'Halfway there',
          next: 'Finish docs',
          sources: [{ kind: 'comment', ref: 'C-2', label: 'note' }],
          history: [
            { summary: 'Started', by: CODY, at: '2026-11-20T12:00:00Z' },
            { summary: 7, by: CODY, at: 'x' },
          ],
        },
      },
    ],
  ])
  const history: Row[] = [
    {
      id: 9,
      event_type: 'task.updated',
      resource_id: 'W-00001',
      timestamp: '2026-11-23T10:00:00Z',
      principal_ref: LANCE,
      etag: 7,
      payload: JSON.stringify({ state: 'completed', state_from: 'open' }),
    },
    {
      id: 8,
      event_type: 'task.ext.put',
      resource_id: 'W-00001',
      timestamp: '2026-11-22T12:00:00Z',
      principal_ref: CODY,
      payload: JSON.stringify({ ns: 'acp', kind: 'thread', id: 'evidence' }),
    },
    {
      id: 7,
      event_type: 'task.ext.delete',
      resource_id: 'W-00001',
      timestamp: '2026-11-22T11:00:00Z',
      payload: 'not json',
    },
    {
      id: 6,
      event_type: 'envelope.created',
      resource_id: 'EN-1',
      timestamp: '2026-11-21T09:00:00Z',
    },
    { id: 5, event_type: 'comment.created', resource_id: 'C-2', timestamp: '2026-11-21T08:00:00Z' },
    {
      id: 4,
      event_type: 'task.outcome_set',
      resource_id: 'W-00001',
      timestamp: '2026-11-20T12:00:00Z',
      payload: JSON.stringify({ outcome: 'Shipped at deadbeef12 today' }),
    },
    { id: 3, event_type: 'comment.created', resource_id: 'C-1', timestamp: '2026-11-20T11:00:00Z' },
    {
      id: 2,
      event_type: 'comment.created',
      resource_id: 'C-20',
      timestamp: '2026-11-20T11:00:00Z',
    },
    {
      id: 1,
      event_type: 'task.created',
      resource_id: 'W-00001',
      timestamp: '2026-11-20T10:00:00Z',
    },
  ]
  const cursorOf = (id: number) =>
    Buffer.from(JSON.stringify({ last_values: [id] })).toString('base64')
  const before = (cursor: unknown) =>
    typeof cursor === 'string'
      ? Number(JSON.parse(Buffer.from(cursor, 'base64').toString()).last_values[0])
      : Number.POSITIVE_INFINITY
  const snake = (row: ReturnType<typeof comment> & { scope?: string }) => ({
    id: row.id,
    body: row.body,
    created_at: row.createdAt,
    created_by_principal_ref: row.createdByPrincipalRef,
    created_by_scope_ref: row.scope,
    task_id: row.task,
  })
  const find = <T extends { id: string }>(rows: T[], id: string, method: string) => {
    const row = rows.find((candidate) => candidate.id === id)
    if (!row) throw missing(method)
    return structuredClone(row)
  }
  const timelineComments = comments.filter((row) => row.task === 'W-00001')

  const methods: Record<string, (input: Row) => unknown> = {
    'wrkq.comment.listView': ({ task: id, limit }) => {
      const rows = comments
        .filter((row) => row.task === id)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      return { items: rows.slice(0, Number(limit)).map(snake), next_cursor: undefined }
    },
    'wrkq.history.listView': ({ cursor }) => {
      const page = history.filter((row) => Number(row['id']) < before(cursor)).slice(0, 4)
      const last = page.at(-1)
      const more = last && history.some((row) => Number(row['id']) < Number(last['id']))
      return { items: page, ...(more ? { next_cursor: cursorOf(Number(last['id'])) } : {}) }
    },
  }
  const wrkq = {
    task: {
      show: ({ task: id }: { task: string }) => {
        const row = tasks.get(id)
        if (!row) throw missing('wrkq.task.show')
        return structuredClone(row)
      },
    },
    comment: {
      show: ({ id }: { id: string }) => find(comments, id, 'wrkq.comment.show'),
      add: (input: Row) => {
        const row = comment(
          `C-${100 + comments.length}`,
          String(input['task']),
          CLOCK.toISOString(),
          String(input['actor']),
          String(input['body'])
        )
        comments.push(row)
        return structuredClone(row)
      },
    },
    envelope: {
      show: ({ envelope: id }: { envelope: string }) => find(envelopes, id, 'wrkq.envelope.show'),
      listView: ({ ids }: { ids: string[] }) => ({
        items: envelopes.filter((row) => ids.includes(row.id)),
      }),
    },
    room: {
      logView: ({ room, limit }: { room: string; limit: number }) => ({
        room: { uuid: `uuid-${room}` },
        items: envelopes.filter((row) => row.roomKey === room).slice(0, limit),
      }),
    },
    ext: {
      show: ({ subject, kind, id }: { subject: { task: string }; kind?: string; id: string }) => {
        const row = ext.get(`${subject.task}|${kind ?? 'thread'}|${id}`)
        if (!row) throw missing('wrkq.ext.show')
        return { ext: structuredClone(row) }
      },
      listView: ({ subject, kind }: { subject?: { task: string }; kind: string }) => ({
        items: [...ext.entries()]
          .filter(([key]) => {
            const [task, rowKind] = key.split('|')
            return rowKind === kind && (!subject || task === subject.task)
          })
          .map(([key, row]) => ({
            id: key.split('|')[2],
            subject: { type: 'task', id: key.split('|')[0] },
            body: structuredClone(row['body']),
            etag: row['etag'],
            createdAt: '2026-11-20T00:00:00Z',
          })),
        nextCursor: undefined,
      }),
      put: (input: {
        subject: { task: string }
        kind?: string
        id: string
        ifMatch: number
        body: Row
      }) => {
        const key = `${input.subject.task}|${input.kind ?? 'thread'}|${input.id}`
        const etag = Number(ext.get(key)?.['etag'] ?? 0)
        if (etag !== input.ifMatch)
          throw new WorkRpcError(
            { code: -32000, message: 'WRKQ_CONFLICT', data: { code: 'WRKQ_CONFLICT' } },
            { method: 'wrkq.ext.put' }
          )
        const row = { body: input.body, etag: etag + 1 }
        ext.set(key, row)
        return { ext: structuredClone(row) }
      },
    },
    workstream: {
      taskSummary: () => ({
        workstreams: [
          {
            workstreamId: 'W-00001',
            coverageEtag: 7,
            doneCount: 2,
            active: [
              {
                id: 'T-00011',
                title: 'Pin 0123abcdef9 next',
                state: 'in_progress',
                project: 'acp',
                updatedAt: '2026-11-20T10:00:00Z',
              },
            ],
          },
        ],
      }),
      taskDone: ({ cursor }: Row) => ({
        workstreamId: 'W-00001',
        coverageEtag: 7,
        items: cursor ? [{ id: 'T-00012' }] : [{ id: 'T-00010' }],
        ...(cursor ? {} : { nextCursor: 'done-2' }),
      }),
      timelineKeys: () => ({
        workstreamId: 'W-00001',
        coverageEtag: 7,
        sourceRevision: 'rev-1',
        attachments: [],
        comments: timelineComments.map((row) => ({
          id: row.id,
          createdAt: row.createdAt,
          createdByPrincipalRef: row.createdByPrincipalRef,
          thoughtRefs: row.body.match(/\bC-\d+\b/g) ?? [],
          taskRefs: row.body.match(/\bT-\d+\b/g) ?? [],
        })),
        tasks: [...tasks.values()]
          .filter((row) => row.kind !== 'workstream')
          .map(({ id, createdAt, completedAt }) => ({ id, createdAt, completedAt })),
        evidence: ext.get('W-00001|thread|evidence')?.['body'],
      }),
      timelineRows: ({ commentIds, taskIds }: { commentIds: string[]; taskIds: string[] }) => ({
        sourceRevision: 'rev-1',
        comments: timelineComments.filter((row) => commentIds.includes(row.id)),
        tasks: [...tasks.values()]
          .filter((row) => taskIds.includes(row.id))
          .map(({ id, title, state }) => ({ id, title, state, project: 'acp' })),
      }),
    },
  }
  const record = (path: string, target: Row): unknown =>
    new Proxy(target, {
      get(object, key) {
        const value = object[key as string]
        const name = `${path}.${String(key)}`
        if (typeof value === 'function')
          return async (input: Row) => {
            calls.push(name)
            return value(input)
          }
        return value && typeof value === 'object' ? record(name, value as Row) : value
      },
    })
  const work = {
    wrkq: record('wrkq', wrkq),
    call: async (method: string, input: Row) => {
      calls.push(method)
      const handler = methods[method]
      if (!handler) throw new Error(`unexpected ${method}`)
      return handler(input)
    },
  } as unknown as WorkClient
  return { work, calls, ext }
}

async function run(label: string, read: () => Promise<unknown>) {
  try {
    return { label, ok: await read() }
  } catch (error) {
    const { name, message, status } = error as Error & { status?: number }
    return { label, error: { name, message, status } }
  }
}

test('workspace surfaces read and write through the wrkq owner unchanged', async () => {
  const { work, calls, ext } = owner()
  const presentation = Promise.resolve({
    project: 'acp',
    projects: [{ path: 'acp', slug: 'acp' }],
    seat: { scopeRef: SEAT, state: 'idle', canOpen: true },
  })
  const artifacts = async (ref: string, owner: Thread | undefined) =>
    ref.endsWith('out.txt') && owner?.id === 'T-00010'
  const activity = await run('activity first', () => workspaceActivity(work, thread, null))
  const next = (activity.ok as { nextCursor: string | null } | undefined)?.nextCursor ?? null
  const timeline = await run('timeline head', () => readWorkspaceTimeline(work, thread, null))
  const results = [
    activity,
    await run('activity next', () => workspaceActivity(work, thread, next)),
    await run('activity bad cursor', () => workspaceActivity(work, thread, 'not!valid')),
    timeline,
    await run('timeline stale etag', () =>
      readWorkspaceTimeline(work, { ...thread, etag: 6 }, null)
    ),
    await run('done first', () => workspaceDone(work, thread, null)),
    await run('done next', () => workspaceDone(work, thread, 'done-2')),
    await run('source comment', () => openWorkspaceSource(work, thread, 'comment', 'C-10')),
    await run('source envelope', () => openWorkspaceSource(work, thread, 'envelope', 'EN-1')),
    await run('source report', () => openWorkspaceSource(work, thread, 'task_report', 'T-00010')),
    await run('source cited', () => openWorkspaceSource(work, thread, 'review', 'C-20')),
    await run('source foreign', () => openWorkspaceSource(work, thread, 'comment', 'C-20')),
    await run('source kind', () => openWorkspaceSource(work, thread, 'nope', 'C-1')),
    await run('detail', () => workspaceDetail(work, thread, presentation, artifacts)),
    await run('detail paged', () => workspaceDetail(work, thread, presentation, artifacts, true)),
    await run('pin existing', () =>
      pinWorkspaceSource(work, thread, 3, { kind: 'url', ref: 'https://pin.test', label: 'x' })
    ),
    await run('pin stale', () =>
      pinWorkspaceSource(work, thread, 2, { kind: 'comment', ref: 'C-1', label: 'thought' })
    ),
    await run('pin new', () =>
      pinWorkspaceSource(work, thread, 3, { kind: 'comment', ref: 'C-1', label: 'thought' })
    ),
    await run('thought', () =>
      addWorkspaceThought(work, thread, 'req-1', 'A new thought', [], undefined, {})
    ),
  ]
  ext.delete('W-00001|thread|progress')
  results.push(
    await run('detail without progress', () =>
      workspaceDetail(work, thread, presentation, artifacts)
    )
  )
  const { expected, actual } = golden(
    join(import.meta.dir, 'golden/thread-workspace-surfaces.json'),
    { results, calls: calls.sort(), evidence: ext.get('W-00001|thread|evidence') }
  )
  expect(actual).toEqual(expected)
})
