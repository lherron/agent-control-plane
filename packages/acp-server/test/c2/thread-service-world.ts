/**
 * Golden-master world for the C2 thread service (T-15333): an in-memory wrkq
 * owner and HRC host that record every owner call. Tests drive the service
 * through `createThreads` and compare outputs, the sorted call log and the
 * final owner state against a committed golden file.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { WorkRpcError } from '@wrkq/client'
import { openInterfaceStore } from 'acp-interface-store'
import { HrcDomainError } from 'hrc-core'

import { createThreads } from '../../src/c2/threads.js'
import type { ResolvedAcpServerDeps } from '../../src/deps.js'

/** A create receipt recorded before mobile creates moved to Vesta: replays any covered input. */
export const LEGACY = '<legacy covered create>'
export const CLOCK = new Date('2026-12-01T12:00:00.000Z')
const NOW = () => new Date().toISOString()

type Row = Record<string, unknown>
type Session = {
  scopeRef: string
  laneRef: string
  hostSessionId: string
  generation: number
  status: string
  priorHostSessionId?: string
  continuation?: unknown
  disposition?: string
}
type Runtime = {
  runtimeId: string
  scopeRef: string
  laneRef: string
  hostSessionId: string
  generation: number
  status: string
  createdAt: string
  lastActivityAt: string
}

function wrkqError(code: string, method: string, data: Row = {}) {
  return new WorkRpcError({ code: -32000, message: code, data: { code, ...data } }, { method })
}
function hrcError(code: string) {
  return new HrcDomainError(code as never, code)
}

export type World = ReturnType<typeof createWorld>

