import type { AcpStateStore } from 'acp-state-store'
import { normalizeSessionRef } from 'agent-scope'
import type { ResolvedAcpServerDeps } from './deps.js'
import { resolveHrcRoutes } from './hrc-client.js'
import { InputAdmissionService } from './input-admission/input-admission-service.js'
import { createInputQueueDispatcher } from './integration/input-queue-dispatcher.js'
import { createInterfaceRunDispatcher } from './integration/interface-run-dispatcher.js'
import { createStaleOrphanReaper } from './integration/stale-orphan-reaper.js'
import { inputQueueDelayMs } from './integration/store-scan-deadlines.js'
import { createWakeDispatcher } from './integration/wake-dispatcher.js'
import {
  DEFAULT_INPUT_QUEUE_LEASE_TIMEOUT_MS,
  DEFAULT_INPUT_QUEUE_STALE_PENDING_RUN_TIMEOUT_MS,
  DEFAULT_INTERFACE_DISPATCHER_DISPATCH_STALE_TIMEOUT_MS,
} from './server-config.js'
import type { StoreCommitBus } from './store-commit-bus.js'

const DEFAULT_INTERFACE_DISPATCHER_INTERVAL_MS = 2_000
const DEFAULT_INTERFACE_DISPATCHER_STALE_TIMEOUT_MS = 600_000 // 10 minutes
const DEFAULT_INPUT_QUEUE_DISPATCHER_INTERVAL_MS = 2_000

