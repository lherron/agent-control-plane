import {
  AspcValidationError,
  validateAspcCatalogAgentInspectionRequest,
} from 'spaces-aspc-protocol'
import {
  agentCatalogResponseSchema,
  agentInspectionOutcomeSchema,
  agentInspectionRequestSchema,
} from 'spaces-aspc-protocol/agent-inspection'

import type { WorkClient } from '@wrkq/client'
import type { AdminStore } from 'acp-admin-store'
import type { AdminAgent } from 'acp-core'
import { type WrkqProjectRegistryEntry, resolveCanonicalProjectRoot } from 'hrc-core'
import type { AcpServerDeps } from '../deps.js'

import { AcpHttpError, json } from '../http.js'

import type { AgentInspectionAuthority } from '../deps.js'
import type { RouteContext, RouteHandler } from '../routing/route-context.js'

type CodedError = Error & {
  code?: unknown
  status?: unknown
  issues?: unknown
  details?: unknown
}

const MALFORMED_REQUEST_CODE = 'invalid_agent_inspection_request'
const PROTOCOL_FAILURE_CODE = 'agent_inspection_protocol_failure'
const PRODUCER_UNAVAILABLE_CODE = 'agent_inspection_producer_unavailable'

export type AgentInspectionProjectRootSources = {
  adminStore?: AdminStore | undefined
  loadRegistryProjects: () => Promise<readonly WrkqProjectRegistryEntry[]>
  env?: Record<string, string | undefined> | undefined
  cwd?: string | undefined
}

/**
 * Trusted ACP project-id resolver supplied to Agent Spaces at service startup.
 *
 * Resolves like a launch does: an explicit admin-store root wins, otherwise
 * HRC's placement rule (`resolveCanonicalProjectRoot`) over the wrkq project
 * registry (T-12021). Its sibling fallback is relative to a caller's cwd, and an
 * inspection request has no caller cwd: from the server's own checkout it would
 * walk an unknown id up into that checkout, and a process-wide root override
 * would answer every id with one root, so only registry and checkout-scan roots
 * are accepted. Anything else is undefined, which Agent Spaces answers with 404.
 */
export function createAgentInspectionProjectRootResolver(
  sources: AgentInspectionProjectRootSources
): (projectId: string) => Promise<string | undefined> {
  return async (projectId) => {
    if (!isPlainProjectId(projectId)) return undefined
    const project = sources.adminStore?.projects.get(projectId)
    const adminRoot = project?.rootDir ?? project?.homeDir
    if (adminRoot !== undefined) return adminRoot
    try {
      const resolved = resolveCanonicalProjectRoot(projectId, {
        env: sources.env ?? process.env,
        cwd: sources.cwd ?? process.cwd(),
        registryProjects: await sources.loadRegistryProjects(),
      })
      return resolved.source === 'wrkq-registry' || resolved.source === 'marker-scan'
        ? resolved.root
        : undefined
    } catch {
      return undefined
    }
  }
}

/** A project id names a project; it is never a path the caller supplies. */
function isPlainProjectId(projectId: string): boolean {
  return (
    projectId.length > 0 &&
    projectId !== '.' &&
    projectId !== '..' &&
    !projectId.includes('/') &&
    !projectId.includes('\\')
  )
}

/** The wrkq project registry (`wrkq.project.listView`), as HRC placement reads it. */
export async function loadWrkqProjectRegistry(
  client: WorkClient | undefined
): Promise<Awaited<ReturnType<WorkClient['wrkq']['project']['listView']>>['items']> {
  if (client === undefined) return []
  const projects: Awaited<ReturnType<WorkClient['wrkq']['project']['listView']>>['items'] = []
  let cursor: string | undefined
  // Bounded: a registry is tens of projects; an endless cursor is a server fault.
  for (let page = 0; page < 100; page += 1) {
    const view = await client.wrkq.project.listView(cursor === undefined ? {} : { cursor })
    projects.push(...view.items)
    cursor = view.next_cursor
    if (cursor === undefined || cursor.length === 0) break
  }
  return projects
}

function authorityFrom(context: RouteContext): AgentInspectionAuthority {
  const authority = context.deps.agentInspectionAuthority
  if (authority === undefined) {
    throw new AcpHttpError(
      503,
      PRODUCER_UNAVAILABLE_CODE,
      'Agent Spaces inspection authority is unavailable'
    )
  }
  return authority
}

function errorDetails(error: unknown): Record<string, unknown> | undefined {
  if (!(error instanceof Error)) return undefined
  const coded = error as CodedError
  const details: Record<string, unknown> = {}
  if (Array.isArray(coded.issues)) details['issues'] = coded.issues
  if (
    typeof coded.details === 'object' &&
    coded.details !== null &&
    !Array.isArray(coded.details)
  ) {
    Object.assign(details, coded.details)
  }
  return Object.keys(details).length === 0 ? undefined : details
}

function malformed(error: unknown, message = 'Agent inspection request is invalid'): never {
  throw new AcpHttpError(400, MALFORMED_REQUEST_CODE, message, errorDetails(error))
}