export function createWorld() {
  let seq = 0
  const next = (prefix: string) => `${prefix}-${String(++seq).padStart(3, '0')}`
  const tasks = new Map<string, Row>()
  const paths = new Map<string, string>()
  const ext = new Map<string, { body: Row; etag: number }>()
  const rooms: Row[] = []
  const creates = new Map<string, { input: string; id: string }>()
  const updates = new Map<string, Row>()
  const projects = [
    { id: 'P-00001', slug: 'acp', title: 'ACP', root: '/tmp' },
    { id: 'P-00002', slug: 'c2', title: 'C2', root: '/tmp' },
    { id: 'P-00003', slug: 'remote', title: 'Remote', root: '/tmp' },
    { id: 'P-00004', slug: 'gone', title: 'Gone', root: '/nonexistent-t15333' },
  ]
  const sessions: Session[] = []
  const runtimes: Runtime[] = []
  const runs: Row[] = []
  const work = new Map<string, { work: Row; workEtag: number }>()
  const annotations: Row[] = []
  const calls: string[] = []

  function thread(row: Row): Row {
    const value = {
      kind: 'workstream',
      state: 'open',
      etag: 1,
      description: '',
      labels: [],
      meta: {},
      createdAt: '2026-11-30T10:00:00.000Z',
      updatedAt: '2026-11-30T10:00:00.000Z',
      completedAt: null,
      outcome: null,
      assigneePrincipalRef: 'agent:lance',
      ...row,
    }
    tasks.set(String(value['id']), value)
    return value
  }
  function show(task: string, method = 'wrkq.task.show') {
    const row = tasks.get(paths.get(task) ?? task)
    if (!row) throw wrkqError('WRKQ_NOT_FOUND', method)
    return structuredClone(row)
  }
  function session(row: Partial<Session> & { scopeRef: string }): Session {
    const value: Session = {
      laneRef: 'main',
      hostSessionId: next('hs'),
      generation: 1,
      status: 'active',
      ...row,
    }
    sessions.push(value)
    return value
  }
  function latest(scopeRef: string) {
    return sessions
      .filter((s) => s.scopeRef === scopeRef)
      .sort((a, b) => b.generation - a.generation)[0]
  }
  function runtime(s: Session, status = 'ready'): Runtime {
    const value = {
      runtimeId: next('rt'),
      scopeRef: s.scopeRef,
      laneRef: s.laneRef,
      hostSessionId: s.hostSessionId,
      generation: s.generation,
      status,
      createdAt: NOW(),
      lastActivityAt: NOW(),
    }
    runtimes.push(value)
    return value
  }
  function live(s: Session | undefined) {
    return s
      ? runtimes.find((r) => r.hostSessionId === s.hostSessionId && r.status !== 'terminated')
      : undefined
  }

  const wrkq = {
    task: {
      show: ({ task }: { task: string }) => show(task),
      list: ({ kind, state }: { kind?: string; state?: string }) => ({
        items: [...tasks.values()].filter(
          (t) => (!kind || t['kind'] === kind) && (!state || t['state'] === state)
        ),
        nextCursor: undefined,
      }),
      create: (input: Row) => {
        const key = String(input['idempotencyKey'])
        const { idempotencyKey: _, principalRef: __, ...fields } = input
        const signature = JSON.stringify(fields)
        const prior = creates.get(key)
        if (prior?.input === LEGACY && fields['covers']) {
          creates.set(key, { input: signature, id: prior.id })
          paths.set(String(fields['path']), prior.id)
          return show(prior.id)
        }
        if (prior) {
          if (prior.input !== signature)
            throw wrkqError('WRKQ_CONFLICT', 'wrkq.task.create', { idempotencyKey: key })
          return show(prior.id)
        }
        const id = `W-${String(100 + creates.size).padStart(5, '0')}`
        creates.set(key, { input: signature, id })
        paths.set(String(fields['path']), id)
        const { path: ___, ...rest } = fields
        return structuredClone(
          thread({ ...rest, id, createdAt: NOW(), updatedAt: NOW(), labels: rest['labels'] ?? [] })
        )
      },
      update: (input: { task: string; expectEtag: number; idempotencyKey: string; patch: Row }) => {
        const replay = updates.get(input.idempotencyKey)
        if (replay) return structuredClone(replay)
        const row = tasks.get(input.task)
        if (!row) throw wrkqError('WRKQ_NOT_FOUND', 'wrkq.task.update')
        if (row['etag'] !== input.expectEtag) throw wrkqError('WRKQ_CONFLICT', 'wrkq.task.update')
        Object.assign(row, input.patch, { etag: Number(row['etag']) + 1, updatedAt: NOW() })
        if (input.patch['state'] === 'completed') row['completedAt'] = NOW()
        if (input.patch['state'] === 'open') row['completedAt'] = null
        updates.set(input.idempotencyKey, structuredClone(row))
        return structuredClone(row)
      },
    },
    ext: {
      show: ({ subject, id }: { subject: { task: string }; id: string }) => {
        const row = ext.get(`${subject.task}|${id}`)
        if (!row) throw wrkqError('WRKQ_NOT_FOUND', 'wrkq.ext.show')
        return { ext: structuredClone(row) }
      },
      listView: ({ subject, kind }: { subject?: { task: string }; kind?: string }) => ({
        items:
          kind === 'thread'
            ? [...ext.entries()]
                .filter(([key]) => !subject || key.startsWith(`${subject.task}|`))
                .map(([key, row]) => ({
                  id: key.split('|')[1],
                  subject: { type: 'task', id: key.split('|')[0] },
                  body: structuredClone(row.body),
                  etag: row.etag,
                  createdAt: '2026-11-20T00:00:00Z',
                }))
            : [],
        nextCursor: undefined,
      }),
      put: (input: { subject: { task: string }; id: string; body: Row; ifMatch: number }) => {
        const key = `${input.subject.task}|${input.id}`
        const current = ext.get(key)
        if ((current?.etag ?? 0) !== input.ifMatch) throw wrkqError('WRKQ_CONFLICT', 'wrkq.ext.put')
        const row = { body: input.body, etag: input.ifMatch + 1 }
        ext.set(key, row)
        return { ext: structuredClone(row) }
      },
    },
    room: {
      logView: ({ room }: { room: string }) => ({
        items: rooms.filter((r) => r['room'] === room),
      }),
      say: (input: Row) => {
        const idempotencyKey = input['idempotencyKey']
        const agents = (row: Row) =>
          (row['to'] as string[]).map((to) => to.split(/:(?=project:)|@/)[0])
        const prior = rooms.find(
          (row) =>
            idempotencyKey !== undefined &&
            row['idempotencyKey'] === idempotencyKey &&
            agents(row as Row).some((agent) => agents(input).includes(agent))
        )
        if (prior) throw wrkqError('WRKQ_CONFLICT', 'wrkq.room.say', { idempotencyKey })
        rooms.push({ room: input['ref'], ...input })
        return { id: next('EN') }
      },
    },
    project: {
      listView: () => ({ items: structuredClone(projects), next_cursor: undefined }),
    },
  }

  const hrc = {
    getStatus: () => ({ node: { nodeId: 'max3' } }),
    listRuntimes: ({ scope, scopeRef }: { scope?: string; scopeRef?: string } = {}) =>
      runtimes.filter(
        (r) => (!scope || r.scopeRef.startsWith(scope)) && (!scopeRef || r.scopeRef === scopeRef)
      ),
    listRuns: ({ scopeRef, generation }: { scopeRef: string; generation: number }) =>
      runs.filter((r) => r['scopeRef'] === scopeRef && r['generation'] === generation),
    locateScope: (scopeRef: string) => ({
      authority: scopeRef.includes(':project:remote:')
        ? { state: 'bound', isLocal: false }
        : { state: 'bound', isLocal: true },
      declared: {},
      localNodeId: 'max3',
    }),
    listSessions: ({ scopeRef }: { scopeRef?: string } = {}) =>
      [...new Set(sessions.map((s) => s.scopeRef))]
        .filter((scope) => !scopeRef || scope === scopeRef)
        .map((scope) => latest(scope)),
    listSessionsPage: () => ({
      items: [...new Set(sessions.map((s) => s.scopeRef))].map((scope) => {
        const s = latest(scope) as Session
        return { ...s, effectiveStatus: live(s) ? 'active' : 'inactive' }
      }),
      nextCursor: undefined,
    }),
    getSessionByContinuity: ({ scopeRef, laneRef }: { scopeRef: string; laneRef: string }) => {
      const s = latest(scopeRef)
      if (!s) throw hrcError('unknown_session')
      return {
        disposition: s.disposition ?? 'active',
        generation: {
          hostSessionId: s.hostSessionId,
          generation: s.generation,
          createdAt: '2026-11-30T11:00:00.000Z',
        },
        continuity: { laneRef },
        identity: { agentId: scopeRef.split(':')[1] },
        facts: { lastActivityAt: '2026-11-30T11:30:00.000Z' },
      }
    },
    getSessionAttention: ({ scopeRef }: { scopeRef: string }) => ({
      attention: null,
      hostSessionId: latest(scopeRef)?.hostSessionId,
    }),
    getSessionWork: (scopeRef: string) =>
      structuredClone(work.get(scopeRef) ?? { work: { kind: 'none' }, workEtag: 1 }),
    putSessionWork: ({ scopeRef, work: value, ifMatch }: Row & { scopeRef: string }) => {
      const current = work.get(scopeRef) ?? { work: { kind: 'none' }, workEtag: 1 }
      if (ifMatch !== current.workEtag) throw hrcError('stale_context')
      work.set(scopeRef, { work: value as Row, workEtag: current.workEtag + 1 })
      return { workEtag: current.workEtag + 1 }
    },
    listSessionAnnotations: ({ scopeRef }: { scopeRef: string }) => ({
      annotations: annotations.filter((a) => a['scopeRef'] === scopeRef),
    }),
    resolveRuntimeIntent: () => ({ intent: { harness: 'fake' } }),
    ensureTarget: ({ sessionRef }: { sessionRef: string }) => {
      const scopeRef = sessionRef.replace(/\/lane:main$/, '')
      const s = latest(scopeRef) ?? session({ scopeRef })
      return { activeHostSessionId: s.hostSessionId, generation: s.generation }
    },
    invoke: ({ target, idempotencyKey }: { target: string; idempotencyKey: string }) => {
      const prior = runs.find((r) => r['dispatchIdempotencyKey'] === idempotencyKey)
      if (prior) return { admission: 'admitted', runId: prior['runId'], status: 'accepted' }
      const s =
        sessions.find((row) => row.hostSessionId === target) ??
        latest(target.replace(/\/lane:main$/, ''))
      if (!s) throw hrcError('unknown_session')
      const rt = live(s) ?? runtime(s, 'busy')
      const runId = next('run')
      runs.push({
        runId,
        scopeRef: s.scopeRef,
        laneRef: s.laneRef,
        generation: s.generation,
        hostSessionId: s.hostSessionId,
        runtimeId: rt.runtimeId,
        dispatchIdempotencyKey: idempotencyKey,
      })
      return { admission: 'admitted', runId, runtimeId: rt.runtimeId, status: 'started' }
    },
    resumeContinuation: ({ sessionRef }: { sessionRef: string }) => {
      const scopeRef = sessionRef.replace(/\/lane:main$/, '')
      const prior = latest(scopeRef)
      if (!prior?.continuation) throw hrcError('no_resumable_continuation')
      if (live(prior)) throw hrcError('resume_runtime_live')
      const successor = session({
        scopeRef,
        generation: prior.generation + 1,
        priorHostSessionId: prior.hostSessionId,
        continuation: prior.continuation,
      })
      return { ...successor, session: successor }
    },
    startRuntime: ({ hostSessionId }: { hostSessionId: string }) => {
      const s = sessions.find((row) => row.hostSessionId === hostSessionId)
      if (!s) throw hrcError('unknown_host_session')
      const rt = runtime(s)
      return { runtimeId: rt.runtimeId, status: rt.status, hostSessionId }
    },
    terminate: (runtimeId: string) => {
      const rt = runtimes.find((r) => r.runtimeId === runtimeId)
      if (rt) rt.status = 'terminated'
      return { ok: true }
    },
    steer: ({ target }: { target: string }) => {
      const s = latest(target.replace(/\/lane:main$/, '')) as Session
      return {
        runId: next('run'),
        runtimeId: live(s)?.runtimeId,
        hostSessionId: s.hostSessionId,
        generation: s.generation,
        status: 'accepted',
      }
    },
  }

  function errorShape(error: unknown) {
    if (error instanceof WorkRpcError) return { error: 'WorkRpcError', code: error.domainCode }
    if (error instanceof HrcDomainError) return { error: 'HrcDomainError', code: error.code }
    return { error: (error as Error).name, message: (error as Error).message }
  }
  /** Record each call as `path(args) -> ok|error`; unknown list reads answer empty pages. */
  function recorded(target: Row, path: string): unknown {
    return new Proxy(target, {
      get(object, key) {
        if (typeof key !== 'string' || key === 'then') return undefined
        const name = path ? `${path}.${key}` : key
        const value = object[key]
        if (value && typeof value === 'object') return recorded(value as Row, name)
        if (typeof value !== 'function') {
          if (path.startsWith('wrkq') && /list/i.test(key))
            return (args: unknown) => {
              calls.push(`${name}(${JSON.stringify(args)}) -> empty`)
              return Promise.resolve({ items: [], nextCursor: undefined })
            }
          if (path.startsWith('wrkq') && !(key in object))
            return (args: unknown) => {
              calls.push(`${name}(${JSON.stringify(args)}) -> unfaked`)
              return Promise.reject(wrkqError('WRKQ_NOT_FOUND', name))
            }
          return value
        }
        return (...args: unknown[]) => {
          const head = `${name}(${JSON.stringify(args)})`
          try {
            const result = (value as (...a: unknown[]) => unknown)(...args)
            calls.push(`${head} -> ok`)
            return Promise.resolve(result)
          } catch (error) {
            calls.push(`${head} -> ${JSON.stringify(errorShape(error))}`)
            return Promise.reject(error)
          }
        }
      },
    })
  }

  const interfaceStore = openInterfaceStore({ dbPath: ':memory:' })
  const workClient = recorded(
    {
      wrkq,
      // Generic RPC door used by the workspace and exchange ledgers: list reads answer empty pages.
      call: (method: string) => {
        if (/list/i.test(method)) return { items: [], nextCursor: undefined }
        throw wrkqError('WRKQ_NOT_FOUND', method)
      },
    },
    ''
  )
  const deps = {
    adminStore: {
      projects: {
        get: (slug: string) => (slug === 'acp' ? { displayName: 'ACP admin' } : undefined),
      },
      agents: {
        get: (id: string) => (id === 'cody' ? { displayName: 'Cody', profile: 'p' } : undefined),
      },
    },
    hrcClient: recorded(hrc as unknown as Row, 'hrc'),
    workClientForPrincipal: async () => workClient,
    agentInspectionAuthority: {
      catalogAgentInspection: async (input: Row) => {
        calls.push(`agents.catalog(${JSON.stringify(input)}) -> ok`)
        const row = (agentId: string, extra: Row = {}) => ({
          agentId,
          displayName: agentId,
          role: null,
          sourceAvailability: { profile: true, soul: true, contextTemplate: true },
          diagnostics: [],
          warningCount: 0,
          errorCount: 0,
          threadCapable: true,
          ...extra,
        })
        return {
          projectId: (input['projectId'] as string | undefined) ?? null,
          agents: [
            row('cody'),
            row('mable'),
            row('broken', { errorCount: 1 }),
            row('nope', { threadCapable: false }),
          ],
          contexts: {},
        }
      },
    },
    interfaceStore,
    c2: { vestaSeat: 'agent:vesta:project:c2:task:primary', literalInputTimeoutMs: 1000 },
  } as unknown as ResolvedAcpServerDeps

  return {
    thread,
    session,
    runtime,
    latest,
    ext,
    work,
    creates,
    annotations,
    calls,
    deps,
    service: () => createThreads(deps),
    putExt(task: string, id: string, body: Row) {
      ext.set(`${task}|${id}`, { body, etag: 1 })
    },
    bind(scopeRef: string, workstreamId: string) {
      work.set(scopeRef, { work: { kind: 'workstream', workstreamId }, workEtag: 1 })
    },
    run: async (label: string, operation: () => Promise<unknown>) => {
      const before = calls.length
      let result: unknown
      try {
        result = { ok: await operation() }
      } catch (error) {
        result = { threw: errorShape(error) }
      }
      return { label, result, calls: calls.slice(before).sort() }
    },
    state: () => ({
      tasks: Object.fromEntries(tasks),
      ext: Object.fromEntries(ext),
      rooms,
      sessions,
      runtimes,
      runs,
      work: Object.fromEntries(work),
    }),
  }
}

