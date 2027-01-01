/**
 * A kernel socket for ACP tests: the c2 module's reads, actions and row subscriptions, in
 * the shapes an isolated real kernel answered with (T-18501). Cards are projected, and
 * actions carried out, with c2-core over the fake HRC. The module's own agreement with
 * c2-core was proven in T-16887 and T-18443.
 */
import { randomUUID } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import { type Server, type Socket, createServer } from 'node:net'

import {
  type ActionRequest,
  Controller,
  type Input,
  PRODUCTION_VESTA,
  project,
  toWire,
} from '@praesidium/c2-core'
import { HrcClient } from 'hrc-sdk'

import { createC2HrcHost } from '../../src/c2/hrc-adapter.js'
import type { FakeHrc } from './fake-hrc.js'

type Args = {
  ids?: string[]
  request?: ActionRequest
  opened?: Record<string, unknown>
  requestId?: string
  sessionRef?: string
  phase?: string
}
/** What a test makes the kernel answer in the module's place. `drop` loses the reply. */
export type FakeReply =
  | { result: unknown }
  | { error: { code: string; message: string } }
  | { drop: true }

const ACTIONS = [
  'answer',
  'compose',
  'jump',
  'delegate',
  'rotate',
  'elucidate',
  'release',
  'delete',
  'snooze',
]

export type FakeKernel = Awaited<ReturnType<typeof startFakeKernel>>

