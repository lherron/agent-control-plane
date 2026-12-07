import type {
  C2Host,
  Expect,
  Key,
  Receipt,
  Refusal,
  SendTarget,
  StartedSeat,
  Steer,
} from '@praesidium/c2-core'
import { HrcDomainError } from 'hrc-core'

import type { AcpHrcClient } from '../deps.js'
import { splitSessionRef } from './card-origins.js'

export type C2HrcCommandClient = Pick<
  AcpHrcClient,
  | 'actOnSessionAnnotation'
  | 'deleteSessionAnnotation'
  | 'deliverLiteralBySelector'
  | 'getSessionAttention'
  | 'putSessionAnnotation'
  | 'steer'
>

export type C2HrcCommandOptions = {
  /** The controller's own principal (D9), used when a write names none. */
  principal: string
  literalInputTimeoutMs: number
  openThreadSeat?:
    | ((scopeRef: string, requestId: string) => Promise<StartedSeat | Refusal>)
    | undefined
}

/** Bun's unix-socket connect failures: nothing reached HRC. */
function isUnreachable(error: unknown): boolean {
  if (error instanceof HrcDomainError) return false
  const code = (error as { code?: unknown } | null)?.code
  if (
    typeof code === 'string' &&
    /^(ECONNREFUSED|ENOENT|ECONNRESET_BEFORE_WRITE|FailedToOpenSocket|ConnectionRefused)$/.test(
      code
    )
  ) {
    return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return /ECONNREFUSED|ENOENT|FailedToOpenSocket|Unable to connect|ConnectionRefused|No such file/i.test(
    message
  )
}

function refusalOf(error: unknown): Refusal | undefined {
  if (error instanceof HrcDomainError) return { code: error.code, detail: error.detail }
  return undefined
}

function inputRefusal(error: unknown): Refusal {
  const refusal = refusalOf(error)
  if (refusal !== undefined) return refusal
  if (isUnreachable(error)) return { code: 'not_submitted', detail: { reason: 'hrc_unavailable' } }
  throw error
}

async function boundedHrcCall<T>(call: Promise<T>, what: string, timeoutMs: number): Promise<T> {
  call.catch(() => undefined)
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} did not answer within ${timeoutMs}ms`)),
      timeoutMs
    )
  })
  try {
    return await Promise.race([call, deadline])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Use HRC admission once. A missing run without an explicit rejection is uncertain. */
export async function steerC2Admission(
  client: Pick<C2HrcCommandClient, 'steer'>,
  target: SendTarget,
  text: string,
  principalRef: string,
  idempotencyKey: string,
  node: () => Promise<string>,
  timeoutMs: number
): Promise<Receipt | Refusal> {
  let reply: Awaited<ReturnType<C2HrcCommandClient['steer']>>
  try {
    reply = await boundedHrcCall(
      client.steer({
        target: target.sessionRef,
        body: text,
        origin: { principalRef },
        idempotencyKey,
      }),
      'HRC steer',
      timeoutMs
    )
  } catch (error) {
    return inputRefusal(error)
  }
  const r = reply as Record<string, unknown> & {
    disposition?: { type?: string; reason?: string }
  }
  const runId =
    typeof r['runId'] === 'string' && r['runId'] !== '' ? (r['runId'] as string) : undefined
  if (runId === undefined) {
    const type = r.disposition?.type
    const reason = typeof r['reason'] === 'string' ? (r['reason'] as string) : r.disposition?.reason
    if (r['admission'] === 'rejected' || type === 'rejected')
      return {
        code: 'not_submitted',
        detail: { reason: reason ?? 'rejected', submissionId: r['submissionId'] },
      }
    return {
      code: 'steer_uncertain',
      detail: { disposition: type ?? null, submissionId: r['submissionId'] },
    }
  }
  const receipt: Receipt = {
    node: await node(),
    sessionRef: target.sessionRef,
    hostSessionId:
      typeof r['hostSessionId'] === 'string'
        ? (r['hostSessionId'] as string)
        : target.hostSessionId,
    generation:
      typeof r['generation'] === 'number' ? (r['generation'] as number) : target.generation,
    runtimeId: typeof r['runtimeId'] === 'string' ? (r['runtimeId'] as string) : '',
    runId,
  }
  if (typeof r['status'] === 'string') receipt.status = r['status'] as string
  const effective = r['effectiveDoor']
  if (effective === 'steer' || effective === 'enqueue') {
    receipt.door = { effective }
    if (typeof r['downgradeReason'] === 'string')
      receipt.door.downgradeReason = r['downgradeReason'] as string
  }
  return receipt
}

function keyFields(key: Key) {
  const { scopeRef, laneRef } = splitSessionRef(key.sessionRef)
  return {
    scopeRef,
    laneRef,
    subject: key.subject,
    ...(key.generation !== undefined ? { generation: key.generation } : {}),
    ns: key.ns,
    kind: key.kind,
    id: key.id,
  }
}

export function createC2HrcCommands(
  client: C2HrcCommandClient,
  options: C2HrcCommandOptions,
  node: () => Promise<string>,
  freshen: (scopeRefs: readonly string[]) => void
): Pick<C2Host, 'put' | 'act' | 'delete' | 'send'> {
  async function write<T>(key: Key, run: () => Promise<T>): Promise<T | Refusal> {
    try {
      return await run()
    } catch (error) {
      const refusal = refusalOf(error)
      if (refusal !== undefined) return refusal
      if (isUnreachable(error))
        return { code: 'hrc_unavailable', detail: { reason: String(error) } }
      throw error
    } finally {
      // Settled either way: the next read re-reads this seat (and joins no earlier pass).
      freshen([splitSessionRef(key.sessionRef).scopeRef])
    }
  }

  /**
   * Card contract rev 5.2 §6 step 7: HRC's steer at admission (no `wait`). A runId is delivery. An explicit
   * rejection is definitive not_submitted with HRC's reason; any other reply without a runId (a cursorless
   * expired, cancelled or lost disposition) may have been applied, so it is an uncertain refusal: claims held,
   * no resend (Daedalus F1, EN-50789). No fallback to the fenced send.
   */
  async function sendSteer(
    target: SendTarget,
    text: string,
    principalRef: string,
    steer: Steer
  ): Promise<Receipt | Refusal> {
    const { scopeRef: scope, laneRef } = splitSessionRef(target.sessionRef)
    if (
      !steer.exact &&
      laneRef === 'main' &&
      /:task:W-\d+$/.test(scope) &&
      options.openThreadSeat
    ) {
      const state = await client.getSessionAttention({ scopeRef: scope, laneRef: 'main' })
      if (!state.runtimeLive) {
        // A thread seat is opened here, by its thread (closed-thread and ownership guards, fresh declaration), not
        // by the steer. A refusal the open returns started nothing, so it is definitive; an unknown outcome throws.
        const opened = await options.openThreadSeat(scope, steer.key)
        if ('code' in opened) {
          const detail =
            typeof opened.detail === 'object' && opened.detail !== null
              ? (opened.detail as Record<string, unknown>)
              : {}
          return {
            code: 'not_submitted',
            detail: {
              ...detail,
              reason: typeof detail['reason'] === 'string' ? detail['reason'] : opened.code,
              code: opened.code,
            },
          }
        }
      }
    }
    return steerC2Admission(
      client,
      target,
      text,
      principalRef,
      steer.key,
      node,
      options.literalInputTimeoutMs
    )
  }
  return {
    put(key: Key, body: object, expect?: Expect, as?: string) {
      return write(key, async () => {
        const result = await client.putSessionAnnotation(
          {
            ...keyFields(key),
            body: body as Record<string, unknown>,
            ...(expect !== undefined ? { expect } : {}),
          },
          { principalRef: as ?? options.principal }
        )
        return { updatedAt: result.annotation.updatedAt, created: result.created }
      })
    },
    act(key: Key, action: string, attributes: object, as?: string) {
      return write(key, async () =>
        client.actOnSessionAnnotation(
          { ...keyFields(key), action, attributes: attributes as Record<string, unknown> },
          { principalRef: as ?? options.principal }
        )
      )
    },
    delete(key: Key, expect?: Expect, as?: string) {
      return write(key, async () =>
        client.deleteSessionAnnotation(
          { ...keyFields(key), ...(expect !== undefined ? { expect } : {}) },
          { principalRef: as ?? options.principal }
        )
      )
    },
    async send(
      target: SendTarget,
      text: string,
      as?: string,
      steer?: Steer
    ): Promise<Receipt | Refusal> {
      // Rev 5.2 (T-13271): Lance's answer and compose are HRC's steer, keyed by the requestId, with no fences.
      if (steer !== undefined) return sendSteer(target, text, as ?? options.principal, steer)
      // HRC's literal-input route carries no principal; the receipt and the
      // ledger act around it carry `as` (agent:lance for phone actions).
      const call = client.deliverLiteralBySelector({
        selector: { sessionRef: target.sessionRef },
        text,
        enter: true,
        fences: {
          expectedHostSessionId: target.hostSessionId,
          expectedGeneration: target.generation,
        },
      })
      let delivered: Awaited<typeof call>
      try {
        delivered = await boundedHrcCall(call, 'HRC literal input', options.literalInputTimeoutMs)
      } catch (error) {
        return inputRefusal(error)
      }
      const receipt: Receipt = {
        node: await node(),
        sessionRef: delivered.sessionRef,
        hostSessionId: delivered.hostSessionId,
        generation: delivered.generation,
        runtimeId: delivered.runtimeId ?? '',
      }
      if (delivered.runId !== undefined) receipt.runId = delivered.runId
      if (delivered.status !== undefined) receipt.status = delivered.status
      return receipt
    },
  }
}
