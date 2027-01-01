/**
 * Ephemeral ACP for the card wire (card contract §12): the real router and listener on a
 * Bun.serve TCP port, and a kernel socket that answers with the real c2 module's recorded
 * answers. Nothing here touches a real seat or a human card.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { createAcpListenerHandlers } from '../../src/acp-listener.js'
import type { WireEntry, WireItem } from '../../src/c2/card-wire.js'
import type { AcpC2Config } from '../../src/c2/config.js'
import { type AcpHrcClient, type AcpServerDeps, resolveAcpServerDeps } from '../../src/deps.js'
import type { MobileAuthStore } from '../../src/mobile-auth/store.js'
import type { CardResult } from '../../src/seat-restart-client.js'

import { type WiredServerFixture, withWiredServer } from '../fixtures/wired-server.js'
import { type FakeKernel, startFakeKernel } from './fake-kernel.js'

/** The recorded seat, which holds one open question, `ship`. */
export const SEAT = 'agent:vesta:project:c2:task:demo'
export const SEAT_REF = `${SEAT}/lane:main`

type JsonAnswer<T> = { status: number; body: T }
export type C2Acp = {
  base: string
  kernel: FakeKernel
  wired: WiredServerFixture
  roots: { artifacts: string; outside: string }
  htmlPath: string
  get(path: string): Promise<Response>
  getJson<T = Record<string, unknown>>(path: string): Promise<JsonAnswer<T>>
  postJson<T = Record<string, unknown>>(path: string, body: unknown): Promise<JsonAnswer<T>>
}
type C2AcpOptions = {
  config?: Partial<AcpC2Config>
  mobileAuthStore?: MobileAuthStore
  /** Act on the kernel before ACP's first read. */
  beforeBoot?: (kernel: FakeKernel) => void
}

/** Point the question's explanation at another file. */
export function repoint(kernel: FakeKernel, path: string): void {
  kernel.change((view) => {
    for (const holder of [...view.entries.flatMap((entry) => entry.rows), ...view.feed])
      if (holder.detailRef) holder.detailRef = path
  })
}

export async function withC2Acp<T>(
  run: (acp: C2Acp) => Promise<T> | T,
  options: C2AcpOptions = {}
): Promise<T> {
  const tmp = realpathSync(mkdtempSync('/tmp/c2acp-'))
  const roots = { artifacts: join(tmp, 'artifacts'), outside: join(tmp, 'outside') }
  for (const dir of Object.values(roots)) mkdirSync(dir)
  const htmlPath = join(roots.artifacts, 'explain.html')
  writeFileSync(htmlPath, '<!doctype html><title>why</title><p>Because it is disposable.</p>')

  const kernel = await startFakeKernel()
  repoint(kernel, htmlPath)
  options.beforeBoot?.(kernel)
  const ambientKernel = process.env['PRAESIDIUM_KERNEL_SOCKET']
  process.env['PRAESIDIUM_KERNEL_SOCKET'] = kernel.socketPath
  // After an action the card service asks HRC only how far its ledger has come.
  const hrcClient = { tailEvents: async () => ({ headHrcSeq: 0 }) } as unknown as AcpHrcClient
  const overrides: Partial<AcpServerDeps> = {
    hrcClient,
    c2: { artifactRoots: [roots.artifacts], pollMs: 50, ...options.config },
    ...(options.mobileAuthStore && { mobileAuthStore: options.mobileAuthStore }),
  }
  try {
    return await withWiredServer(async (wired) => {
      const handlers = createAcpListenerHandlers({
        acpServer: wired.server,
        deps: resolveAcpServerDeps(wired.deps),
        handleCapRpc: async () => Response.json({ jsonrpc: '2.0', id: 1, result: {} }),
      })
      const listener = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (request, server) => handlers.fetch(request, server),
        websocket: handlers.websocket as never,
      })
      const base = `http://127.0.0.1:${listener.port}`
      const json = async <T>(response: Response) => ({
        status: response.status,
        body: (await response.json()) as T,
      })
      try {
        return await run({
          base,
          kernel,
          wired,
          roots,
          htmlPath,
          get: (path) => fetch(`${base}${path}`),
          getJson: async (path) => json(await fetch(`${base}${path}`)),
          postJson: async (path, body) =>
            json(
              await fetch(`${base}${path}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: typeof body === 'string' ? body : JSON.stringify(body),
              })
            ),
        })
      } finally {
        listener.stop(true)
      }
    }, overrides)
  } finally {
    kernel.stop()
    if (ambientKernel === undefined) Reflect.deleteProperty(process.env, 'PRAESIDIUM_KERNEL_SOCKET')
    else process.env['PRAESIDIUM_KERNEL_SOCKET'] = ambientKernel
    rmSync(tmp, { recursive: true, force: true })
  }
}

export type Snapshot = {
  ok: true
  wire: number
  revision: string
  asOf: string
  home: { node: string; reachable: boolean; ageMs: number; stale: boolean }
  vesta: { online: boolean; sessionRef?: string; generation?: number }
  entries: WireEntry[]
  feed: WireItem[]
  counts: { openRows: number; openEntries: number; waiting: number }
  capabilities: { actions: string[]; artifacts: boolean; longPoll: boolean }
}
export type ActionResponse = CardResult

export const SNAPSHOT = '/v1/mobile/c2/v2/snapshot'
export const ACTIONS = '/v1/mobile/c2/v2/actions'

export async function snapshotEntry(acp: C2Acp): Promise<{ snapshot: Snapshot; entry: WireEntry }> {
  const { status, body } = await acp.getJson<Snapshot>(SNAPSHOT)
  const entry = body.entries?.[0]
  if (status !== 200 || !entry) throw new Error(`${SNAPSHOT}: ${status} ${JSON.stringify(body)}`)
  return { snapshot: body, entry }
}

/** The recommended answer to the recorded question. */
export function answerRequest(entry: WireEntry) {
  return {
    requestId: crypto.randomUUID() as string,
    key: entry.key,
    expectUpdatedAt: entry.expectUpdatedAt,
    actionId: 'answers',
    kind: 'answer',
    text: '1. Ship the disposable fixture? — Ship.',
    answers: [{ id: 'ship', option: 'Ship' }],
    recommended: true,
    edited: false,
  }
}

export function reconcilePath(requestId: string, sessionRef: string): string {
  return `${ACTIONS}/${encodeURIComponent(requestId)}?${new URLSearchParams({ sessionRef })}`
}

/** Change the question's words, as its seat does. */
export function reask(kernel: FakeKernel, ask: string): void {
  kernel.change((view) => {
    for (const row of view.entries.flatMap((entry) => entry.rows)) row.ask = ask
  })
}