export async function startFakeKernel(fake: FakeHrc, vestaSeat: string, node: string) {
  const socketPath = `/tmp/fk-${randomUUID().slice(0, 8)}.sock`
  let state = 'live'
  const host = createC2HrcHost({
    client: new HrcClient({ socketPath: fake.socketPath }),
    vestaSeat,
    principal: 'system:test-kernel',
    node,
    ownsUnscoped: vestaSeat === PRODUCTION_VESTA,
    literalInputTimeoutMs: 1_000,
    log(line) {
      if (line.startsWith('c2.follow.connected')) state = 'live'
      if (line.startsWith('c2.follow.down')) {
        state = 'stale'
        commit()
      }
    },
  })
  let revision = 1
  const followers = new Set<Socket>()
  function commit() {
    revision += 1
    const diff = { fence: { revision }, upsert: [feedRow()], remove: [] }
    for (const socket of followers) socket.write(`${JSON.stringify({ diff })}\n`)
  }
  const feedRow = () => ({
    payload: { name: `hrc@${node}`, cursor: { hrcSeq: fake.ledger.at(-1)?.hrcSeq ?? 0 } },
  })
  const offDirty = host.onDirty(commit)

  async function view() {
    const [seats, annotations] = await Promise.all([host.seats(), host.annotations()])
    const input: Input = { seats, annotations, vestaSeat, node }
    const paths = new Map<string, string>()
    const key = (sessionRef: string, rowId: string) => JSON.stringify([sessionRef, rowId])
    const projected = project(input, new Date().toISOString())
    const body = toWire(projected, (ref) => {
      paths.set(key(ref.sessionRef, ref.rowId), ref.path)
      return key(ref.sessionRef, ref.rowId)
    })
    /** The module names the path beside `detail`, never an artifact id inside it. */
    const withPath = <T extends { detail?: { status: string; artifact?: string | undefined } }>(
      row: T
    ) => {
      if (!row.detail) return row
      const { artifact, status } = row.detail
      return { ...row, detail: { status }, ...(artifact && { detailRef: paths.get(artifact) }) }
    }
    return {
      wire: 2,
      asOf: projected.asOf,
      capabilities: { actions: ACTIONS },
      ...body,
      entries: body.entries.map((entry) => ({ ...entry, rows: entry.rows.map(withPath) })),
      feed: body.feed.map((item) => withPath(item as Parameters<typeof withPath>[0])),
      home: { node, state, cursorAt: projected.asOf, stale: state !== 'live' },
      complete: true,
      revision,
      nextChangeAt: null,
    }
  }

  const controller = new Controller(host, {
    vestaSeat,
    principal: 'agent:c2',
    actor: 'agent:lance',
    classify: true,
    node,
  })
  const stopController = controller.start()
  const jobs = new Map<string, { request?: unknown; result?: Record<string, unknown> }>()
  /** The module starts the work and answers at once; `c2.result` reads it. */
  function start(
    phase: string,
    id: string,
    ref: string,
    work: () => Promise<object>,
    request?: unknown
  ) {
    const key = JSON.stringify([phase, id, ref])
    const old = jobs.get(key)
    const about = { phase, requestId: id }
    if (old && request && JSON.stringify(old.request) !== JSON.stringify(request)) {
      const result = { ok: false, outcome: 'request_mismatch', requestId: id, replayed: true }
      return { ...about, status: 'finished', result }
    }
    if (old && !old.result) return { ...about, status: 'running' }
    if (phase === 'act' && old?.result && old.result['outcome'] !== 'unknown_outcome')
      return { ...about, status: 'finished', result: { ...old.result, replayed: true } }
    const job: { request?: unknown; result?: Record<string, unknown> } = { request }
    jobs.set(key, job)
    void work().then((result) => {
      job.result = { ...result }
    })
    return { ...about, status: 'running' }
  }
  async function check(request: ActionRequest) {
    const { requestId } = request
    const saved = await controller.reconcile(requestId, request.key.sessionRef)
    return saved.reason === 'receipt_missing'
      ? {
          ok: true,
          outcome: 'allowed',
          requestId,
          replayed: false,
          allowed: true,
          openSeatFirst: false,
        }
      : saved
  }

  const calls: { op: string; args: Args }[] = []
  const replies = new Map<string, FakeReply>()
  let viewReads = 0
  async function answer(op: string, args: Args) {
    const { request, requestId = '', sessionRef = '', phase = '' } = args
    if (request && op === 'c2.check')
      return start(
        'check',
        request.requestId,
        request.key.sessionRef,
        () => check(request),
        request
      )
    if (request && op === 'c2.act')
      return start(
        'act',
        request.requestId,
        request.key.sessionRef,
        () => controller.act(request),
        request
      )
    if (op === 'c2.receipt')
      return start('receipt', requestId, sessionRef, () =>
        controller.reconcile(requestId, sessionRef)
      )
    if (op === 'c2.result') {
      const job = jobs.get(JSON.stringify([phase, requestId, sessionRef]))
      const status = !job ? 'unknown' : job.result ? 'finished' : 'running'
      return { phase, requestId, status, ...(job?.result && { result: job.result }) }
    }
    if (op === 'c2.view') {
      viewReads += 1
      return view()
    }
    if (op === 'c2.threads')
      return Object.fromEntries(
        (args.ids ?? []).map((id) => [
          id,
          { wire: 2, status: 'ready', entries: [], questions: 0, ready: null },
        ])
      )
    throw new Error(`no operation "${op}"`)
  }

  const open = new Set<Socket>()
  const server: Server = createServer((socket) => {
    open.add(socket)
    socket.on('error', () => undefined)
    socket.on('close', () => {
      open.delete(socket)
      followers.delete(socket)
    })
    socket.setEncoding('utf8')
    socket.on('data', async (line: string) => {
      const { id, op, args } = JSON.parse(line)
      if (op === 'query.subscribe') {
        followers.add(socket)
        const rows = args.type === 'feed' ? [feedRow()] : []
        socket.write(`${JSON.stringify({ id, ok: true, result: { fence: { revision }, rows } })}\n`)
        return
      }
      if (op !== 'c2.view' && op !== 'c2.threads') calls.push({ op, args })
      const set = replies.get(op)
      if (set && 'drop' in set) return void socket.destroy()
      if (set) {
        socket.write(`${JSON.stringify({ id, ok: 'result' in set, ...set })}\n`)
        return
      }
      const reply = await answer(op, args).then(
        (result) => ({ id, ok: true, result }),
        (error) => ({ id, ok: false, error: { code: 'unavailable', message: String(error) } })
      )
      socket.write(`${JSON.stringify(reply)}\n`)
    })
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  return {
    socketPath,
    viewReads: () => viewReads,
    /** Every card action call, in order. */
    calls,
    /** Answer one operation this way from now on; undefined gives it back to the module. */
    reply(op: string, reply: FakeReply | undefined) {
      if (reply) replies.set(op, reply)
      else replies.delete(op)
    },
    stop() {
      offDirty()
      stopController()
      host.close()
      for (const socket of open) socket.destroy()
      server.close()
      try {
        unlinkSync(socketPath)
      } catch {}
    },
  }
}
