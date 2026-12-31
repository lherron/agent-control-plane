import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { openSqliteAdminStore } from 'acp-admin-store'
import { startAcpCapabilityHost } from 'acp-capability-host'
import { openSqliteConversationStore } from 'acp-conversation'
import { writeLogLine } from 'acp-core'
import { openInterfaceStore } from 'acp-interface-store'
import { openAcpStateStore } from 'acp-state-store'
import { openCoordinationStore } from 'coordination-substrate'
import { createAspcService } from 'spaces-aspc'
import { createCollaborationLedger } from 'wrkq-lib'
import { createAccessLogger } from './access-log.js'
import { createAcpListenerHandlers } from './acp-listener.js'
import { c2ConfigFromEnv } from './c2/config.js'
import { createAcpServer } from './create-acp-server.js'
import { resolveAcpServerDeps } from './deps.js'
import { isRow, string } from './fitkit/owner.js'
import { FitkitSnapshotService } from './fitkit/snapshot.js'
import {
  createAgentInspectionProjectRootResolver,
  loadWrkqProjectRegistry,
} from './handlers/agent-inspection.js'
import { resolveLauncherDeps } from './launcher-deps.js'
import { resolveMobileAuthStore } from './mobile-auth/store.js'
import { MobileImageInputStore } from './mobile-image-input-store.js'
import { WidgetEventHub } from './mobile-widgets/hub.js'
import { startServeWorkers } from './serve-workers.js'
import {
  type AcpServerCliOptions,
  DEFAULT_CAP_CATALOG_STATE_DIR,
  bindAcpHostListeners,
  formatStartupConfig,
  isEnabledEnvFlag,
  readPositiveIntegerEnv,
  resolveAcpBaseUrl,
  resolveAttachmentBaseUrl,
  resolveBindHosts,
  resolveCapSocketPath,
} from './server-config.js'
import { StoreCommitBus } from './store-commit-bus.js'
import { startViewedPictures } from './viewed-pictures.js'
import { createWrkfClientLifecycle } from './wrkf/client-lifecycle.js'
import type { CommitWaker } from './wrkq-commit-waker.js'

/**
 * Normalize ACP-server's actor id into a wrkq principal ref (T-05381). wrkq's
 * principal-only attribution requires the `agent:<id>` form; a bare slug is
 * rejected. Already-prefixed values pass through unchanged.
 */
function toPrincipalRef(actor: string): string {
  const trimmed = actor.trim()
  return trimmed.startsWith('agent:') ? trimmed : `agent:${trimmed}`
}

const ACP_SERVER_VERSION = '0.1.0'

