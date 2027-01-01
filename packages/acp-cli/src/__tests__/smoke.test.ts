import { describe, expect, test } from 'bun:test'
import type { WorkClient } from '@wrkq/client'

import { main } from '../cli.js'

type CliResult = {
  stdout: string
  stderr: string
  exitCode: number
}

type FetchExpectation = {
  status?: number | undefined
  body?: unknown
  assert(request: {
    url: string
    method: string
    headers: Headers
    body: unknown
  }): void
}

class CliExit extends Error {
  constructor(readonly code: number) {
    super(`CLI exited with code ${code}`)
  }
}

function captureChunk(chunk: string | ArrayBufferView | ArrayBuffer, target: string[]): void {
  if (typeof chunk === 'string') {
    target.push(chunk)
    return
  }

  const view = chunk as ArrayBufferView
  target.push(Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString('utf8'))
}

async function runCli(
  args: string[],
  options: {
    fetchImpl?: (input: Request | string | URL, init?: RequestInit) => Promise<Response>
    env?: NodeJS.ProcessEnv | undefined
    createWorkClient?: (() => Promise<WorkClient>) | undefined
  } = {}
): Promise<CliResult> {
  const stdout: string[] = []
  const stderr: string[] = []
  const originalStdoutWrite = process.stdout.write
  const originalStderrWrite = process.stderr.write
  const originalExit = process.exit

  process.stdout.write = ((chunk: string | ArrayBufferView | ArrayBuffer, ...rest: unknown[]) => {
    captureChunk(chunk, stdout)
    const callback = rest.find((value) => typeof value === 'function') as (() => void) | undefined
    callback?.()
    return true
  }) as typeof process.stdout.write

  process.stderr.write = ((chunk: string | ArrayBufferView | ArrayBuffer, ...rest: unknown[]) => {
    captureChunk(chunk, stderr)
    const callback = rest.find((value) => typeof value === 'function') as (() => void) | undefined
    callback?.()
    return true
  }) as typeof process.stderr.write

  process.exit = ((code?: number) => {
    throw new CliExit(code ?? 0)
  }) as typeof process.exit

  try {
    await main(args, {
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.createWorkClient !== undefined
        ? { createWorkClient: options.createWorkClient }
        : {}),
    })
    return { stdout: stdout.join(''), stderr: stderr.join(''), exitCode: 0 }
  } catch (error) {
    if (error instanceof CliExit) {
      return { stdout: stdout.join(''), stderr: stderr.join(''), exitCode: error.code }
    }
    throw error
  } finally {
    process.stdout.write = originalStdoutWrite
    process.stderr.write = originalStderrWrite
    process.exit = originalExit
  }
}

function createFetchQueue(expectations: FetchExpectation[]) {
  const calls: Array<{ url: string; method: string; headers: Headers; body: unknown }> = []

  return {
    calls,
    async fetchImpl(input: Request | string | URL, init?: RequestInit): Promise<Response> {
      const request = input instanceof Request ? input : new Request(input, init)
      const text = await request.text()
      const body =
        text.length === 0
          ? undefined
          : (() => {
              try {
                return JSON.parse(text) as unknown
              } catch {
                return text
              }
            })()

      const recorded = {
        url: request.url,
        method: request.method,
        headers: request.headers,
        body,
      }
      calls.push(recorded)

      const expectation = expectations.shift()
      if (expectation === undefined) {
        throw new Error(`unexpected fetch for ${request.method} ${request.url}`)
      }

      expectation.assert(recorded)
      return new Response(
        expectation.body === undefined ? null : JSON.stringify(expectation.body),
        {
          status: expectation.status ?? 200,
          headers: { 'content-type': 'application/json' },
        }
      )
    },
  }
}

