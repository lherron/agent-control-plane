import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SummonSeatRequest, SummonSeatResponse } from 'hrc-core'

import type { AcpHrcClient } from '../src/deps.js'
import { MobileImageInputStore } from '../src/mobile-image-input-store.js'
import type { SeatRestartCall } from '../src/seat-restart-client.js'
import { createMobileSessionHrcClient, summoned } from './fixtures/mobile-session-creation.js'
import { type WiredServerFixture, withWiredServer } from './fixtures/wired-server.js'

const HOST = 'hsid-mobile-new-session'
const SEAT = 'agent:mable:project:hrc-runtime:task:hrcdev/lane:main'
const PHOTO = Buffer.from('photo bytes')
const start = {
  agentId: 'mable',
  projectId: 'hrc-runtime',
  taskId: 'hrcdev',
  requestId: 'press-1',
  initialPrompt: 'look',
}

let dir: string
let store: MobileImageInputStore
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'start-photos-'))
  store = new MobileImageInputStore(dir)
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true })
})

function upload(): string {
  const digest = createHash('sha256').update(PHOTO).digest('hex')
  const result = store.upload('thread-create:press-1', 'key', 'image/png', digest, PHOTO)
  if (result.kind !== 'created') throw new Error(result.kind)
  return result.upload.uploadId
}

/** The rows a live HRC wrote for the two kinds of launch (T-18479, start-photos.py). */
const row = (hrcSeq: number, eventKind: string, fields: object) => ({
  hrcSeq,
  eventKind,
  ts: '2027-01-01T04:30:26.804Z',
  hostSessionId: HOST,
  scopeRef: SEAT.split('/lane:')[0],
  laneRef: 'main',
  generation: 3,
  runId: 'run-first',
  category: 'turn',
  replayed: false,
  ...fields,
})
const said = { message: { role: 'user', content: 'look\n\nImage 1: /x.png' } }
const claudeRows = [
  row(20, 'broker.submission.milestone', {
    payload: {},
    inputPresentation: {
      kind: 'startup',
      text: said.message.content,
      runId: 'run-first',
      carrierRunId: 'run-first',
      invocationId: 'inv',
      submissionId: 'sub',
      turnId: 'turn',
      proof: { eventKind: 'turn.started', seq: 1 },
    },
  }),
  row(21, 'turn.user_prompt', {
    payload: said,
    inputPresentation: { kind: 'startup_echo', runId: 'run-first', invocationId: 'inv' },
  }),
]
const plainRows = [
  row(19, 'broker.submission.milestone', { payload: {} }),
  row(21, 'turn.user_prompt', { payload: said }),
]

async function serve(
  run: (fixture: WiredServerFixture) => Promise<void>,
  options: {
    rows?: object[]
    reply?: (request: SummonSeatRequest, call: number) => SummonSeatResponse
    session?: () => Promise<unknown>
    seatRestartCall?: SeatRestartCall
  } = {}
): Promise<void> {
  const { client } = createMobileSessionHrcClient(options.reply)
  const hrcClient = {
    ...client,
    getSession: options.session ?? (async () => ({ hostSessionId: HOST, generation: 3 })),
    listRuntimes: async () => [],
    resolveSession: async () => ({ found: true }),
    tailEvents: async () => ({
      events: options.rows ?? claudeRows,
      truncated: false,
      inputPresentation: { version: 'v1', coverage: 'complete' },
    }),
  } as unknown as AcpHrcClient
  const { seatRestartCall } = options
  await withWiredServer(run, {
    hrcClient,
    mobileImageInputStore: store,
    ...(seatRestartCall === undefined ? {} : { seatRestartCall }),
  })
}

const press = ({ request }: WiredServerFixture, body: object) =>
  request({ method: 'POST', path: '/v1/mobile/sessions', body })
const list = async ({ request, json }: WiredServerFixture) =>
  (
    await json<{ inputs: unknown[] }>(
      await request({
        method: 'GET',
        path: `/v1/mobile/sessions/${HOST}/inputs?attachments=only`,
      })
    )
  ).inputs

test.each([
  ['the startup row of a Claude launch', claudeRows, 20],
  ['the prompt row of a launch without one', plainRows, 21],
])('lists a start with photos at %s, once, with its bytes', async (_where, rows, hrcSeq) => {
  const uploadId = upload()
  await serve(
    async (server) => {
      const body = { ...start, imageUploadIds: [uploadId] }
      expect((await press(server, body)).status).toBe(200)
      expect((await press(server, body)).status).toBe(200)
      expect(await list(server)).toEqual([
        {
          clientInputId: 'start:press-1',
          state: 'accepted',
          text: 'look',
          attachments: [{ uploadId, contentType: 'image/png', sizeBytes: PHOTO.length }],
          deliveredText: null,
          acceptedAt: expect.any(String),
          generation: 3,
          timelineIdentity: { runId: 'run-first', hrcSeq },
        },
      ])
      const read = (host: string) =>
        server.request({ method: 'GET', path: `/v1/mobile/sessions/${host}/uploads/${uploadId}` })
      expect(Buffer.from(await (await read(HOST)).arrayBuffer())).toEqual(PHOTO)
      expect((await read('hsid-other')).status).toBe(404)
    },
    // HRC can report the same delivery again after a lost answer.
    { rows, reply: (request) => summoned(request) }
  )
})

test('records nothing for an undelivered message or a start without photos', async () => {
  const imageUploadIds = [upload()]
  await serve(
    async (server) => {
      expect((await press(server, { ...start, imageUploadIds })).status).toBe(200)
      expect(await list(server)).toEqual([])
    },
    { reply: (request) => summoned(request, true) }
  )
  await serve(async (server) => {
    expect((await press(server, start)).status).toBe(200)
    expect(await list(server)).toEqual([])
  })
})

test('a start whose photos cannot be recorded still succeeds, with one warning', async () => {
  const imageUploadIds = [upload()]
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    await serve(
      async (server) => {
        const response = await press(server, { ...start, imageUploadIds })
        expect(response.status).toBe(200)
        expect(await server.json(response)).toMatchObject({ initialPrompt: { delivered: true } })
        expect(await list(server)).toEqual([])
      },
      {
        session: async () => {
          throw new Error('HRC is busy')
        },
      }
    )
    const lines = warn.mock.calls.filter(([line]) => String(line).includes('start_photos'))
    expect(lines).toHaveLength(1)
  } finally {
    warn.mockRestore()
  }
})

test('a force start with photos is listed too', async () => {
  const imageUploadIds = [upload()]
  await serve(
    async (server) => {
      const force = { mode: 'new_context' }
      expect((await press(server, { ...start, imageUploadIds, force })).status).toBe(200)
      expect(await list(server)).toMatchObject([
        {
          clientInputId: 'start:press-1',
          text: 'look',
          generation: 3,
          timelineIdentity: { runId: 'run-first', hrcSeq: 20 },
        },
      ])
    },
    {
      seatRestartCall: async () => ({
        outcome: 'restarted',
        scopeRef: SEAT.split('/lane:')[0] as string,
        sessionRef: SEAT,
        hostSessionId: HOST,
        generation: 3,
        launch: { status: 'started', runtimeId: 'rt' },
        firstTurn: { delivered: true, runId: 'run-first', submissionId: 'sub' },
      }),
    }
  )
})
