import { createInMemoryAdminStore } from 'acp-admin-store'
import type { Actor } from 'acp-core'
import type { AcpServerDeps } from '../../src/deps.js'
import { withWiredServer } from './wired-server.js'

const ACTOR: Actor = { kind: 'system', id: 'test' }

export function makeDeps() {
  const adminStore = createInMemoryAdminStore()
  const deps = { adminStore, defaultActor: ACTOR }
  return { adminStore, deps }
}

export function jsonRequest(method: string, path: string, body: unknown): Request {
  return new Request(`http://acp.local${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

export async function call(
  request: Request,
  deps: Pick<AcpServerDeps, 'adminStore' | 'defaultActor'>
): Promise<Response> {
  return withWiredServer((fixture) => fixture.handler(request), deps)
}