function validateCatalogRequest(url: URL): { projectId?: string | undefined } {
  for (const key of url.searchParams.keys()) {
    if (key !== 'projectId') malformed(undefined, `query parameter ${key} is not accepted`)
  }
  const projectIds = url.searchParams.getAll('projectId')
  if (projectIds.length > 1) malformed(undefined, 'projectId must be supplied at most once')
  const request = projectIds.length === 0 ? {} : { projectId: projectIds[0] }
  try {
    return validateAspcCatalogAgentInspectionRequest(request)
  } catch (error) {
    malformed(error)
  }
}

function producerError(error: unknown): never {
  if (error instanceof AcpHttpError) throw error
  if (error instanceof AspcValidationError) {
    throw new AcpHttpError(
      502,
      PROTOCOL_FAILURE_CODE,
      'Agent Spaces rejected the adapter protocol request',
      errorDetails(error)
    )
  }

  const coded = error instanceof Error ? (error as CodedError) : undefined
  const isProtocolFailure =
    typeof coded?.code === 'string' && coded.code.startsWith('INVALID_ASPC_')
  const status =
    typeof coded?.status === 'number' && [400, 404, 502, 503].includes(coded.status)
      ? coded.status
      : isProtocolFailure
        ? 502
        : 503
  const code =
    typeof coded?.code === 'string' && coded.code.length > 0
      ? coded.code
      : PRODUCER_UNAVAILABLE_CODE
  throw new AcpHttpError(
    status,
    code,
    error instanceof Error ? error.message : 'Agent Spaces inspection authority is unavailable',
    errorDetails(error)
  )
}

function parseCatalogOutcome(
  value: unknown,
  expectedProjectId: string | null
): ReturnType<typeof agentCatalogResponseSchema.parse> {
  try {
    const catalog = agentCatalogResponseSchema.parse(value)
    if (catalog.projectId !== expectedProjectId) {
      throw new Error('catalog projectId does not match the validated request')
    }
    return catalog
  } catch (error) {
    throw new AcpHttpError(
      502,
      PROTOCOL_FAILURE_CODE,
      'Agent Spaces returned an invalid catalog response',
      errorDetails(error)
    )
  }
}

function parseInspectionOutcome(
  value: unknown,
  expectedIdentity: unknown
): ReturnType<typeof agentInspectionOutcomeSchema.parse> {
  try {
    const outcome = agentInspectionOutcomeSchema.parse(value)
    if (
      outcome.ok &&
      JSON.stringify(outcome.inspection.identity) !== JSON.stringify(expectedIdentity)
    ) {
      throw new Error('inspection identity does not match the validated request')
    }
    return outcome
  } catch (error) {
    throw new AcpHttpError(
      502,
      PROTOCOL_FAILURE_CODE,
      'Agent Spaces returned an invalid inspection response',
      errorDetails(error)
    )
  }
}

/** Legacy admin profile output derives avatars from the same ASP roster. */
export async function withProfileAvatars(
  deps: AcpServerDeps,
  agents: AdminAgent[]
): Promise<AdminAgent[]> {
  const catalog =
    deps.agentInspectionAuthority === undefined
      ? undefined
      : parseCatalogOutcome(await deps.agentInspectionAuthority.catalogAgentInspection({}), null)
  const avatars = new Map(catalog?.agents.map((agent) => [agent.agentId, agent.avatarUrl]))
  return agents.map((agent) => {
    const { profile: storedProfile, ...rest } = agent
    const { avatarUrl: _legacyAvatar, ...profile } = storedProfile ?? {}
    const avatarUrl = avatars.get(agent.agentId)
    const derived = { ...profile, ...(avatarUrl === undefined ? {} : { avatarUrl }) }
    return { ...rest, ...(Object.keys(derived).length === 0 ? {} : { profile: derived }) }
  })
}

export const handleCatalogAgentInspection: RouteHandler = async (context) => {
  const request = validateCatalogRequest(context.url)
  try {
    const catalog = await authorityFrom(context).catalogAgentInspection(request)
    return json(parseCatalogOutcome(catalog, request.projectId ?? null))
  } catch (error) {
    producerError(error)
  }
}

export const handleInspectAgentSelection: RouteHandler = async (context) => {
  const agentId = context.params['agentId']
  if (agentId === undefined || agentId.length === 0) malformed(undefined, 'agentId is required')

  let body: unknown
  try {
    body = await context.request.json()
  } catch (error) {
    malformed(error, 'request body must be valid JSON')
  }
  const parsed = agentInspectionRequestSchema.safeParse(body)
  if (!parsed.success) malformed(parsed.error)
  if (parsed.data.identifiers.agentId !== agentId) {
    malformed(undefined, 'identifiers.agentId must match the route agentId')
  }

  try {
    const outcome = parseInspectionOutcome(
      await authorityFrom(context).inspectAgentSelection({ agentId, request: parsed.data }),
      parsed.data.identifiers
    )
    return json(outcome, outcome.ok ? 200 : 502)
  } catch (error) {
    producerError(error)
  }
}
