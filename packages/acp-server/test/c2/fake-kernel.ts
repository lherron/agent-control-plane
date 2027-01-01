/**
 * A kernel socket for ACP tests: `c2.view` and `c2.threads` as the c2 module answers
 * them, and the row subscriptions. Cards are projected with c2-core from the fake HRC's
 * rows. The module's own agreement with c2-core was proven on live records in T-16887.
 */
import { randomUUID } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import { type Server, type Socket, createServer } from 'node:net'

import { type Input, PRODUCTION_VESTA, project, toWire } from '@praesidium/c2-core'
import { HrcClient } from 'hrc-sdk'

import { createC2HrcHost } from '../../src/c2/hrc-adapter.js'
import type { FakeHrc } from './fake-hrc.js'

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

  let viewReads = 0
  async function answer(op: string, args: { ids?: string[] }) {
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
    stop() {
      offDirty()
      host.close()
      for (const socket of open) socket.destroy()
      server.close()
      try {
        unlinkSync(socketPath)
      } catch {}
    },
  }
}
