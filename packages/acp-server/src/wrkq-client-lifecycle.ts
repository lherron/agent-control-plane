import { type CreateClientOptions, type WorkClient, createClient } from '@wrkq/client'

import { WrkqCommitWaker } from './wrkq-commit-waker.js'
import type { CommitWaker } from './wrkq-commit-waker.js'

export interface WrkqClientLifecycleOptions {
  command?: string | undefined
  dbLocator?: string | undefined
  /** Legacy lifecycle input; normalized to dbLocator before client creation. */
  dbPath?: string | undefined
  clientInfo: { name: string; version: string }
  /** Explicit wrkf hook authority catalog passed to the spawned RPC process. */
  hookCatalogPath?: string | undefined
  /**
   * Canonical principal-only caller attribution for this client session
   * (T-05381). MUST be `agent:<id>`; bare slugs / actor UUIDs / system:* are
   * rejected by wrkq. Every wrkq mutation made through the shared client is
   * attributed to this launch principal — per-call actor attribution is no
   * longer accepted. Defaults to `agent:acp-server` when omitted so the server
   * always has a valid principal for its CAS writes.
   */
  principalRef?: string | undefined
  disabled?: boolean | undefined
  /**
   * Test seam: override the client factory (bypasses spawning a real binary).
   * Defaults to `@wrkq/client`'s `createClient`, which runs the `rpc.initialize`
   * handshake (autoInitialize) and throws on failure — that is what makes
   * startup fail-closed.
   */
  _createClient?: ((opts: CreateClientOptions) => Promise<WorkClient>) | undefined
}

export interface WrkqClientLifecycle {
  /** One process-wide wake loop on a dedicated transport. */
  commitWaker: CommitWaker | undefined
  /** Shared @wrkq/client instance backing wrkq calls. */
  client: WorkClient | undefined
  /** The `agent:<id>` principal `client` was launched as; undefined when disabled. */
  principalRef: string | undefined
  /**
   * Return a wrkq client authenticated as the exact caller principal.
   *
   * wrkq attribution is connection-scoped: mutations cannot override their
   * caller with a per-request `from` field. Collaboration writes on behalf of
   * a human therefore need their own authenticated connection (for example,
   * `agent:lance`) while ACP's store traffic keeps using the primary
   * `agent:acp-server` client. Interactive workspace reads have a separate
   * transport so Cards discovery cannot queue ahead of their owner reads.
   * Connections are pooled by principal and purpose and closed with this lifecycle.
   */
  clientForPrincipal(principalRef: string, purpose?: 'thread-workspace'): Promise<WorkClient>
  close(): Promise<void>
}

export async function createWrkqClientLifecycle(
  opts: WrkqClientLifecycleOptions
): Promise<WrkqClientLifecycle> {
  if (opts.disabled) {
    return {
      client: undefined,
      commitWaker: undefined,
      principalRef: undefined,
      async clientForPrincipal(): Promise<WorkClient> {
        throw new Error('wrkq client lifecycle is disabled')
      },
      async close(): Promise<void> {},
    }
  }

  const factory = opts._createClient ?? createClient
  const dbLocator = opts.dbLocator ?? opts.dbPath
  if (dbLocator === undefined || dbLocator.trim().length === 0) {
    throw new Error('wrkq database locator is required')
  }
  // autoInitialize runs `rpc.initialize` before resolving; a failed handshake
  // rejects here and propagates (fail-closed) — we never return a half-built client.
  const primaryPrincipalRef = opts.principalRef ?? 'agent:acp-server'
  const createAttributedClient = (
    principalRef: string,
    caller = 'acp-server:wrkq'
  ): Promise<WorkClient> =>
    factory({
      command: opts.command ?? process.env['WRKF_BIN'] ?? 'wrkf',
      dbLocator: dbLocator.trim(),
      clientInfo: opts.clientInfo,
      env: { ...process.env, PRAESIDIUM_CALLER: caller },
      ...(opts.hookCatalogPath !== undefined ? { hookCatalogPath: opts.hookCatalogPath } : {}),
      // Principal-only caller attribution (T-05381): forward the launch principal
      // so wrkq mutations carry `created_by_principal_ref`. wrkq now rejects
      // mutations with no principal ("principalRef is required").
      principalRef,
      autoInitialize: true,
    })
  const client = await createAttributedClient(primaryPrincipalRef)
  const clients = new Map<string, Promise<WorkClient>>([
    [primaryPrincipalRef, Promise.resolve(client)],
  ])

  // The stdio forwarder serializes requests. Its parked commit.wait MUST have
  // a dedicated transport, or it would block the bounded reads it wakes.
  let commitWaitClient: Promise<WorkClient> | undefined
  const commitWaker = new WrkqCommitWaker(async (params) => {
    commitWaitClient ??= createAttributedClient(primaryPrincipalRef, 'acp-server:commit-waker')
    let waiter: WorkClient
    try {
      waiter = await commitWaitClient
    } catch (error) {
      commitWaitClient = undefined
      throw error
    }
    return waiter.wrkq.commit.wait(params)
  })
  let closed = false
  return {
    client,
    commitWaker,
    principalRef: primaryPrincipalRef,
    clientForPrincipal(principalRef, purpose) {
      if (closed) {
        return Promise.reject(new Error('wrkq client lifecycle is closed'))
      }
      const normalized = principalRef.trim()
      if (!/^agent:[^\s:]+$/.test(normalized)) {
        return Promise.reject(
          new Error(`wrkq collaboration principal must be an exact agent:<id> ref: ${principalRef}`)
        )
      }
      const key = purpose ? `${normalized}/${purpose}` : normalized
      const existing = clients.get(key)
      if (existing !== undefined) {
        return existing
      }
      const created = createAttributedClient(
        normalized,
        purpose ? 'acp-server:thread-workspace' : undefined
      )
      clients.set(key, created)
      void created.catch(() => {
        if (clients.get(key) === created) {
          clients.delete(key)
        }
      })
      return created
    },
    async close(): Promise<void> {
      if (closed) {
        return
      }
      closed = true
      commitWaker.stop()
      // A graceful shutdown RPC would queue behind the parked stdio wait.
      // Terminate only this dedicated transport; ordinary clients close below.
      if (commitWaitClient !== undefined) {
        const waiter = await commitWaitClient.catch(() => undefined)
        waiter?.kill()
      }
      const settled = await Promise.allSettled(clients.values())
      await Promise.all(
        settled.flatMap((result) =>
          result.status === 'fulfilled' ? [closeOrKill(result.value)] : []
        )
      )
      clients.clear()
    },
  }
}

async function closeOrKill(client: Pick<WorkClient, 'close' | 'kill'>): Promise<void> {
  if (typeof client.close === 'function') {
    await client.close()
    return
  }

  if (typeof client.kill === 'function') {
    client.kill()
  }
}