/** Compare against the committed golden; `UPDATE_GOLDEN=1` rewrites it. */
export function golden(file: string, value: unknown): { expected: unknown; actual: unknown } {
  const actual = JSON.parse(JSON.stringify(value))
  if (process.env['UPDATE_GOLDEN'] === '1')
    writeFileSync(file, `${JSON.stringify(actual, null, 2)}\n`)
  return { expected: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null, actual }
}

export const OWN = (id: string) => `agent:cody:project:acp:task:${id}`
export const MABLE = 'agent:mable:project:acp:task:primary'
export const CODY = 'agent:cody:project:acp:task:primary'

/** The shared starting world: one thread per seat shape the service distinguishes. */
export function seededWorld() {
  const w = createWorld()
  w.thread({ id: 'T-00010', kind: 'task', state: 'in_progress', title: 'Covered task' })
  // W-00001: own seat, running, with a ready-to-complete ask and covered tasks.
  w.thread({
    id: 'W-00001',
    title: 'Running own seat',
    description: 'note one',
    covers: { container: 'P-00001', tasks: ['T-00010', 'T-99999'] },
  })
  w.putExt('W-00001', 'seat', { scopeRef: OWN('W-00001') })
  w.runtime(w.session({ scopeRef: OWN('W-00001'), continuation: { k: 1 } }))
  w.bind(OWN('W-00001'), 'W-00001')
  w.annotations.push({
    scopeRef: OWN('W-00001'),
    laneRef: 'main',
    subject: 'seat',
    ns: 'hrc',
    kind: 'asks',
    id: 'open',
    body: {
      questions: [
        {
          id: 'ready-to-complete',
          ask: 'Complete?',
          options: [{ label: 'Yes' }],
          problem: 'Draft outcome',
          task: 'W-00001',
        },
      ],
    },
  })
  // W-00002: bookmarked by Mable's standing seat.
  w.thread({ id: 'W-00002', title: 'Bookmarked', covers: { container: 'P-00001' } })
  w.runtime(w.session({ scopeRef: MABLE }))
  w.bind(MABLE, 'W-00002')
  // W-00003: own seat that ran before; resumable continuation, no runtime.
  w.thread({ id: 'W-00003', title: 'Parked own seat', covers: { container: 'P-00001' } })
  w.putExt('W-00003', 'seat', { scopeRef: OWN('W-00003') })
  w.session({ scopeRef: OWN('W-00003'), continuation: { k: 3 } })
  // W-00004: own seat that never ran.
  w.thread({
    id: 'W-00004',
    title: 'Unstarted own seat',
    description: 'start me',
    covers: { container: 'P-00001' },
  })
  w.putExt('W-00004', 'seat', { scopeRef: OWN('W-00004') })
  // W-00005: completed recently, own seat with continuation.
  w.thread({
    id: 'W-00005',
    title: 'Completed own seat',
    state: 'completed',
    completedAt: '2026-11-30T09:00:00.000Z',
    outcome: 'done',
    covers: { container: 'P-00001' },
  })
  w.putExt('W-00005', 'seat', { scopeRef: OWN('W-00005') })
  w.session({ scopeRef: OWN('W-00005'), continuation: { k: 5 } })
  // W-00006: open fixture, hidden by default.
  w.thread({ id: 'W-00006', title: 'Fixture', labels: ['acp-thread-fixture'] })
  w.putExt('W-00006', 'fixture', { v: 1, purpose: 'probe', by: 'agent:lance' })
  // W-00007: completed outside the list window.
  w.thread({
    id: 'W-00007',
    title: 'Old completed',
    state: 'completed',
    completedAt: '2026-10-01T09:00:00.000Z',
  })
  // W-00008: open, unbound; Cody's standing seat is free to bookmark it.
  w.thread({ id: 'W-00008', title: 'Unbound', covers: { container: 'P-00001' } })
  w.runtime(w.session({ scopeRef: CODY }))
  // W-00009: open, own C2 Vesta seat from a mobile create (coverage from owner).
  w.thread({ id: 'W-00009', title: 'Mobile thread', description: 'mobile note' })
  w.putExt('W-00009', 'seat', {
    scopeRef: 'agent:vesta:project:c2:task:W-00009',
    mobileInitial: true,
    coverageFromOwner: true,
  })
  return w
}
