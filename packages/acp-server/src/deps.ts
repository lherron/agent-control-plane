import {
  type JobhuntConfig,
  type JobhuntOptions,
  resolveJobhuntConfig,
} from './handlers/mobile-jobhunt.js'
import {
  type PluginPagesOptions,
  type ResolvedPluginPagesOptions,
  resolvePluginPagesOptions,
} from './plugin-pages/options.js'
import type { StoreCommitBus } from './store-commit-bus.js'
import type { CommitWaker } from './wrkq-commit-waker.js'

import { type WorkClient, WorkRpcError } from '@wrkq/client'
import { type AdminStore, createInMemoryAdminStore } from 'acp-admin-store'
import {
  type Actor,
  type DeliveryTarget,
  type InputAttempt,
  type Run,
  writeLogLine,
} from 'acp-core'
import { type InterfaceStore, openInterfaceStore } from 'acp-interface-store'
import type { AcpStateStore } from 'acp-state-store'
import type { SessionRef } from 'agent-scope'
import type {
  HrcActiveRunContributionRequest,
  HrcActiveRunContributionResponse,
  HrcRuntimeIntent,
} from 'hrc-core'
import type { HrcClient } from 'hrc-sdk'
import type { AspcService } from 'spaces-aspc'
import type { UnifiedSessionEvent } from 'spaces-runtime'
import type { CollaborationLedger } from 'wrkq-lib'
import type { FetchPlacementResolution, FetchRunPreview } from './placement-resolution.js'

import type { AcpC2Config } from './c2/config.js'
import {
  InMemoryInputAdmissionStore,
  InMemoryInputApplicationStore,
  InMemoryInputQueueStore,
  InMemorySessionAdmissionSequenceStore,
  type InputAdmissionStore,
  type InputApplicationStore,
  type InputQueueStore,
  type SessionAdmissionSequenceStore,
} from './domain/input-admission-stores.js'
import { InMemoryInputAttemptStore, type InputAttemptStore } from './domain/input-attempt-store.js'
import { InMemoryRunStore, type RunStore, type StoredRun } from './domain/run-store.js'
import type { Foundry } from './fitkit/foundry.js'
import type { AcpHrcSdkClient } from './hrc-client.js'
import { type MobileAuthStore, resolveMobileAuthStore } from './mobile-auth/store.js'
import type { MobileImageInputStore } from './mobile-image-input-store.js'
import { type ChangesRecordReader, WidgetEventHub } from './mobile-widgets/hub.js'
import { type WidgetsClient, kernelWidgetsClient } from './mobile-widgets/widgets-client.js'
import { PluginPagesHub } from './plugin-pages/hub.js'
import type {
  SeatHandoffCall,
  SeatRestartCall,
  callWorkstreamSeats,
} from './seat-restart-client.js'
import type { SessionRevivalOwner, SessionRevivalSdk } from './session-revival-owner.js'
import type { WrkqClientLifecycle } from './wrkq-client-lifecycle.js'

export const DEFAULT_INTERFACE_DB_PATH = '/Users/lherron/praesidium/var/db/acp-interface.db'
export const DEFAULT_STATE_DB_PATH = '/Users/lherron/praesidium/var/db/acp-state.db'

/**
 * Resolve the interface-store path for a caller that supplied no `interfaceStore`.
 *
 * `DEFAULT_INTERFACE_DB_PATH` is the OPERATOR'S LIVE PRODUCTION DATABASE. That is
 * a reasonable last resort for a running daemon and a silent disaster for a test:
 * `acp-cli/test/integration.test.ts` built a server with no interface store, took
 * this fallback, and wrote its fixture bindings straight into the running
 * system's `acp-interface.db` — passing green on the operator's Mac for exactly
 * that reason (T-06914 finding D). It surfaced only in-container, as
 * `EACCES: mkdir '/Users'`, which is the mild half of the bug.
 *
 * So under a test runner the fallback is refused rather than taken. A test that
 * needs an interface store must say which one — inject `interfaceStore` or point
 * `ACP_INTERFACE_DB_PATH` at a temp file. This kills the class, not just the one
 * known instance: any future test that forgets fails loudly on every platform
 * instead of quietly mutating production state on one of them.
 */
function resolveDefaultInterfaceDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env['ACP_INTERFACE_DB_PATH']
  if (configured !== undefined && configured !== '') {
    return configured
  }
  if (env['NODE_ENV'] === 'test') {
    throw new Error(
      `refusing to open the default interface DB under a test runner: it resolves to the operator's production database (${DEFAULT_INTERFACE_DB_PATH}). Pass an explicit \`interfaceStore\` to createAcpServer/resolveAcpServerDeps, or set ACP_INTERFACE_DB_PATH to a temp path (":memory:" works for pure unit tests).`
    )
  }
  return DEFAULT_INTERFACE_DB_PATH
}

