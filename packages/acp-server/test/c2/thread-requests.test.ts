/**
 * How ACP follows one request of the kernel's threads module. A lost reply repeats the same
 * call, and only a request that surely never arrived is called unavailable.
 */
import { afterEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { type Server, createServer } from 'node:net'

import { ThreadOwnerError, ThreadRequestError } from '../../src/c2/thread-records.js'
import {
  ThreadOutcomeUnknown,
  ThreadsUnavailable,
  threadRequest,
} from '../../src/c2/thread-requests.js'

type Reply = { result: object } | { code: string; details?: object } | 'lost'
const running: Reply = { result: { status: 'running' } }
const done: Reply = { result: { status: 'finished', result: { ok: true } } }
const failed = (error: object): Reply => ({ result: { status: 'finished', error } })

const live = process.env['PRAESIDIUM_KERNEL_SOCKET']
let server: Server | undefined
afterEach(() => {
  server?.close()
  if (live === undefined) Reflect.deleteProperty(process.env, 'PRAESIDIUM_KERNEL_SOCKET')
  else process.env['PRAESIDIUM_KERNEL_SOCKET'] = live
})

/** A kernel that gives these replies in turn and repeats the last one. */
async function kernel(...replies: Reply[]) {
  const path = `/tmp/tr-${randomUUID().slice(0, 8)}.sock`
  process.env['PRAESIDIUM_KERNEL_SOCKET'] = path
  const asked: string[] = []
  server = createServer((socket) => {
    socket.on('data', (line) => {
      asked.push(JSON.parse(String(line)).op)
      const reply = (replies.length > 1 ? replies.shift() : replies[0]) as Reply
      if (reply === 'lost') return void socket.destroy()
      const body =
        'code' in reply
          ? { ok: false, error: { code: reply.code, message: reply.code, details: reply.details } }
          : { ok: true, result: { requestId: 'r', ...reply.result } }
      socket.end(`${JSON.stringify(body)}\n`)
    })
  })
  await new Promise<void>((resolve) => server?.listen(path, resolve))
  return asked
}
const ask = (ms = 2_000) =>
  threadRequest('open', { requestId: 'r', thread: 'W-1', which: 'own' }, Date.now() + ms)
const caught = (ms?: number) => ask(ms).catch((error: unknown) => error)

test('a running request is polled to its result', async () => {
  const asked = await kernel(running, running, done)
  expect(await ask()).toEqual({ ok: true })
  expect(asked).toEqual(['threads.open', 'threads.result', 'threads.result'])
})

test('a lost reply and a restarting module repeat the same call', async () => {
  const asked = await kernel('lost', { code: 'program_unavailable' }, running, 'lost', done)
  expect(await ask()).toEqual({ ok: true })
  expect(asked).toEqual([
    'threads.open',
    'threads.open',
    'threads.open',
    'threads.result',
    'threads.result',
  ])
})

test('a request the module lost is sent again', async () => {
  const asked = await kernel('lost', running, { result: { status: 'unknown' } }, done)
  expect(await ask()).toEqual({ ok: true })
  expect(asked.at(-1)).toBe('threads.open')
})

test('a request that never arrived is unavailable', async () => {
  process.env['PRAESIDIUM_KERNEL_SOCKET'] = `/tmp/tr-none-${randomUUID()}.sock`
  expect(await caught()).toBeInstanceOf(ThreadsUnavailable)
  const asked = await kernel({ code: 'unavailable' })
  expect(await caught()).toBeInstanceOf(ThreadsUnavailable)
  expect(asked).toHaveLength(1)
  server?.close()
  await kernel({ code: 'program_unavailable' })
  expect(await caught(300)).toBeInstanceOf(ThreadsUnavailable)
})

test('a request that may have arrived is unknown, also once the kernel is gone', async () => {
  await kernel(running)
  expect(await caught(300)).toBeInstanceOf(ThreadOutcomeUnknown)
  server?.close()
  await kernel('lost')
  const answer = caught(600)
  await Bun.sleep(150)
  server?.close()
  rmSync(process.env['PRAESIDIUM_KERNEL_SOCKET'] as string, { force: true })
  expect(await answer).toBeInstanceOf(ThreadOutcomeUnknown)
  server = undefined
  // The module died with the call in its hands.
  await kernel({ code: 'program_unavailable', details: { effect: 'unknown' } })
  expect(await caught(300)).toBeInstanceOf(ThreadOutcomeUnknown)
  server?.close()
  await kernel(failed({ kind: 'unknown', reason: 'busy', status: 503 }))
  expect(await caught()).toBeInstanceOf(ThreadOutcomeUnknown)
})

test('refusals keep their reason and status', async () => {
  await kernel(failed({ kind: 'request', reason: 'thread_not_found', status: 404 }))
  expect(await caught()).toEqual(new ThreadRequestError('thread_not_found', 404))
  expect(((await caught()) as ThreadRequestError).status).toBe(404)
  server?.close()
  await kernel(failed({ kind: 'owner', reason: 'WRKQ_NOT_FOUND', status: 400 }))
  expect(await caught()).toEqual(new ThreadOwnerError('WRKQ_NOT_FOUND'))
  server?.close()
  await kernel({ code: 'request_id_conflict' })
  expect(((await caught()) as ThreadRequestError).status).toBe(409)
})
