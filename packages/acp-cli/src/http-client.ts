import type {
  AdminAgent,
  AdminAgentProfile,
  AdminMembership,
  AdminProject,
  DeliveryRequest,
  InterfaceBinding,
  SystemEvent,
} from 'acp-core'
import { acpCliFetch } from './user-agent.js'

export const DEFAULT_ACP_SERVER_URL = 'http://127.0.0.1:18470'

export type FetchLike = (input: Request | string | URL, init?: RequestInit) => Promise<Response>

export type ListInterfaceBindingsResponse = {
  bindings: readonly InterfaceBinding[]
}

export type UpsertInterfaceBindingResponse = {
  binding: InterfaceBinding
}

export type CreateAgentPulpitMessageResponse = {
  idempotencyKey: string
  delivery: DeliveryRequest
}

export type CreateAgentResponse = {
  agent: AdminAgent
}

export type ListAgentsResponse = {
  agents: readonly AdminAgent[]
}

export type CreateProjectResponse = {
  project: AdminProject
}

export type ListProjectsResponse = {
  projects: readonly AdminProject[]
}

export type CreateMembershipResponse = {
  membership: AdminMembership
}

export type ListMembershipsResponse = {
  memberships: readonly AdminMembership[]
}

export type AppendSystemEventResponse = {
  event: SystemEvent
}

export type ListSystemEventsResponse = {
  events: readonly SystemEvent[]
}

export type AgentProfilePatchPayload = {
  displayColor?: string | null | undefined
  monogram?: string | null | undefined
  avatarUrl?: string | null | undefined
  tagline?: string | null | undefined
  role?: string | null | undefined
  defaultModel?: string | null | undefined
  vibe?: string[] | null | undefined
  specialties?: string[] | null | undefined
}

export type PatchAgentProfileResponse = {
  agent: { agentId: string; profile?: AdminAgentProfile | undefined }
}

export type AcpErrorBody = {
  error: {
    code: string
    message: string
    details?: Record<string, unknown> | undefined
  }
}

export interface AcpClient {
  listInterfaceBindings(input: {
    gatewayId?: string | undefined
    gatewayType?: string | undefined
    conversationRef?: string | undefined
    threadRef?: string | undefined
    projectId?: string | undefined
  }): Promise<ListInterfaceBindingsResponse>
  upsertInterfaceBinding(input: {
    actorAgentId?: string | undefined
    gatewayId: string
    gatewayType?: string | undefined
    conversationRef: string
    threadRef?: string | undefined
    projectId?: string | undefined
    sessionRef: {
      scopeRef: string
      laneRef?: string | undefined
    }
    status?: 'active' | 'disabled' | undefined
  }): Promise<UpsertInterfaceBindingResponse>
  createAgentPulpitMessage(input: {
    actorAgentId?: string | undefined
    bindingId?: string | undefined
    gatewayType?: string | undefined
    agentId?: string | undefined
    projectId?: string | undefined
    laneRef?: string | undefined
    senderScopeRef?: string | undefined
    text: string
    idempotencyKey: string
  }): Promise<CreateAgentPulpitMessageResponse>
  createAgent(input: {
    actorAgentId: string
    agentId: string
    displayName?: string | undefined
    homeDir?: string | undefined
    status: 'active' | 'disabled'
  }): Promise<CreateAgentResponse>
  listAgents(): Promise<ListAgentsResponse>
  getAgent(input: { agentId: string }): Promise<CreateAgentResponse>
  patchAgent(input: {
    actorAgentId: string
    agentId: string
    displayName?: string | undefined
    homeDir?: string | undefined
    status?: 'active' | 'disabled' | undefined
  }): Promise<CreateAgentResponse>
  createProject(input: {
    actorAgentId: string
    projectId: string
    displayName: string
    homeDir?: string | undefined
    rootDir?: string | undefined
  }): Promise<CreateProjectResponse>
  listProjects(): Promise<ListProjectsResponse>
  getProject(input: { projectId: string }): Promise<CreateProjectResponse>
  setProjectDefaultAgent(input: {
    actorAgentId: string
    projectId: string
    agentId: string
  }): Promise<CreateProjectResponse>
  addMembership(input: {
    actorAgentId: string
    projectId: string
    agentId: string
    role: 'coordinator' | 'implementer' | 'tester' | 'observer'
  }): Promise<CreateMembershipResponse>
  listMemberships(input: { projectId: string }): Promise<ListMembershipsResponse>
  appendSystemEvent(input: {
    projectId: string
    kind: string
    payload: Record<string, unknown>
    occurredAt: string
  }): Promise<AppendSystemEventResponse>
  listSystemEvents(input?: {
    projectId?: string | undefined
    kind?: string | undefined
    occurredAfter?: string | undefined
    occurredBefore?: string | undefined
  }): Promise<ListSystemEventsResponse>
  patchAgentProfile(input: {
    actorAgentId: string
    agentId: string
    profile: AgentProfilePatchPayload
  }): Promise<PatchAgentProfileResponse>
}

export class AcpClientHttpError extends Error {
  readonly status: number
  readonly body: unknown