export interface AcpRuntimePlacement {
  agentRoot: string
  projectRoot?: string | undefined
  cwd?: string | undefined
  runMode?: string | undefined
  bundle?: { kind: string; [key: string]: unknown } | undefined
  correlation?: { sessionRef: SessionRef } | undefined
  [key: string]: unknown
}

export type InputQueuePolicy = {
  maxDepth?: number | undefined
  ttlMs?: number | undefined
}

export type RunLivenessResolver = (
  run: StoredRun
) => string | undefined | Promise<string | undefined>

export type SessionResolver = (
  sessionRef: SessionRef
) => string | undefined | Promise<string | undefined>

export type RuntimeResolver = (
  sessionRef: SessionRef
) => AcpRuntimePlacement | undefined | Promise<AcpRuntimePlacement | undefined>

export type AgentRootResolver = (input: { agentId: string; sessionRef: SessionRef }) =>
  | string
  | undefined
  | Promise<string | undefined>

/**
 * Identifier-only Agent Spaces authority exposed to the shared HTTP adapter.
 * The omitted ASPC operations accept evaluation context and must never enter
 * ACP's dependency surface.
 */
export type AgentInspectionAuthority = Pick<
  AspcService,
  'catalogAgentInspection' | 'inspectAgentSelection'
>

export type LaunchRoleScopedRun = (input: {
  sessionRef: SessionRef
  intent: HrcRuntimeIntent
  acpRunId?: string | undefined
  inputAttemptId?: string | undefined
  runStore?: RunStore | undefined
  onEvent?: ((event: UnifiedSessionEvent) => void | Promise<void>) | undefined
  waitForCompletion?: boolean | undefined
  queueFence?: import('./domain/run-store.js').DispatchFence | undefined
}) => Promise<{
  runId: string
  sessionId: string
  hostSessionId?: string | undefined
  runtimeId?: string | undefined
  launchId?: string | undefined
  generation?: number | undefined
}>

export type AcpHrcClient = Pick<
  HrcClient,
  | 'capture'
  | 'clearContext'
  | 'deliverLiteralBySelector'
  | 'getHealth'
  | 'getStatus'
  | 'getAttachDescriptor'
  | 'getSession'
  // T-13191: a record-built mobile summary reads the parked disposition here.
  | 'getSessionByContinuity'
  | 'listLatestEventBySession'
  | 'listMessages'
  | 'listRuns'
  | 'listRuntimes'
  | 'getLatestRunForSession'
  | 'listTargets'
  | 'listSessions'
  | 'launchCommandScopedRun'
  | 'locateScope'
  | 'resolveSession'
  | 'resolveRuntimeIntent'
  | 'sendInFlightInput'
  | 'startRuntime'
  | 'summonSeat'
  // T-13271: Lance's c2 answers steer (card contract rev 5.2).
  | 'steer'
  | 'tailEvents'
  | 'terminate'
  | 'waitMessage'
  | 'watch'
  | 'watchBoundedEvents'
  | 'watchMessages'
  // T-12207: the C2 host (seat attention and the four annotation routes).
  | 'getSessionAttention'
  | 'listSessionAnnotations'
  | 'readSessionAnnotationPresence'
  | 'putSessionAnnotation'
  | 'deleteSessionAnnotation'
  | 'actOnSessionAnnotation'
