import { describe, expect, test } from 'bun:test'

import { runRenderCommand } from '../../src/commands/render.js'
import { createFetchQueue } from '../cli-test-helpers.js'

describe('acp render — replay', () => {
  test('default mode (replay) reduces multi-event stream into rendered view', async () => {
    const events = [
      { hrcSeq: 1, eventKind: 'turn.start', text: 'Hello ' },
      { hrcSeq: 2, eventKind: 'turn.message', text: 'world' },
      { hrcSeq: 3, eventKind: 'turn.end' },
    ]
    const ndjson = `${events.map((e) => JSON.stringify(e)).join('\n\n')}\n`

    const queue = createFetchQueue([
      {
        text: ndjson,
        assert(request) {
          expect(new URL(request.url).pathname).toBe('/v1/sessions/hsid-render/events')
          expect(request.method).toBe('GET')
        },
      },
    ])

    const output = await runRenderCommand(['--session', 'hsid-render'], {
      fetchImpl: queue.fetchImpl,
    })

    expect(output.format).toBe('json')
    expect(output).toMatchObject({
      body: {
        sessionId: 'hsid-render',
        source: 'replay',
        frame: {
          kind: 'replay',
          text: 'Hello world',
          eventCount: 3,
          lastSeq: 3,
        },
      },
    })
  })

  test('replay mode extracts text from content.text field', async () => {
    const events = [
      { hrcSeq: 1, eventKind: 'turn.message', text: 'ignored', content: { text: 'from content' } },
    ]
    const ndjson = `${events.map((e) => JSON.stringify(e)).join('\n')}\n`

    const queue = createFetchQueue([
      {
        text: ndjson,
        assert(request) {
          expect(new URL(request.url).pathname).toBe('/v1/sessions/hsid-content/events')
        },
      },
    ])

    const output = await runRenderCommand(['--session', 'hsid-content'], {
      fetchImpl: queue.fetchImpl,
    })

    expect(output).toMatchObject({
      body: {
        source: 'replay',
        frame: { kind: 'replay', text: 'from content', eventCount: 1 },
      },
    })
  })

  test('replay mode with --table returns text format', async () => {
    const events = [{ hrcSeq: 1, eventKind: 'turn.message', text: 'table text' }]
    const ndjson = `${events.map((e) => JSON.stringify(e)).join('\n')}\n`

    const queue = createFetchQueue([
      {
        text: ndjson,
        assert(request) {
          expect(new URL(request.url).pathname).toBe('/v1/sessions/hsid-table/events')
        },
      },
    ])

    const output = await runRenderCommand(['--session', 'hsid-table', '--table'], {
      fetchImpl: queue.fetchImpl,
    })

    expect(output.format).toBe('text')
    if (output.format === 'text') {
      expect(output.text).toBe('table text')
    }
  })
})