  constructor(status: number, body: unknown) {
    super(resolveErrorMessage(status, body))
    this.name = 'AcpClientHttpError'
    this.status = status
    this.body = body
  }
}

export class AcpClientTransportError extends Error {
  constructor(message: string, options?: { cause?: unknown | undefined }) {
    super(message, options)
    this.name = 'AcpClientTransportError'
  }
}

function resolveErrorMessage(status: number, body: unknown): string {
  if (isAcpErrorBody(body)) {
    return body.error.message
  }
  if (typeof body === 'string' && body.trim().length > 0) {
    return body
  }
  return `request failed with status ${status}`
}

export function isAcpErrorBody(value: unknown): value is AcpErrorBody {
  return (
    typeof value === 'object' &&
    value !== null &&
    'error' in value &&
    typeof (value as { error?: unknown }).error === 'object' &&
    (value as { error?: { code?: unknown; message?: unknown } }).error !== null &&
    typeof (value as { error: { code?: unknown } }).error.code === 'string' &&
    typeof (value as { error: { message?: unknown } }).error.message === 'string'
  )
}

export function parseResponseText(text: string): unknown {
  if (text.length === 0) {
    return null
  }

  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

async function readBody(response: Response): Promise<unknown> {
  return parseResponseText(await response.text())
}

export function trimTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, '')
}

export type AcpRequestInput = {
  method: string
  path: string
  body?: unknown
  actorAgentId?: string | undefined
  headers?: Readonly<Record<string, string>> | undefined
}

export type AcpRequestOptions = {
  baseUrl: string
  actorAgentId?: string | undefined
  fetchImpl: FetchLike
}

export async function fetchAcpResponse(
  input: AcpRequestInput,
  options: AcpRequestOptions
): Promise<Response> {
  const headers = new Headers(input.headers)
  if (input.body !== undefined) {
    headers.set('content-type', 'application/json')
  }

  const actorAgentId = input.actorAgentId ?? options.actorAgentId
  if (actorAgentId !== undefined) {
    headers.set('x-acp-actor-agent-id', actorAgentId)
  }

  try {
    return await options.fetchImpl(`${options.baseUrl}${input.path}`, {
      method: input.method,
      headers,
      ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
    })
  } catch (error) {
    throw new AcpClientTransportError(`failed to reach ACP server at ${options.baseUrl}`, {
      cause: error,
    })
  }
}

export async function requestAcpJson<T>(
  input: AcpRequestInput,
  options: AcpRequestOptions
): Promise<T> {
  const response = await fetchAcpResponse(input, options)
  const body = await readBody(response)
  if (!response.ok) {
    throw new AcpClientHttpError(response.status, body)
  }

  return body as T
}

export async function requestAcpText(
  input: AcpRequestInput,
  options: AcpRequestOptions
): Promise<string> {
  const response = await fetchAcpResponse(input, options)
  const text = await response.text()
  if (!response.ok) {
    throw new AcpClientHttpError(response.status, parseResponseText(text))
  }

  return text
}