/** Start background consumers after listeners bind; the runtime owns ordered shutdown. */
export function startServeWorkers(input: {
  resolvedDeps: ResolvedAcpServerDeps
  stateStore: AcpStateStore
  commitBus: StoreCommitBus
}) {
  const { resolvedDeps, stateStore, commitBus } = input
  const { coordStore, interfaceStore, conversationStore } = resolvedDeps

  const wakeDispatcher =
    resolvedDeps.launchRoleScopedRun !== undefined && resolvedDeps.runtimeResolver !== undefined
      ? createWakeDispatcher({
          commitBus,
          coordStore,
          inputAttemptStore: resolvedDeps.inputAttemptStore,
          runStore: resolvedDeps.runStore,
          adminStore: resolvedDeps.adminStore,
          runtimeResolver: resolvedDeps.runtimeResolver,
          ...(resolvedDeps.agentRootResolver !== undefined
            ? { agentRootResolver: resolvedDeps.agentRootResolver }
            : {}),
          launchRoleScopedRun: resolvedDeps.launchRoleScopedRun,
          admitInput: async (input) => {
            const admitted = await new InputAdmissionService(resolvedDeps).admit({
              sessionRef: normalizeSessionRef(input.sessionRef),
              ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
              ...(input.idempotencyKey !== undefined
                ? { idempotencyKey: input.idempotencyKey }
                : {}),
              content: input.content,
              actor: input.actor,
              dispatch: true,
            })
            if (admitted.run === undefined) {
              throw new Error(
                `wake admission did not create a run: ${admitted.inputAttempt.inputAttemptId}`
              )
            }
            return {
              inputAttemptId: admitted.inputAttempt.inputAttemptId,
              runId: admitted.run.runId,
              created: admitted.created,
            }
          },
        })
      : undefined

  if (wakeDispatcher !== undefined) {
    wakeDispatcher.start({ intervalMs: 2_000 })
  }

  const interfaceDispatcherIntervalMs = Number(
    process.env['ACP_INTERFACE_DISPATCHER_INTERVAL_MS'] || DEFAULT_INTERFACE_DISPATCHER_INTERVAL_MS
  )
  const interfaceDispatcherStaleTimeoutMs = Number(
    process.env['ACP_INTERFACE_DISPATCHER_STALE_TIMEOUT_MS'] ||
      DEFAULT_INTERFACE_DISPATCHER_STALE_TIMEOUT_MS
  )
  const interfaceDispatcherDispatchStaleTimeoutMs = Number(
    process.env['ACP_INTERFACE_DISPATCHER_DISPATCH_STALE_TIMEOUT_MS'] ||
      DEFAULT_INTERFACE_DISPATCHER_DISPATCH_STALE_TIMEOUT_MS
  )
  // T-13243: launcher evidence, sweeps, the reaper and final output read HRC's routes.
  const hrcRoutes = resolveHrcRoutes(resolvedDeps, 'acp-server:workers')
  const interfaceRunDispatcher =
    resolvedDeps.launchRoleScopedRun !== undefined
      ? createInterfaceRunDispatcher({
          commitBus,
          runStore: resolvedDeps.runStore,
          interfaceStore,
          conversationStore,
          hrcClient: resolvedDeps.hrcClient,
          hrc: hrcRoutes,
          config: {
            intervalMs: interfaceDispatcherIntervalMs,
            staleTimeoutMs: interfaceDispatcherStaleTimeoutMs,
            dispatchStaleTimeoutMs: interfaceDispatcherDispatchStaleTimeoutMs,
          },
        })
      : undefined

  if (interfaceRunDispatcher !== undefined) {
    interfaceRunDispatcher.start()
  }

  const inputQueueDispatcherIntervalMs = Number(
    process.env['ACP_INPUT_QUEUE_DISPATCHER_INTERVAL_MS'] ||
      DEFAULT_INPUT_QUEUE_DISPATCHER_INTERVAL_MS
  )
  const inputQueueStalePendingRunTimeoutMs = Number(
    process.env['ACP_INPUT_QUEUE_STALE_PENDING_RUN_TIMEOUT_MS'] ||
      DEFAULT_INPUT_QUEUE_STALE_PENDING_RUN_TIMEOUT_MS
  )
  const inputQueueLeaseTimeoutMs = Number(
    process.env['ACP_INPUT_QUEUE_LEASE_TIMEOUT_MS'] || DEFAULT_INPUT_QUEUE_LEASE_TIMEOUT_MS
  )
  const inputQueueDispatcher =
    resolvedDeps.launchRoleScopedRun !== undefined
      ? createInputQueueDispatcher({
          commitBus,
          reapStaleOrphans: createStaleOrphanReaper({
            sqlite: stateStore.sqlite,
            runStore: resolvedDeps.runStore,
            inputQueueStore: resolvedDeps.inputQueueStore,
            inputAdmissionStore: resolvedDeps.inputAdmissionStore,
            inputApplicationStore: resolvedDeps.inputApplicationStore,
            hrcClient: resolvedDeps.hrcClient,
            hrc: hrcRoutes,
          }).runOnce,
          nextDeadlineMs: () =>
            inputQueueDelayMs(stateStore.sqlite, {
              now: Date.now(),
              cadenceMs: inputQueueDispatcherIntervalMs,
              leaseTimeoutMs: inputQueueLeaseTimeoutMs,
              ttlMs: resolvedDeps.inputQueuePolicy.ttlMs,
            }),
          adminStore: resolvedDeps.adminStore,
          hrcClient: resolvedDeps.hrcClient,
          inputAdmissionStore: resolvedDeps.inputAdmissionStore,
          inputQueueStore: resolvedDeps.inputQueueStore,
          runStore: resolvedDeps.runStore,
          runtimeResolver: resolvedDeps.runtimeResolver,
          inputQueuePolicy: resolvedDeps.inputQueuePolicy,
          launchRoleScopedRun: resolvedDeps.launchRoleScopedRun,
          hrc: hrcRoutes,
          config: {
            intervalMs: inputQueueDispatcherIntervalMs,
            stalePendingRunTimeoutMs: inputQueueStalePendingRunTimeoutMs,
            leaseTimeoutMs: inputQueueLeaseTimeoutMs,
          },
        })
      : undefined

  if (inputQueueDispatcher !== undefined) {
    inputQueueDispatcher.start()
  }

  return { wakeDispatcher, interfaceRunDispatcher, inputQueueDispatcher }
}
