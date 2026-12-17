import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type InterfaceStore, openInterfaceStore } from 'acp-interface-store'
import { type AcpStateStore, openAcpStateStore } from 'acp-state-store'

import { type CoordinationStore, openCoordinationStore } from 'coordination-substrate'

import { WRKQ_TEST_SEED } from '../../../acp-core/test/fixtures/wrkq-test-seed.js'
import {
  type AcpServer,
  type AcpServerDeps,
  type CommitWaker,
  InMemoryInputAttemptStore,
  InMemoryRunStore,
  createAcpServer,
} from '../../src/index.js'

type RequestOptions = {
  method: string
  path: string
  body?: unknown
  headers?: HeadersInit | undefined
  /** Socket peer to present to peer-gated routes; omitted means "unobservable". */
  peer?: { address: string; family?: string | undefined; port?: number | undefined } | undefined
}

export type WiredServerFixture = {
  /** The router itself, for tests that mount it on a real listener. */
  server: AcpServer
  deps: AcpServerDeps
  handler(request: Request): Promise<Response>
  request(options: RequestOptions): Promise<Response>
  json<T>(response: Response): Promise<T>
  coordStore: CoordinationStore
  interfaceStore: InterfaceStore
  stateStore: AcpStateStore
  runStore: InMemoryRunStore
  inputAttemptStore: InMemoryInputAttemptStore
  seed: typeof WRKQ_TEST_SEED
}

export async function withWiredServer<T>(
  run: (fixture: WiredServerFixture) => Promise<T> | T,
  overrides: Partial<Omit<AcpServerDeps, 'coordStore'>> = {}
): Promise<T> {
  const coordDirectory = mkdtempSync(join(tmpdir(), 'acp-server-'))
  const coordDbPath = join(coordDirectory, 'coordination.db')
  const interfaceDbPath = join(coordDirectory, 'acp-interface.db')
  const stateDbPath = join(coordDirectory, 'acp-state.db')
  const coordStore = openCoordinationStore(coordDbPath)
  const interfaceStore = openInterfaceStore({ dbPath: interfaceDbPath })
  const stateStore = openAcpStateStore({ dbPath: stateDbPath })
  const runStore = new InMemoryRunStore()
  const inputAttemptStore = new InMemoryInputAttemptStore()
  const deps: AcpServerDeps = {
    coordStore,
    interfaceStore,
    stateStore,
    runStore,
    inputAttemptStore,
    ...overrides,
  }
  const server = createAcpServer(deps)

  const fixture: WiredServerFixture = {
    server,
    deps,
    handler: server.handler,
    async request(options: RequestOptions): Promise<Response> {
      const headers = new Headers(options.headers)
      if (options.body !== undefined && !headers.has('content-type')) {
        headers.set('content-type', 'application/json')
      }

      return server.handler(
        new Request(`http://acp.test${options.path}`, {
          method: options.method,
          headers,
          ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        }),
        options.peer !== undefined ? { peer: options.peer } : undefined
      )
    },
    async json<T>(response: Response): Promise<T> {
      return (await response.json()) as T
    },
    coordStore,
    interfaceStore,
    stateStore,
    runStore,
    inputAttemptStore,
    seed: WRKQ_TEST_SEED,
  }

  try {
    return await run(fixture)
  } finally {
    await server.close?.()
    stateStore.close()
    coordStore.close()
    interfaceStore.close()
    rmSync(coordDirectory, { recursive: true, force: true })
  }
}

/** Timeline tests with no changing wrkq source still exercise cancellation. */
export const quietCommitWaker: CommitWaker = {
  token: async () => 0,
  wait: async (_since, options) => {
    if (options?.signal?.aborted) return
    await new Promise<void>((resolve) => {
      options?.signal?.addEventListener('abort', () => resolve(), { once: true })
    })
  },
}