export function createHttpClient(
  options: {
    serverUrl?: string | undefined
    actorAgentId?: string | undefined
    fetchImpl?: FetchLike | undefined
  } = {}
): AcpClient {
  const baseUrl = trimTrailingSlashes(options.serverUrl ?? DEFAULT_ACP_SERVER_URL)
  const fetchImpl = options.fetchImpl ?? acpCliFetch

  async function request<T>(input: {
    method: string
    path: string
    body?: unknown
    actorAgentId?: string | undefined
  }): Promise<T> {
    return requestAcpJson<T>(input, {
      baseUrl,
      ...(options.actorAgentId !== undefined ? { actorAgentId: options.actorAgentId } : {}),
      fetchImpl,
    })
  }

  return {
    listInterfaceBindings(input) {
      const query = new URLSearchParams()
      if (input.gatewayId !== undefined) {
        query.set('gatewayId', input.gatewayId)
      }
      if (input.gatewayType !== undefined) {
        query.set('gatewayType', input.gatewayType)
      }
      if (input.conversationRef !== undefined) {
        query.set('conversationRef', input.conversationRef)
      }
      if (input.threadRef !== undefined) {
        query.set('threadRef', input.threadRef)
      }
      if (input.projectId !== undefined) {
        query.set('projectId', input.projectId)
      }

      const suffix = query.size > 0 ? `?${query.toString()}` : ''
      return request<ListInterfaceBindingsResponse>({
        method: 'GET',
        path: `/v1/interface/bindings${suffix}`,
      })
    },

    upsertInterfaceBinding(input) {
      return request<UpsertInterfaceBindingResponse>({
        method: 'POST',
        path: '/v1/interface/bindings',
        ...(input.actorAgentId !== undefined ? { actorAgentId: input.actorAgentId } : {}),
        body: {
          gatewayId: input.gatewayId,
          ...(input.gatewayType !== undefined ? { gatewayType: input.gatewayType } : {}),
          conversationRef: input.conversationRef,
          ...(input.threadRef !== undefined ? { threadRef: input.threadRef } : {}),
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
          sessionRef: {
            scopeRef: input.sessionRef.scopeRef,
            ...(input.sessionRef.laneRef !== undefined
              ? { laneRef: input.sessionRef.laneRef }
              : {}),
          },
          ...(input.status !== undefined ? { status: input.status } : {}),
        },
      })
    },

    createAgentPulpitMessage(input) {
      return request<CreateAgentPulpitMessageResponse>({
        method: 'POST',
        path: '/v1/agent-pulpit/messages',
        ...(input.actorAgentId !== undefined ? { actorAgentId: input.actorAgentId } : {}),
        body: {
          ...(input.bindingId !== undefined ? { bindingId: input.bindingId } : {}),
          ...(input.gatewayType !== undefined ? { gatewayType: input.gatewayType } : {}),
          ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
          ...(input.laneRef !== undefined ? { laneRef: input.laneRef } : {}),
          ...(input.senderScopeRef !== undefined ? { senderScopeRef: input.senderScopeRef } : {}),
          text: input.text,
          idempotencyKey: input.idempotencyKey,
        },
      })
    },

    createAgent(input) {
      return request<CreateAgentResponse>({
        method: 'POST',
        path: '/v1/admin/agents',
        actorAgentId: input.actorAgentId,
        body: {
          agentId: input.agentId,
          ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
          ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
          status: input.status,
          actor: { kind: 'agent', id: input.actorAgentId },
        },
      })
    },

    listAgents() {
      return request<ListAgentsResponse>({
        method: 'GET',
        path: '/v1/admin/agents',
      })
    },

    getAgent(input) {
      return request<CreateAgentResponse>({
        method: 'GET',
        path: `/v1/admin/agents/${encodeURIComponent(input.agentId)}`,
      })
    },

    patchAgent(input) {
      return request<CreateAgentResponse>({
        method: 'PATCH',
        path: `/v1/admin/agents/${encodeURIComponent(input.agentId)}`,
        actorAgentId: input.actorAgentId,
        body: {
          ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
          ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          actor: { kind: 'agent', id: input.actorAgentId },
        },
      })
    },

    createProject(input) {
      return request<CreateProjectResponse>({
        method: 'POST',
        path: '/v1/admin/projects',
        actorAgentId: input.actorAgentId,
        body: {
          projectId: input.projectId,
          displayName: input.displayName,
          ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
          ...(input.rootDir !== undefined ? { rootDir: input.rootDir } : {}),
          actor: { kind: 'agent', id: input.actorAgentId },
        },
      })
    },

    listProjects() {
      return request<ListProjectsResponse>({
        method: 'GET',
        path: '/v1/admin/projects',
      })
    },

    getProject(input) {
      return request<CreateProjectResponse>({
        method: 'GET',
        path: `/v1/admin/projects/${encodeURIComponent(input.projectId)}`,
      })
    },

    setProjectDefaultAgent(input) {
      return request<CreateProjectResponse>({
        method: 'POST',
        path: `/v1/admin/projects/${encodeURIComponent(input.projectId)}/default-agent`,
        actorAgentId: input.actorAgentId,
        body: {
          agentId: input.agentId,
          actor: { kind: 'agent', id: input.actorAgentId },
        },
      })
    },

    addMembership(input) {
      return request<CreateMembershipResponse>({
        method: 'POST',
        path: '/v1/admin/memberships',
        actorAgentId: input.actorAgentId,
        body: {
          projectId: input.projectId,
          agentId: input.agentId,
          role: input.role,
          actor: { kind: 'agent', id: input.actorAgentId },
        },
      })
    },

    listMemberships(input) {
      return request<ListMembershipsResponse>({
        method: 'GET',
        path: `/v1/admin/projects/${encodeURIComponent(input.projectId)}/memberships`,
      })
    },

    appendSystemEvent(input) {
      return request<AppendSystemEventResponse>({
        method: 'POST',
        path: '/v1/admin/system-events',
        body: {
          projectId: input.projectId,
          kind: input.kind,
          payload: input.payload,
          occurredAt: input.occurredAt,
        },
      })
    },

    listSystemEvents(input = {}) {
      const query = new URLSearchParams()
      if (input.projectId !== undefined) {
        query.set('projectId', input.projectId)
      }
      if (input.kind !== undefined) {
        query.set('kind', input.kind)
      }
      if (input.occurredAfter !== undefined) {
        query.set('occurredAfter', input.occurredAfter)
      }
      if (input.occurredBefore !== undefined) {
        query.set('occurredBefore', input.occurredBefore)
      }

      const suffix = query.size > 0 ? `?${query.toString()}` : ''
      return request<ListSystemEventsResponse>({
        method: 'GET',
        path: `/v1/admin/system-events${suffix}`,
      })
    },

    patchAgentProfile(input) {
      return request<PatchAgentProfileResponse>({
        method: 'PATCH',
        path: `/v1/admin/agents/${encodeURIComponent(input.agentId)}/profile`,
        actorAgentId: input.actorAgentId,
        body: {
          ...input.profile,
          actor: { kind: 'agent', id: input.actorAgentId },
        },
      })
    },
  }
}
