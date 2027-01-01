import { parseScopeRef } from 'agent-scope'
import { HrcDomainError, type HrcErrorCode } from 'hrc-core'
import type { StartRuntimeResponse, SummonSeatRequest, SummonSeatResponse } from 'hrc-core'
import type { AcpHrcClient } from '../../src/deps.js'
import type { MobileImageInputStore } from '../../src/mobile-image-input-store.js'
import { type WiredServerFixture, withWiredServer } from './wired-server.js'

export const BASE_SCOPE_REF = 'agent:mable:project:hrc-runtime:task:primary'
const CLAIMED_SCOPE_REF = 'agent:mable:project:hrc-runtime:task:primary-nova'
export const BASE_SESSION_REF = `${BASE_SCOPE_REF}/lane:main`
export const CLAIMED_SESSION_REF = `${CLAIMED_SCOPE_REF}/lane:main`
export const REQUEST_ID = 'ios-press-01879d8f'

/** What HRC answers a summon with: the keys of T-18447's live-start.json. */
export function summoned(request: SummonSeatRequest, replayed = false): SummonSeatResponse {
  const sessionRef = request.confirmed_task_id
    ? request.session_ref.replace(/:task:.*$/, `:task:${request.confirmed_task_id}/lane:main`)
    : request.fresh
      ? CLAIMED_SESSION_REF
      : request.session_ref
  const scopeRef = sessionRef.slice(0, sessionRef.indexOf('/lane:'))
  const sent = request.body !== undefined || request.images !== undefined
  return {
    session_ref: sessionRef,
    host_session_id: 'hsid-mobile-new-session',
    runtime_id: 'rt-mobile-new-session',
    status: 'busy',
    replayed,
    ...(request.provision ? { summon_directives: request.provision } : {}),
    hrc: {
      runtimeId: 'rt-mobile-new-session',
      hostSessionId: 'hsid-mobile-new-session',
      transport: 'hrcpty',
      status: 'busy',
      supportsInFlightInput: true,
      ...(sent
        ? {
            initialPrompt: replayed
              ? { delivered: false, reason: 'runtime_reused' }
              : { delivered: true, runId: 'run-first', submissionId: 'submission-first' },
          }
        : {}),
      claim: {
        identity: parseScopeRef(scopeRef),
        slot: scopeRef.slice(scopeRef.lastIndexOf(':task:') + ':task:'.length),
        scopeRef,
        sessionRef,
        hostSessionId: 'hsid-mobile-new-session',
        idempotencyKey: `hrc-kernel-summon-${request.request_id}`,
        replayed,
      },
    } as StartRuntimeResponse,
  }
}

/** A refusal of the start route, as summon passes it on. */
export function summonRefusal(
  code: string,
  detail?: Record<string, unknown>,
  httpStatus = 409
): HrcDomainError {
  const message = `HRC detail for ${code}`
  return new HrcDomainError(
    code as HrcErrorCode,
    message,
    { hrc_code: code, message, ...(detail ? { detail } : {}) },
    httpStatus
  )
}

/** An HRC that knows one call. Anything else the handler tries fails the test. */
export function createMobileSessionHrcClient(
  reply: (request: SummonSeatRequest, call: number) => SummonSeatResponse = (request, call) =>
    summoned(request, call > 0)
): { client: AcpHrcClient; summons: SummonSeatRequest[] } {
  const summons: SummonSeatRequest[] = []
  const client = {
    summonSeat: async (request: SummonSeatRequest) => {
      summons.push(request)
      return reply(request, summons.length - 1)
    },
  } as unknown as AcpHrcClient
  return { client, summons }
}

const MOBILE_BODY = {
  agentId: 'mable',
  projectId: 'hrc-runtime',
  requestId: REQUEST_ID,
}

export function withMobileSessionServer(
  run: (fixture: {
    post(overrides?: Record<string, unknown>): Promise<Response>
    json: WiredServerFixture['json']
  }) => Promise<void>,
  hrcClient: AcpHrcClient,
  mobileImageInputStore?: MobileImageInputStore
): Promise<void> {
  return withWiredServer(
    ({ request, json }) =>
      run({
        post: (overrides) =>
          request({
            method: 'POST',
            path: '/v1/mobile/sessions',
            body: { ...MOBILE_BODY, ...overrides },
          }),
        json,
      }),
    { hrcClient, ...(mobileImageInputStore ? { mobileImageInputStore } : {}) }
  )
}
