import type { AttachmentRef } from 'acp-core'
import { type SessionRef, parseScopeRef } from 'agent-scope'
import type { HrcHarnessIntent, HrcRuntimeIntent, HrcTaskContext } from 'hrc-core'
import { fetchPlacementResolution } from './placement-resolution.js'

import type { ResolvedAcpServerDeps } from './deps.js'
import { notFound } from './http.js'
import {
  readOptionalPlainRecord as readOptionalRecord,
  readOptionalNonEmptyString as readOptionalString,
} from './internal/read-helpers.js'
import { isRecord } from './parsers/body.js'

// Narrow dependency surface for launch placement/intent resolution.
// Call sites without full ResolvedAcpServerDeps (queue + wake dispatchers)
// must still provide adminStore so admin-project-root lookups apply to cwd.
export type LaunchIntentDeps = Pick<
  ResolvedAcpServerDeps,
  'runtimeResolver' | 'agentRootResolver' | 'adminStore' | 'placementFetch'
>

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
  const resolvedProjectRoot = readOptionalString(resolvedPlacement, 'projectRoot')
  const adminProjectRoot = readAdminProjectRoot(deps, parsedScope.projectId)
  const projectRoot = adminProjectRoot ?? resolvedProjectRoot
  if (parsedScope.projectId !== undefined && projectRoot === undefined) {
    notFound(`project root not found for ${sessionRef.scopeRef}`, {
      scopeRef: sessionRef.scopeRef,
      laneRef: sessionRef.laneRef,
      projectId: parsedScope.projectId,
    })
  }
  const resolvedCwd = readOptionalString(resolvedPlacement, 'cwd')
  const cwd = projectRoot ?? resolvedCwd ?? agentRoot
  const fetchPlacement = deps.placementFetch ?? fetchPlacementResolution
  const daemonBundle = shouldRebuildDefaultBundle(resolvedBundle, adminProjectRoot)
    ? (
        await fetchPlacement({
          scopeRef: sessionRef.scopeRef,
          ...(adminProjectRoot !== undefined ? { projectRoot: adminProjectRoot } : {}),
          runMode: 'task',
        })
      ).bundle
    : undefined
  const bundle = daemonBundle ?? resolvedBundle ?? { kind: 'compose', compose: [] }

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

function readAdminProjectRoot(
  deps: LaunchIntentDeps,
  projectId: string | undefined
): string | undefined {
  if (projectId === undefined) {
    return undefined
  }

  // Defensive optional chaining: some test fixtures cast bare objects to
  // ResolvedAcpServerDeps without populating adminStore.
  const project = deps.adminStore?.projects.get(projectId)
  const rootDir = project?.homeDir ?? project?.rootDir
  return typeof rootDir === 'string' && rootDir.length > 0 ? rootDir : undefined
}

function shouldRebuildDefaultBundle(
  bundle: HrcRuntimeIntent['placement']['bundle'] | undefined,
  adminProjectRoot: string | undefined
): boolean {
  if (adminProjectRoot === undefined) {
    return false
  }

  return bundle === undefined || (bundle.kind === 'compose' && bundle.compose.length === 0)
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