> & {
  readNodeLoad?: AcpHrcSdkClient['readNodeLoad']
  /**
   * T-12177 (hrc-runtime.federated-input-interrupt): `node` forwards the
   * interrupt to the runtime's home node; `inputId` skips it unless the
   * executing turn's broker manifest carries that input. The pinned hrc-sdk
   * types only `ownerRunId`; its request body already spreads the options.
   */
  interrupt(
    runtimeId: string,
    options?: {
      ownerRunId?: string | undefined
      node?: string | undefined
      inputId?: string | undefined
    }
  ): ReturnType<HrcClient['interrupt']>
  ensureTarget?: HrcClient['ensureTarget']
  invoke?: HrcClient['invoke']
  dispatchMobileQueueInput?: import('./hrc-client.js').AcpHrcSdkClient['dispatchMobileQueueInput']
  readMobileQueueRun?: import('./hrc-client.js').AcpHrcSdkClient['readMobileQueueRun']
  queryBrokerEvents?: HrcClient['queryBrokerEvents']
  resumeContinuation?: HrcClient['resumeContinuation']
  getSessionRevivalEligibility?: SessionRevivalSdk['getSessionRevivalEligibility']
  getSessionRevivalRequest?: SessionRevivalSdk['getSessionRevivalRequest']
  reviveSession?: SessionRevivalSdk['reviveSession']
  getSessionWork?: (scopeRef: string) => Promise<import('./hrc-client.js').SessionWorkState>
  putSessionWork?: (
    input: import('./hrc-client.js').SessionWorkWrite,
    principalRef: string
  ) => Promise<import('./hrc-client.js').SessionWorkState>
  listSessionsPage?: HrcClient['listSessionsPage']
  readMemberContinuities?: HrcClient['readMemberContinuities']
  /** T-10418: home-routed continuity read behind remote timeline/history lookup. */
  getSessionByContinuity?: HrcClient['getSessionByContinuity']
  getSessionFacets?: HrcClient['getSessionFacets']
  listFederationPeerHealth?: HrcClient['listFederationPeerHealth']
  listFederatedRuntimes?: HrcClient['listFederatedRuntimes']
  /** T-12715: HRC seat handoffs, for the c2 rotated line (`AcpHrcSdkClient`). */
  listSeatHandoffs?: AcpHrcSdkClient['listSeatHandoffs']
  /** The mobile session page's per-page batch reads (`AcpHrcSdkClient`). */
  readSessionsByHostSessionIds?: AcpHrcSdkClient['readSessionsByHostSessionIds']
  readRuntimesByHostSessionIds?: AcpHrcSdkClient['readRuntimesByHostSessionIds']
  probe?(request: Readonly<Record<string, unknown>>): Promise<{ outcome: 'idle' | 'work' }>
  submitActiveRunContribution(
    request: HrcActiveRunContributionRequest
  ): Promise<HrcActiveRunContributionResponse>
  getActiveRunContribution(inputApplicationId: string): Promise<HrcActiveRunContributionResponse>
}

export interface AcpServerDeps {
  foundry?: Foundry | undefined
  seatRestartCall?: SeatRestartCall | undefined
  sessionRevivalOwner?: SessionRevivalOwner | undefined
  seatHandoffCall?: SeatHandoffCall | undefined
  workstreamSeats?: typeof callWorkstreamSeats | undefined
  commitBus?: StoreCommitBus | undefined
  defaultActor?: Actor | undefined
  adminStore?: AdminStore | undefined
  interfaceStore?: InterfaceStore | undefined
  stateStore?: AcpStateStore | undefined
  sessionResolver?: SessionResolver | undefined
  runtimeResolver?: RuntimeResolver | undefined
  agentRootResolver?: AgentRootResolver | undefined
  agentInspectionAuthority?: AgentInspectionAuthority | undefined
  launchRoleScopedRun?: LaunchRoleScopedRun | undefined
  hrcClient?: AcpHrcClient | undefined
  /**
   * T-13243: HRC's read routes for launcher evidence, sweeps, the reaper and
   * final output. Unset, readers build ACP's HRC client on the control socket.
   */
  hrcRoutes?: import('./hrc-route-reader.js').HrcRouteReader | undefined
  /** T-12207: C2 mobile cards host config; the routes answer home_unavailable without it. */
  c2?: AcpC2Config | undefined
  /**
   * T-08598: daemon placement fetch (`POST /v1/placements/resolve`) used by
   * the real launcher resolvers and the bundle-rebuild paths. Attached where
   * the real launcher is wired; test/dev modes leave it undefined and the
   * call sites fall back to the default daemon transport.
   */
  placementFetch?: FetchPlacementResolution | undefined
  runPreviewFetch?: FetchRunPreview | undefined
  inputAttemptStore?: InputAttemptStore | undefined
  inputAdmissionStore?: InputAdmissionStore | undefined
  inputApplicationStore?: InputApplicationStore | undefined
  inputQueueStore?: InputQueueStore | undefined
  sessionAdmissionSequenceStore?: SessionAdmissionSequenceStore | undefined
  runStore?: RunStore | undefined
  runLivenessResolver?: RunLivenessResolver | undefined
  mediaStateDir?: string | undefined
  mobileImageInputStore?: MobileImageInputStore | undefined
  /**
   * Base URL other nodes use to reach this server (first non-loopback bind).
   * Spooled inbound attachments are announced as `<base>/v1/media/attachments/...`
   * so a seat placed off the ACP node can fetch them (T-12176).
   */
  attachmentBaseUrl?: string | undefined
  attachmentMaxBytes?: number | undefined
  attachmentFetchImpl?: typeof fetch | undefined
  deliveryTargetResolver?: DeliveryTargetResolver | undefined
  authorize?: AuthorizeFn | undefined
  inputQueuePolicy?: InputQueuePolicy | undefined
  commitWaker?: CommitWaker | undefined
  workClient?: WorkClient | undefined
  /**
   * The `agent:<id>` principal `workClient` was launched as. Writes stamp it
   * per frame so attribution never depends on the transport forwarding the
   * launch principal (T-10378).
   */
  workClientPrincipalRef?: string | undefined
  /** Exact-principal wrkq connection for collaboration. */
  workClientForPrincipal?: WrkqClientLifecycle['clientForPrincipal'] | undefined
  /** Ledger-first collaboration read port. */
  collaborationLedger?: CollaborationLedger | undefined
  /** Exact-principal collaboration mutation port. */
  collaborationLedgerForPrincipal?:
    | ((principalRef: string) => Promise<CollaborationLedger>)
    | undefined
  /** Fixed Jobhunt hop configuration; production defaults resolve once per server. */
  jobhunt?: JobhuntOptions | undefined
  /** Plugin-page relay paths; tests inject fixtures, production reads fixed locations. */
  pluginPages?: PluginPagesOptions | undefined
  /**
   * Mobile-surface bearer auth state (device roster + `enforce`). Injected by
   * `cli.ts` so the HTTP router and the WS upgrade path share one instance;
   * defaulted per-path otherwise.
   */
  mobileAuthStore?: MobileAuthStore | undefined
  widgetHub?: WidgetEventHub | undefined
  widgetsClient?: WidgetsClient | undefined
  pluginPagesHub?: PluginPagesHub | undefined
}

