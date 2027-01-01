/**
 * A kernel socket for ACP tests that answers with what the real c2 module said. The
 * recording is golden/c2-module.json: one seat with one open question, its closed items,
 * and a run of actions, taken from an isolated kernel (T-18442 capture.py).
 */
import { randomUUID } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import { type Server, type Socket, createServer } from 'node:net'

import type { ModuleView } from '../../src/c2/card-wire.js'
import golden from './golden/c2-module.json'

type Phase = 'check' | 'act' | 'receipt'
type Args = {
  ids?: string[]
  request?: { requestId: string; key: { sessionRef: string } }
  opened?: Record<string, unknown>
  requestId?: string
  phase?: Phase
}
/** What a test makes the kernel answer in the module's place. `drop` loses the reply. */
type FakeReply = { result: unknown } | { error: { code: string; message: string } } | { drop: true }
/** The module's finished answers, by what had happened. */
export type Recorded = 'allowed' | 'openSeatFirst' | 'sent' | 'checkedAgain' | 'notOpen' | 'opened'
export type RecordedAnswer = Recorded | 'mismatch' | 'receipt' | 'receiptMissing' | 'unknown'

/** One recorded answer, for another request. */
export const recorded = (name: RecordedAnswer, requestId: string) => {
  const answer = structuredClone(golden[name]) as {
    requestId: string
    status: string
    result: Record<string, unknown>
  }
  if (answer.result) answer.result['requestId'] = requestId
  return { ...answer, requestId }
}

/** The recorded view with every time in it moved, so that it was read just now. */
function viewNow(): ModuleView {
  const moved = Date.now() - Date.parse(golden.view.asOf)
  const text = JSON.stringify(golden.view).replace(
    /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g,
    (at) => new Date(Date.parse(at) + moved).toISOString()
  )
  return JSON.parse(text)
}

export type FakeKernel = Awaited<ReturnType<typeof startFakeKernel>>

export async function startFakeKernel() {
  const socketPath = `/tmp/fk-${randomUUID().slice(0, 8)}.sock`
  const view = viewNow()
  const followers = new Set<Socket>()
  const calls: { op: string; args: Args }[] = []
  const replies = new Map<string, FakeReply>()
  const acted = new Set<string>()
  const reads = { views: 0, delayMs: 0 }

  async function answer(op: string, { ids, request, requestId = '', phase }: Args) {
    if (op === 'c2.view') {
      reads.views += 1
      const seen = structuredClone(view)
      await Bun.sleep(reads.delayMs)
      return seen
    }
    if (op === 'c2.threads')
      return Object.fromEntries(
        (ids ?? []).map((id) => [id, { wire: 2, status: 'ready', entries: [], ready: null }])
      )
    if (op === 'c2.check' || op === 'c2.act' || op === 'c2.receipt') {
      const started = golden.started[op.slice('c2.'.length) as Phase]
      return { ...started, requestId: request?.requestId ?? requestId }
    }
    if (op !== 'c2.result') throw new Error(`no operation "${op}"`)
    if (phase === 'check')
      return recorded(acted.has(requestId) ? 'checkedAgain' : 'allowed', requestId)
    if (phase === 'receipt')
      return recorded(acted.has(requestId) ? 'receipt' : 'receiptMissing', requestId)
    const asked = calls.some(
      (call) => call.args.request?.requestId === requestId && call.op === 'c2.act'
    )
    if (asked) acted.add(requestId)
    return recorded(asked ? 'sent' : 'unknown', requestId)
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
        const result = { fence: { revision: view.revision }, rows: [] }
        socket.write(`${JSON.stringify({ id, ok: true, result })}\n`)
        return
      }
      if (op !== 'c2.view' && op !== 'c2.threads') calls.push({ op, args })
      const set = replies.get(op)
      if (set && 'drop' in set) return void socket.destroy()
      const reply = set ?? {
        result: await answer(op, args),
      }
      socket.write(`${JSON.stringify({ id, ok: 'result' in reply, ...reply })}\n`)
    })
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  return {
    socketPath,
    reads,
    /** Every card action call, in order. */
    calls,
    /** Change the module's view and commit it, as a changed record does. */
    change(edit: (view: ModuleView) => void) {
      edit(view)
      view.revision += 1
      const diff = { fence: { revision: view.revision }, upsert: [], remove: [] }
      for (const socket of followers) socket.write(`${JSON.stringify({ diff })}\n`)
    },
    /** Answer one operation this way from now on; undefined gives it back to the recording. */
    reply(op: string, reply: FakeReply | undefined) {
      if (reply) replies.set(op, reply)
      else replies.delete(op)
    },
    stop() {
      for (const socket of open) socket.destroy()
      server.close()
      try {
        unlinkSync(socketPath)
      } catch {}
    },
  }
}
