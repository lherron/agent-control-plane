import { describe, expect, test } from 'bun:test'

import { createInMemoryAdminStore } from 'acp-admin-store'
import type { HrcRuntimeIntent } from 'hrc-core'

import { WRKQ_CAUSATION_REF_ENV, causationLaunchEnvFromRunMetadata } from '../causation-env.js'
import type { LaunchRoleScopedRun, ResolvedAcpServerDeps, RuntimeResolver } from '../deps.js'
import {
  InMemoryInputAdmissionStore,
  InMemoryInputApplicationStore,
  InMemoryInputQueueStore,
  InMemorySessionAdmissionSequenceStore,
} from '../domain/input-admission-stores.js'
import { InMemoryInputAttemptStore } from '../domain/input-attempt-store.js'
import { InMemoryRunStore } from '../domain/run-store.js'
import { InputAdmissionService } from '../input-admission/input-admission-service.js'
import { createInputQueueDispatcher } from '../integration/input-queue-dispatcher.js'

const SESSION_REF = {
  scopeRef: 'agent:clod:project:agent-spaces:task:T-05993',
  laneRef: 'main',
}

const RUNTIME_RESOLVER: RuntimeResolver = async () => ({
  agentRoot: '/tmp/agents/clod',
  projectRoot: '/tmp/project',
  cwd: '/tmp/project',
  runMode: 'task',
  bundle: { kind: 'compose', compose: [] },
})

function makeDeps(captured: HrcRuntimeIntent[] = []): ResolvedAcpServerDeps {
  const runStore = new InMemoryRunStore()
  const launcher: LaunchRoleScopedRun = async (input) => {
    captured.push(input.intent)
    if (input.acpRunId !== undefined) {
      runStore.updateRun(input.acpRunId, {
        status: 'running',
        hrcRunId: 'hrc-causation-env',
        hostSessionId: 'host-causation-env',
        runtimeId: 'runtime-causation-env',
      })
    }
    return {
      runId: 'hrc-causation-env',
      sessionId: 'host-causation-env',
      hostSessionId: 'host-causation-env',
      runtimeId: 'runtime-causation-env',
    }
  }

  return {
    adminStore: createInMemoryAdminStore(),
    inputAttemptStore: new InMemoryInputAttemptStore(),
    inputAdmissionStore: new InMemoryInputAdmissionStore(),
    inputApplicationStore: new InMemoryInputApplicationStore(),
    inputQueueStore: new InMemoryInputQueueStore(),
    sessionAdmissionSequenceStore: new InMemorySessionAdmissionSequenceStore(),
    runStore,
    runtimeResolver: RUNTIME_RESOLVER,
    launchRoleScopedRun: launcher,
    authorize: () => 'allow',
    defaultActor: { kind: 'system', id: 'test' },
    inputQueuePolicy: {},
    wrkf: undefined,
  } as unknown as ResolvedAcpServerDeps
}

describe('input causation launch env', () => {
  test('input with a causation ref launches HRC with WRKQ_CAUSATION_REF set', async () => {
    const captured: HrcRuntimeIntent[] = []
    const deps = makeDeps(captured)

    await new InputAdmissionService(deps).admit({
      sessionRef: SESSION_REF,
      actor: deps.defaultActor,
      metadata: { source: { causationRef: 'jrun_parent' } },
      dispatch: true,
      content: 'run immediate job',
    })

    expect(captured).toHaveLength(1)
    expect(captured[0]?.launch?.env?.[WRKQ_CAUSATION_REF_ENV]).toBe('jrun_parent')
  })

  test('input queued behind a busy session still launches with WRKQ_CAUSATION_REF once dispatched', async () => {
    const captured: HrcRuntimeIntent[] = []
    const deps = makeDeps(captured)
    const blockingRun = deps.runStore.createRun({
      sessionRef: SESSION_REF,
      status: 'running',
    })

    const dispatch = await new InputAdmissionService(deps).admit({
      sessionRef: SESSION_REF,
      actor: deps.defaultActor,
      metadata: { source: { causationRef: 'jrun_parent' } },
      dispatch: true,
      content: 'run queued job',
    })

    expect(captured).toHaveLength(0)
    const queuedRun = dispatch.run
    expect(causationLaunchEnvFromRunMetadata(queuedRun?.metadata)).toEqual({
      [WRKQ_CAUSATION_REF_ENV]: 'jrun_parent',
    })

    deps.runStore.updateRun(blockingRun.runId, { status: 'completed' })
    await createInputQueueDispatcher({
      ...deps,
      launchRoleScopedRun: deps.launchRoleScopedRun,
      config: { intervalMs: 60_000 },
    }).runOnce()

    expect(captured).toHaveLength(1)
    expect(captured[0]?.launch?.env?.[WRKQ_CAUSATION_REF_ENV]).toBe('jrun_parent')
  })
})