export interface ResolvedAcpServerDeps extends AcpServerDeps {
  adminStore: AdminStore
  interfaceStore: InterfaceStore
  stateStore?: AcpStateStore | undefined
  inputAttemptStore: InputAttemptStore
  inputAdmissionStore: InputAdmissionStore
  inputApplicationStore: InputApplicationStore
  inputQueueStore: InputQueueStore
  sessionAdmissionSequenceStore: SessionAdmissionSequenceStore
  runStore: RunStore
  authorize: AuthorizeFn
  defaultActor: Actor
  inputQueuePolicy: InputQueuePolicy
  commitWaker?: CommitWaker | undefined
  workClient?: WorkClient | undefined
  workClientPrincipalRef?: string | undefined
  collaborationLedger?: CollaborationLedger | undefined
  collaborationLedgerForPrincipal?:
    | ((principalRef: string) => Promise<CollaborationLedger>)
    | undefined
  jobhuntConfig: JobhuntConfig
  pluginPages: ResolvedPluginPagesOptions
  mobileAuthStore: MobileAuthStore
  widgetHub: WidgetEventHub
  widgetsClient: WidgetsClient
  pluginPagesHub: PluginPagesHub
}

export type DeliveryTargetResolver = (input: {
  request: Request
  body?: unknown | undefined
  actor?: Actor | undefined
}) => DeliveryTarget | undefined | Promise<DeliveryTarget | undefined>

export type AuthorizeFn = (
  actor: Actor,
  operation: string,
  resource: { kind: string; id?: string | undefined }
) => 'allow' | 'deny'

/**
 * Reads the loggia project's `widgets/changes/current` record through ACP's
 * wrkq work client (a project is a container subject in wrkq). The kernel
 * refuses `ext.get` for ACP's operator caller (it requires a seat caller),
 * while wrkq serves the record to ACP's own work caller, as it does ACP's
 * other extension reads. A missing record is silent; any other failure is
 * logged once per distinct reason, so a broken fast path is visible while
 * the hub's 30 s fallback keeps changes flowing.
 */
