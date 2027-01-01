import type { AttachmentRef } from 'acp-core'
import { type SessionRef, parseScopeRef } from 'agent-scope'
import type { HrcHarnessIntent, HrcRuntimeIntent, HrcTaskContext } from 'hrc-core'

import type { ResolvedAcpServerDeps } from './deps.js'
import { notFound } from './http.js'
import {
  readOptionalPlainRecord as readOptionalRecord,
  readOptionalNonEmptyString as readOptionalString,
} from './internal/read-helpers.js'
import { isRecord } from './parsers/body.js'

// Narrow dependency surface for launch placement/intent resolution.
export type LaunchIntentDeps = Pick<ResolvedAcpServerDeps, 'runtimeResolver' | 'agentRootResolver'>

export async function resolveLaunchIntent(
  deps: LaunchIntentDeps,
  sessionRef: SessionRef,
  options: {
    initialPrompt?: string | undefined
    attachments?: AttachmentRef[] | undefined
    taskContext?: HrcTaskContext | undefined
    /**
     * Extra environment variables injected into the launched runtime via
     * intent.launch.env, e.g. a participant's TRUSTED actor/role binding
     * (WRKF_BOUND_ACTOR/ROLE) and task so the agent can call `wrkf` directly as
     * itself without being able to impersonate (paired with wrkq T-03777 E2).
     * Merged over any placement env.
     */
    env?: Record<string, string> | undefined
  } = {}
): Promise<HrcRuntimeIntent> {
  const placement = await resolveLaunchPlacement(deps, sessionRef)
  const harness = readLaunchHarness(placement)

  return {
    placement,
    ...(harness !== undefined ? { harness } : {}),
    ...(options.initialPrompt !== undefined ? { initialPrompt: options.initialPrompt } : {}),
    ...(options.attachments !== undefined ? { attachments: options.attachments } : {}),
    ...(options.taskContext !== undefined ? { taskContext: options.taskContext } : {}),
    ...(options.env !== undefined ? { launch: { env: options.env } } : {}),
  } as HrcRuntimeIntent
}

async function resolveLaunchPlacement(
  deps: LaunchIntentDeps,
  sessionRef: SessionRef
): Promise<HrcRuntimeIntent['placement']> {
  const resolvedPlacement = deps.runtimeResolver
    ? await deps.runtimeResolver(sessionRef)
    : undefined
  const parsedScope = parseScopeRef(sessionRef.scopeRef)
  const fallbackAgentRoot = deps.agentRootResolver
    ? await deps.agentRootResolver({ agentId: parsedScope.agentId, sessionRef })
    : undefined

  const agentRoot = readOptionalString(resolvedPlacement, 'agentRoot') ?? fallbackAgentRoot
  if (agentRoot === undefined) {
    notFound(`runtime placement not found for ${sessionRef.scopeRef}`, {
      scopeRef: sessionRef.scopeRef,
      laneRef: sessionRef.laneRef,
    })
  }

  const rawCorrelation = readOptionalRecord(resolvedPlacement, 'correlation')
  const resolvedBundle = readOptionalBundle(resolvedPlacement)
  const projectRoot = readOptionalString(resolvedPlacement, 'projectRoot')
  if (parsedScope.projectId !== undefined && projectRoot === undefined) {
    notFound(`project root not found for ${sessionRef.scopeRef}`, {
      scopeRef: sessionRef.scopeRef,
      laneRef: sessionRef.laneRef,
      projectId: parsedScope.projectId,
    })
  }
  const resolvedCwd = readOptionalString(resolvedPlacement, 'cwd')
  const cwd = projectRoot ?? resolvedCwd ?? agentRoot
  const bundle = resolvedBundle ?? { kind: 'compose', compose: [] }

  return {
    ...(resolvedPlacement ?? {}),
    agentRoot,
    ...(projectRoot !== undefined ? { projectRoot } : {}),
    cwd,
    runMode: readOptionalString(resolvedPlacement, 'runMode') ?? 'task',
    bundle,
    correlation: {
      ...(rawCorrelation ?? {}),
      sessionRef,
    },
  } as HrcRuntimeIntent['placement']
}

function readLaunchHarness(placement: unknown): HrcHarnessIntent | undefined {
  const record = isRecord(placement) ? placement : undefined
  const harness = readOptionalRecord(record, 'harness')
  const provider = harness?.['provider']
  const interactive = harness?.['interactive']
  if ((provider !== 'anthropic' && provider !== 'openai') || typeof interactive !== 'boolean') {
    return undefined
  }

  return {
    provider,
    interactive,
    ...(typeof harness?.['model'] === 'string' ? { model: harness['model'] } : {}),
    ...(harness?.['yolo'] === true ? { yolo: true } : {}),
  }
}

function readOptionalBundle(
  placement: Record<string, unknown> | undefined
): HrcRuntimeIntent['placement']['bundle'] | undefined {
  const bundle = readOptionalRecord(placement, 'bundle')
  if (bundle === undefined || typeof bundle['kind'] !== 'string') {
    return undefined
  }

  return bundle as HrcRuntimeIntent['placement']['bundle']
}