export async function startAcpServeBin(options: AcpServerCliOptions): Promise<{
  closeServer(): Promise<void>
  shutdown(): Promise<void>
  startupConfig: Record<string, unknown>
  commitWaker: CommitWaker | undefined
}> {
  const acpBaseUrl = resolveAcpBaseUrl(options)
  process.env['ACP_BASE_URL'] = acpBaseUrl

  await mkdir(dirname(options.coordDbPath), { recursive: true })
  await mkdir(dirname(options.interfaceDbPath), { recursive: true })
  await mkdir(dirname(options.stateDbPath), { recursive: true })
  if (options.adminDbPath !== undefined) {
    await mkdir(dirname(options.adminDbPath), { recursive: true })
  }
  if (options.conversationDbPath !== undefined) {
    await mkdir(dirname(options.conversationDbPath), { recursive: true })
  }

  const commitBus = new StoreCommitBus()
  const coordStore = openCoordinationStore(options.coordDbPath, (tables) => {
    if (tables.has('wake_requests') || tables.has('*')) commitBus.notify('coordination')
  })
  const interfaceStore = openInterfaceStore({
    dbPath: options.interfaceDbPath,
    onCommit: (tables) => {
      if (tables.has('delivery_requests') || tables.has('outbound_attachments') || tables.has('*'))
        commitBus.notify('deliveries')
    },
  })
  const stateStore = openAcpStateStore({
    dbPath: options.stateDbPath,
    onCommit: (tables) => {
      if (tables.has('runs') || tables.has('*')) commitBus.notify('runs')
      if (
        [
          'input_attempts',
          'input_admissions',
          'input_applications',
          'input_queue',
          'session_admission_sequence',
          '*',
        ].some((table) => tables.has(table))
      )
        commitBus.notify('admissions')
    },
  })
  const adminStore =
    options.adminDbPath !== undefined
      ? openSqliteAdminStore({
          dbPath: options.adminDbPath,
          onCommit: (tables) => {
            if (tables.has('system_events') || tables.has('*')) commitBus.notify('system-events')
          },
        })
      : undefined
  const conversationStore =
    options.conversationDbPath !== undefined
      ? openSqliteConversationStore({ dbPath: options.conversationDbPath })
      : undefined
  const launcherDeps = resolveLauncherDeps(process.env, process.cwd(), {
    inputAttemptStore: stateStore.inputAttempts,
  })
  const wrkfLifecycle = await createWrkfClientLifecycle({
    ...(process.env['WRKF_BIN'] !== undefined ? { command: process.env['WRKF_BIN'] } : {}),
    // Principal-only caller attribution (T-05381): ACP-server is a single wrkq
    // principal `agent:<actor>` for all its CAS writes / workflow mutations.
    principalRef: toPrincipalRef(options.actor),
    // The shared client owns local/remote transport for wrkq and wrkf calls.
    // ACP neither interprets the locator nor selects another DB.
    dbLocator: options.wrkqDbLocator,
    clientInfo: { name: 'acp-server', version: ACP_SERVER_VERSION },
    wrkfDisabled: isEnabledEnvFlag(process.env['ACP_WRKF_DISABLED']),
  })
  const collaborationLedger =
    wrkfLifecycle.client !== undefined
      ? createCollaborationLedger(wrkfLifecycle.client, toPrincipalRef(options.actor))
      : undefined
  const inputQueueMaxDepth = readPositiveIntegerEnv('ACP_INPUT_QUEUE_MAX_DEPTH')
  const inputQueueTtlMs = readPositiveIntegerEnv('ACP_INPUT_QUEUE_TTL_MS')
  const aspcService = createAspcService({
    resolveProjectRoot: createAgentInspectionProjectRootResolver({
      adminStore,
      loadRegistryProjects: () => loadWrkqProjectRegistry(wrkfLifecycle.client),
    }),
  })
  const agentInspectionAuthority = {
    catalogAgentInspection: (request: Parameters<typeof aspcService.catalogAgentInspection>[0]) =>
      aspcService.catalogAgentInspection(request),
    inspectAgentSelection: (request: Parameters<typeof aspcService.inspectAgentSelection>[0]) =>
      aspcService.inspectAgentSelection(request),
  }
  const ownedEnvRoot = process.env['ACP_DEV_ENV_ROOT']
  const fitkit = new FitkitSnapshotService(
    async (task) => {
      const work = wrkfLifecycle.client
      if (work === undefined) return undefined
      const owner = await work.wrkq.task.show({ task })
      const workflow = owner.meta?.['workflow']
      const state = isRow(workflow) && isRow(workflow['state']) ? workflow['state'] : undefined
      return {
        phase: string(state?.['phase']) ?? null,
        workflow_status: string(state?.['status']) ?? null,
        task_state: owner.state ?? null,
      }
    },
    (summary) =>
      writeLogLine({
        level: 'info',
        component: 'fitkit',
        event: 'fitkit.refresh',
        data: summary,
      }),
    ownedEnvRoot === undefined ? undefined : join(ownedEnvRoot, 'foundry'),
    async (task) => {
      const owner = await wrkfLifecycle.client?.wrkq.task.show({ task })
      return owner && { title: owner.title ?? null, state: owner.state ?? null }
    },
    (source, elapsedMs) =>
      writeLogLine({
        level: 'info',
        component: 'fitkit',
        event: 'fitkit.measurements_evidence_refresh',
        data: { source, elapsedMs },
      })
  )
  const serverDeps = {
    fitkit,
    coordStore,
    commitBus,
    ...(adminStore !== undefined ? { adminStore } : {}),
    ...(conversationStore !== undefined ? { conversationStore } : {}),
    agentInspectionAuthority,
    interfaceStore,
    stateStore,
    ...launcherDeps,
    // T-12207: the C2 cards host is always on where this instance has HRC.
    ...(launcherDeps.hrcClient !== undefined ? { c2: c2ConfigFromEnv() } : {}),
    ...(inputQueueMaxDepth !== undefined || inputQueueTtlMs !== undefined
      ? {
          inputQueuePolicy: {
            ...(inputQueueMaxDepth !== undefined ? { maxDepth: inputQueueMaxDepth } : {}),
            ...(inputQueueTtlMs !== undefined ? { ttlMs: inputQueueTtlMs } : {}),
          },
        }
      : {}),
    attachmentBaseUrl: resolveAttachmentBaseUrl(options),
    commitWaker: wrkfLifecycle.commitWaker,
    ...(wrkfLifecycle.client !== undefined ? { workClient: wrkfLifecycle.client } : {}),
    ...(wrkfLifecycle.principalRef !== undefined
      ? { workClientPrincipalRef: wrkfLifecycle.principalRef }
      : {}),
    workClientForPrincipal: wrkfLifecycle.clientForPrincipal,
    ...(collaborationLedger !== undefined ? { collaborationLedger } : {}),
    ...(wrkfLifecycle.client !== undefined
      ? {
          collaborationLedgerForPrincipal: async (principalRef: string) =>
            createCollaborationLedger(
              await wrkfLifecycle.clientForPrincipal(principalRef),
              principalRef
            ),
        }
      : {}),
    wrkf: wrkfLifecycle.wrkf,
  }
  const capabilityHost = await startAcpCapabilityHost({
    capabilitiesDir:
      process.env['ACP_CAPABILITIES_DIR']?.trim() || join(process.cwd(), 'capabilities'),
    socketPath: resolveCapSocketPath(process.env),
    catalogStateDir:
      process.env['ACP_CAP_CATALOG_STATE_DIR']?.trim() || DEFAULT_CAP_CATALOG_STATE_DIR,
    acpBaseUrl,
    logger: (message) =>
      writeLogLine({
        level: 'info',
        component: 'acp-capability-host',
        event: 'capability_host.log',
        data: { message },
      }),
  })
  // One store & hub instance for the whole daemon: `serverDeps` is resolved twice
  // (HTTP router + WS upgrade path), and separate instances would split HTTP
  // widget mutations from live WebSocket subscribers.
  serverDeps.mobileAuthStore = resolveMobileAuthStore()
  serverDeps.widgetHub = new WidgetEventHub()
  const mobileImageInputStore =
    launcherDeps.hrcClient === undefined ? undefined : new MobileImageInputStore()
  Object.assign(serverDeps, { mobileImageInputStore })
  const acpServer = createAcpServer(serverDeps)
  const resolvedDeps = resolveAcpServerDeps(serverDeps)
  const accessLogger = await createAccessLogger(process.env['ACP_ACCESS_LOG_PATH'])
  // Every bind host is the one `main` listener for the request log.
  const bindHosts = resolveBindHosts(options.host)
  const bunServers = bindAcpHostListeners(
    bindHosts,
    (host) =>
      Bun.serve({
        hostname: host,
        port: options.port,
        idleTimeout: 255,
        ...createAcpListenerHandlers({
          acpServer,
          deps: resolvedDeps,
          handleCapRpc: (request) => capabilityHost.handleHttpJsonRpc(request),
          accessLogger,
          listenerHost: host,
        }),
      }),
    options.port
  )
  const { wakeDispatcher, interfaceRunDispatcher, inputQueueDispatcher } = startServeWorkers({
    resolvedDeps,
    stateStore,
    commitBus,
  })

  const stopViewedPictures =
    resolvedDeps.hrcClient && startViewedPictures(resolvedDeps.hrcClient, resolvedDeps.workClient)

  fitkit.start()

  let closed = false
  return {
    startupConfig: formatStartupConfig(options),
    commitWaker: wrkfLifecycle.commitWaker,
    async closeServer() {
      await acpServer.close?.()
    },
    async shutdown(): Promise<void> {
      if (closed) {
        return
      }

      closed = true
      stopViewedPictures?.()
      await acpServer.close?.()
      if (wakeDispatcher !== undefined) {
        await wakeDispatcher.stop()
      }
      if (interfaceRunDispatcher !== undefined) {
        await interfaceRunDispatcher.stop()
      }
      if (inputQueueDispatcher !== undefined) {
        await inputQueueDispatcher.stop()
      }
      commitBus.close()
      for (const bunServer of bunServers) {
        bunServer.stop(true)
      }
      await fitkit.stop()
      // The wrkq store adapter holds no resources of its own; the underlying
      // WorkClient is closed by wrkfLifecycle.close() below.
      coordStore.close()
      adminStore?.close()
      conversationStore?.close()
      interfaceStore.close()
      stateStore.close()
      mobileImageInputStore?.close()
      await capabilityHost.shutdown()
      await wrkfLifecycle.close()
    },
  }
}