export function widgetsRecordReader(workClient: WorkClient | undefined): ChangesRecordReader {
  let containerId: string | null = null
  let lastWarnedReason: string | null = null
  const warn = (reason: string): void => {
    if (reason === lastWarnedReason) return
    lastWarnedReason = reason
    writeLogLine({
      level: 'warn',
      component: 'mobile-widgets',
      event: 'widget.changes_record_unreadable',
      data: { reason },
    })
  }
  return async () => {
    if (!workClient) return null
    try {
      if (!containerId) {
        let project: Awaited<ReturnType<typeof workClient.wrkq.container.show>>
        try {
          project = await workClient.wrkq.container.show({ project: 'loggia' })
        } catch (error) {
          warn(
            `loggia project unreadable: ${error instanceof Error ? error.message : String(error)}`
          )
          return null
        }
        if (project.kind !== 'project') {
          warn(`loggia container is a ${project.kind}, not a project`)
          return null
        }
        containerId = project.id
      }
      const { ext } = await workClient.wrkq.ext.show({
        subject: { container: containerId },
        ns: 'widgets',
        kind: 'changes',
        id: 'current',
      })
      const body: unknown = ext.body
      const parsed =
        typeof body === 'string'
          ? (JSON.parse(body) as Record<string, unknown>)
          : (body as Record<string, unknown>)
      if (typeof parsed['epoch'] === 'string' && typeof parsed['seq'] === 'number') {
        return { epoch: parsed['epoch'], seq: parsed['seq'] }
      }
      warn('changes record body has no epoch/seq')
      return null
    } catch (error) {
      if (error instanceof WorkRpcError && /NOT_FOUND/.test(error.domainCode ?? '')) {
        return null
      }
      warn(error instanceof Error ? error.message : String(error))
      return null
    }
  }
}

export function resolveAcpServerDeps(deps: AcpServerDeps): ResolvedAcpServerDeps {
  const stateStore = deps.stateStore
  const useStateInputStores = deps.inputAttemptStore === undefined && deps.runStore === undefined

  return {
    ...deps,
    adminStore: deps.adminStore ?? createInMemoryAdminStore(),
    interfaceStore:
      deps.interfaceStore ??
      openInterfaceStore({
        dbPath: resolveDefaultInterfaceDbPath(),
      }),
    ...(stateStore !== undefined ? { stateStore } : {}),
    inputAttemptStore:
      deps.inputAttemptStore ?? stateStore?.inputAttempts ?? new InMemoryInputAttemptStore(),
    inputAdmissionStore:
      deps.inputAdmissionStore ??
      (useStateInputStores ? stateStore?.inputAdmissions : undefined) ??
      new InMemoryInputAdmissionStore(),
    inputApplicationStore:
      deps.inputApplicationStore ??
      (useStateInputStores ? stateStore?.inputApplications : undefined) ??
      new InMemoryInputApplicationStore(),
    inputQueueStore:
      deps.inputQueueStore ??
      (useStateInputStores ? stateStore?.inputQueue : undefined) ??
      new InMemoryInputQueueStore(),
    sessionAdmissionSequenceStore:
      deps.sessionAdmissionSequenceStore ??
      (useStateInputStores ? stateStore?.sessionAdmissionSequences : undefined) ??
      new InMemorySessionAdmissionSequenceStore(),
    runStore: deps.runStore ?? stateStore?.runs ?? new InMemoryRunStore(),
    authorize: deps.authorize ?? (() => 'allow'),
    defaultActor: deps.defaultActor ?? { kind: 'system', id: 'acp-local' },
    inputQueuePolicy: deps.inputQueuePolicy ?? {},
    ...(deps.commitWaker !== undefined ? { commitWaker: deps.commitWaker } : {}),
    ...(deps.workClient !== undefined ? { workClient: deps.workClient } : {}),
    ...(deps.workClientPrincipalRef !== undefined
      ? { workClientPrincipalRef: deps.workClientPrincipalRef }
      : {}),
    ...(deps.workClientForPrincipal !== undefined
      ? { workClientForPrincipal: deps.workClientForPrincipal }
      : {}),
    ...(deps.collaborationLedger !== undefined
      ? { collaborationLedger: deps.collaborationLedger }
      : {}),
    ...(deps.collaborationLedgerForPrincipal !== undefined
      ? { collaborationLedgerForPrincipal: deps.collaborationLedgerForPrincipal }
      : {}),
    jobhuntConfig: resolveJobhuntConfig(deps.jobhunt),
    pluginPages: resolvePluginPagesOptions(deps.pluginPages),
    mobileAuthStore: deps.mobileAuthStore ?? resolveMobileAuthStore(),
    widgetsClient: deps.widgetsClient ?? kernelWidgetsClient,
    widgetHub:
      deps.widgetHub ??
      new WidgetEventHub(deps.widgetsClient ?? kernelWidgetsClient, {
        readRecord: widgetsRecordReader(deps.workClient),
        ...(deps.commitWaker !== undefined ? { commitWaker: deps.commitWaker } : {}),
      }),
    pluginPagesHub: deps.pluginPagesHub ?? new PluginPagesHub(),
    foundry: deps.foundry,
  }
}

export type { MobileAuthStore }

export type { InputAttemptStore, RunStore, InputAttempt, Run, AdminStore }
