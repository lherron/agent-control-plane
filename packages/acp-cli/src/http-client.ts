import type { DeliveryRequest, InterfaceBinding } from 'acp-core'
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
  }
}