describe('acp CLI smoke fixtures', () => {
  test('message broadcast sends one request per repeated recipient flag', async () => {
    const fetchQueue = createFetchQueue([
      {
        body: { messageId: 'msg-1' },
        assert(request) {
          expect(request.method).toBe('POST')
          expect(new URL(request.url).pathname).toBe('/v1/coordination/messages')
          expect(request.body).toMatchObject({
            projectId: 'agent-spaces',
            from: { kind: 'agent', agentId: 'smokey' },
            to: { kind: 'agent', agentId: 'larry' },
            body: 'ready',
          })
        },
      },
      {
        body: { messageId: 'msg-2' },
        assert(request) {
          expect(request.body).toMatchObject({
            to: { kind: 'agent', agentId: 'cody' },
            body: 'ready',
          })
        },
      },
    ])

    const result = await runCli(
      [
        'message',
        'broadcast',
        '--project',
        'agent-spaces',
        '--from-agent',
        'smokey',
        '--to-agent',
        'larry',
        '--to-agent',
        'cody',
        '--text',
        'ready',
        '--json',
      ],
      { fetchImpl: fetchQueue.fetchImpl }
    )

    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      results: [{ messageId: 'msg-1' }, { messageId: 'msg-2' }],
    })
    expect(fetchQueue.calls).toHaveLength(2)
  })

  test('send --scope-ref without a task POSTs /v1/inputs with the task:primary scope and the text', async () => {
    const fetchQueue = createFetchQueue([
      {
        body: {
          inputAttempt: { inputAttemptId: 'input-1' },
          run: { runId: 'run-1', status: 'queued' },
        },
        assert(request) {
          expect(request.method).toBe('POST')
          expect(new URL(request.url).pathname).toBe('/v1/inputs')
          expect(request.body).toMatchObject({
            sessionRef: { scopeRef: 'agent:larry:project:agent-spaces:task:primary' },
            content: 'Proceed',
          })
        },
      },
    ])

    const result = await runCli(
      ['send', '--scope-ref', 'agent:larry:project:agent-spaces', '--text', 'Proceed', '--json'],
      { fetchImpl: fetchQueue.fetchImpl }
    )

    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      inputAttempt: { inputAttemptId: 'input-1' },
      run: { runId: 'run-1' },
    })
  })

  test('send --intent contribute POSTs a contribute_to_active_run intent with the chosen fallback and semantics', async () => {
    const fetchQueue = createFetchQueue([
      {
        body: {
          inputAttempt: { inputAttemptId: 'input-1' },
          admission: { kind: 'accepted_in_flight' },
          inputApplication: { inputApplicationId: 'iap-1', status: 'accepted' },
          currentState: { applicationStatus: 'accepted' },
        },
        assert(request) {
          expect(request.method).toBe('POST')
          expect(new URL(request.url).pathname).toBe('/v1/inputs')
          expect(request.body).toMatchObject({
            sessionRef: { scopeRef: 'agent:larry:project:agent-spaces:task:primary' },
            content: 'Proceed',
            intent: {
              kind: 'contribute_to_active_run',
              fallback: 'pending_only',
              contributionSemantics: 'interrupt_and_continue',
            },
          })
        },
      },
    ])

    const result = await runCli(
      [
        'send',
        '--scope-ref',
        'agent:larry:project:agent-spaces',
        '--text',
        'Proceed',
        '--intent',
        'contribute',
        '--contribution-fallback',
        'pending_only',
        '--contribution-semantics',
        'interrupt_and_continue',
        '--json',
      ],
      { fetchImpl: fetchQueue.fetchImpl }
    )

    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      admission: { kind: 'accepted_in_flight' },
      inputApplication: { inputApplicationId: 'iap-1' },
    })
  })

  test.each([
    [
      'accepted contribution',
      {
        admission: { kind: 'accepted_in_flight' },
        inputApplication: { inputApplicationId: 'iap-accepted', status: 'accepted' },
        currentState: { applicationStatus: 'accepted' },
      },
      'Contribution accepted',
    ],
    [
      'pending contribution',
      {
        admission: { kind: 'admission_pending' },
        inputApplication: { inputApplicationId: 'iap-pending', status: 'pending' },
        currentState: { applicationStatus: 'pending' },
      },
      'Contribution pending',
    ],
    [
      'ambiguous contribution',
      {
        admission: { kind: 'admission_pending' },
        inputApplication: { inputApplicationId: 'iap-ambiguous', status: 'ambiguous' },
        currentState: { applicationStatus: 'ambiguous' },
      },
      'Contribution ambiguous',
    ],
    [
      'unsupported contribution queue fallback',
      {
        admission: { kind: 'queued_run' },
        inputApplication: { inputApplicationId: 'iap-fallback', status: 'failed' },
        currentState: {
          applicationStatus: 'failed',
          reason: 'contribution_unsupported_fallback_queued',
        },
      },
      'Unsupported contribution fallback queued',
    ],
    [
      'ordinary queued work',
      {
        admission: { kind: 'queued_run' },
        currentState: { queueStatus: 'queued' },
      },
      'Queued',
    ],
  ])('send table output labels %s without applied-only wording', async (_name, payload, label) => {
    const fetchQueue = createFetchQueue([
      {
        body: {
          inputAttempt: { inputAttemptId: 'input-label' },
          ...payload,
        },
        assert(request) {
          expect(request.method).toBe('POST')
          expect(new URL(request.url).pathname).toBe('/v1/inputs')
        },
      },
    ])

    const result = await runCli(
      ['send', '--scope-ref', 'agent:larry:project:agent-spaces', '--text', 'Proceed', '--table'],
      { fetchImpl: fetchQueue.fetchImpl }
    )

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain(label)
    expect(result.stdout).not.toMatch(/\bsteered\b/i)
    expect(result.stdout).not.toMatch(/\bapplied\b/i)
  })

  test('send without --text exits 2 naming --text and sends nothing', async () => {
    const fetchQueue = createFetchQueue([])
    const result = await runCli(
      ['send', '--scope-ref', 'agent:larry:project:agent-spaces', '--json'],
      { fetchImpl: fetchQueue.fetchImpl }
    )

    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain("required option '--text <text>' not specified")
    expect(fetchQueue.calls).toHaveLength(0)
  })

  test('unknown top-level command exits 2 naming the command', async () => {
    const result = await runCli(['does-not-exist'])

    expect(result.exitCode).toBe(2)
    expect(result.stderr).toContain("unknown command 'does-not-exist'")
  })
})
