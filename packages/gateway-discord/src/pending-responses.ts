import type { InterfaceSessionRef } from 'acp-core'
import type { Client } from 'discord.js'
import { type adaptHrcLifecycleEvent, canonicalSessionRefFromEvent } from './hrc-event-adapter.js'
import type { DiscordAgentMessageIdentity } from './identity.js'
import type { RunState } from './session-events-manager.js'
import type { RenderFrame, UiHandle } from './types.js'

import type { DiscordOutput } from './discord-output.js'
import { canonicalSessionRefString } from './discord-session-ref.js'
import { log } from './gateway-log.js'
import type { LedgerInFlight } from './ledger-responses.js'

const PENDING_PLACEHOLDER_TIMEOUT_MS = 300_000
export type PendingPlaceholder = {
  ui: UiHandle & { kind: 'message' }
  sessionRef: string
  projectId: string
  pendingSince: number
  claimedHrcRunId?: string | undefined
  identity?: DiscordAgentMessageIdentity | undefined
  promptPreview?: string | undefined
  pendingTimeout: ReturnType<typeof setTimeout>
  runTimeout: ReturnType<typeof setTimeout>
  typingTimer?: ReturnType<typeof setInterval> | undefined
  flushTimer?: ReturnType<typeof setTimeout> | undefined
  disableTimer?: ReturnType<typeof setTimeout> | undefined
  pendingFrame?: RenderFrame | undefined
  pendingRun?: RunState | undefined
  cancelRequested?: boolean | undefined
  cancelDispatching?: boolean | undefined
  cancelActorId?: string | undefined
  editDisabled: boolean
  webhookGone: boolean
  lastSuccessfulEditAt: number
  ledgerInFlight?: LedgerInFlight | undefined
}

export function eventTimestampIsClaimable(input: {
  pendingSince: number
  eventTs?: string | undefined
}): boolean {
  if (input.eventTs === undefined || input.eventTs.trim().length === 0) {
    return false
  }

  const eventMs = Date.parse(input.eventTs)
  if (!Number.isFinite(eventMs)) {
    return false
  }

  return input.pendingSince <= eventMs
}

export class PendingResponses {
  private readonly pendingPlaceholdersBySessionRef = new Map<string, PendingPlaceholder[]>()
  readonly activePlaceholdersByMessageId = new Map<string, PendingPlaceholder>()
  constructor(
    private readonly options: {
      client: Client
      ensureLiveSubscriptionForSessionRef: (sessionRef: string, projectId: string) => void
      failPlaceholder: DiscordOutput['failPlaceholder']
      gatewayId: string
      liveProgressTimeoutMs: number
      releaseRun: (sessionRef: string, runId: string) => void
      retireLedgerInFlight: (
        inFlight: LedgerInFlight,
        reason: string,
        options: { notice?: string }
      ) => Promise<boolean>
      typingRefreshMs: number
    }
  ) {}

  clear(): void {
    for (const placeholders of this.pendingPlaceholdersBySessionRef.values()) {
      for (const placeholder of placeholders) this.clearPlaceholderTimers(placeholder)
    }
    this.pendingPlaceholdersBySessionRef.clear()
    this.activePlaceholdersByMessageId.clear()
  }

  registerPendingPlaceholder(input: {
    placeholder: UiHandle & {
      kind: 'message'
      webhookId?: string
      identity?: DiscordAgentMessageIdentity
    }
    sessionRef: InterfaceSessionRef
    projectId: string
    promptPreview: string
  }): PendingPlaceholder {
    const sessionRef = canonicalSessionRefString(input.sessionRef)
    const pending: PendingPlaceholder = {
      ui: input.placeholder,
      sessionRef,
      projectId: input.projectId,
      pendingSince: Date.now(),
      identity: input.placeholder.identity,
      promptPreview: input.promptPreview,
      pendingTimeout: setTimeout(() => {
        log.warn('gw.live_progress.pending_timeout', {
          message: 'Pending placeholder was not claimed by any HRC run',
          trace: { gatewayId: this.options.gatewayId, projectId: input.projectId },
          data: { sessionRef, timeoutMs: PENDING_PLACEHOLDER_TIMEOUT_MS },
        })
        if (pending.ledgerInFlight !== undefined) {
          void this.options.retireLedgerInFlight(pending.ledgerInFlight, 'pending_timeout', {
            notice: `Reply timed out before an agent run started — full details: wrkc show ${pending.ledgerInFlight.inputEnvelopeId}`,
          })
        } else {
          this.removePendingPlaceholder(pending, 'pending_timeout')
          void this.options.failPlaceholder(
            pending.ui,
            `ACP did not answer within ${PENDING_PLACEHOLDER_TIMEOUT_MS / 1000}s, and no HRC progress events reached Discord.`
          )
        }
      }, PENDING_PLACEHOLDER_TIMEOUT_MS),
      runTimeout: setTimeout(() => {
        log.warn('gw.live_progress.run_timeout', {
          message: 'Live progress run timed out before turn_end',
          trace: { gatewayId: this.options.gatewayId, projectId: input.projectId },
          data: {
            sessionRef,
            claimedHrcRunId: pending.claimedHrcRunId,
            timeoutMs: this.options.liveProgressTimeoutMs,
          },
        })
        if (pending.ledgerInFlight !== undefined) {
          void this.options.retireLedgerInFlight(pending.ledgerInFlight, 'run_timeout', {
            notice: `Reply timed out before completion — full details: wrkc show ${pending.ledgerInFlight.inputEnvelopeId}`,
          })
        } else {
          this.removePendingPlaceholder(pending, 'run_timeout')
          void this.options.failPlaceholder(pending.ui, 'Reply timed out before completion.')
        }
      }, this.options.liveProgressTimeoutMs),
      editDisabled: false,
      webhookGone: false,
      lastSuccessfulEditAt: 0,
    }

    const list = this.pendingPlaceholdersBySessionRef.get(sessionRef) ?? []
    list.push(pending)
    this.pendingPlaceholdersBySessionRef.set(sessionRef, list)
    this.activePlaceholdersByMessageId.set(input.placeholder.id, pending)
    this.options.ensureLiveSubscriptionForSessionRef(sessionRef, input.projectId)

    const typingTargetId = input.placeholder.threadId ?? input.placeholder.channelId
    if (typingTargetId !== undefined) {
      pending.typingTimer = this.startTypingLoop(typingTargetId, sessionRef, input.projectId)
    }

    return pending
  }

  private startTypingLoop(
    channelId: string,
    sessionRef: string,
    projectId: string
  ): ReturnType<typeof setInterval> {
    void this.sendTypingPing(channelId, sessionRef, projectId)
    return setInterval(() => {
      void this.sendTypingPing(channelId, sessionRef, projectId)
    }, this.options.typingRefreshMs)
  }

  private async sendTypingPing(
    channelId: string,
    sessionRef: string,
    projectId: string
  ): Promise<void> {
    try {
      const channel = await this.options.client.channels.fetch(channelId)
      if (!channel || typeof (channel as { sendTyping?: unknown }).sendTyping !== 'function') {
        return
      }
      await (channel as { sendTyping: () => Promise<unknown> }).sendTyping()
      log.info('gw.discord.typing.refresh', {
        trace: { gatewayId: this.options.gatewayId, projectId },
        data: { channelId, sessionRef },
      })
    } catch (error) {
      log.warn('gw.discord.typing.error', {
        trace: { gatewayId: this.options.gatewayId, projectId },
        data: { channelId, sessionRef },
        err: {
          message: error instanceof Error ? error.message : String(error),
        },
      })
    }
  }

  removePendingPlaceholder(placeholder: PendingPlaceholder, reason: string): void {
    const list = this.pendingPlaceholdersBySessionRef.get(placeholder.sessionRef)
    if (list !== undefined) {
      const next = list.filter((item) => item !== placeholder)
      if (next.length > 0) {
        this.pendingPlaceholdersBySessionRef.set(placeholder.sessionRef, next)
      } else {
        this.pendingPlaceholdersBySessionRef.delete(placeholder.sessionRef)
      }
    }

    this.activePlaceholdersByMessageId.delete(placeholder.ui.id)

    if (placeholder.claimedHrcRunId !== undefined) {
      this.options.releaseRun(placeholder.sessionRef, placeholder.claimedHrcRunId)
    }

    this.clearPlaceholderTimers(placeholder)
    log.debug('gw.live_progress.placeholder_removed', {
      trace: { gatewayId: this.options.gatewayId, projectId: placeholder.projectId },
      data: {
        reason,
        sessionRef: placeholder.sessionRef,
        claimedHrcRunId: placeholder.claimedHrcRunId,
      },
    })
  }

  private clearPlaceholderTimers(placeholder: PendingPlaceholder): void {
    clearTimeout(placeholder.pendingTimeout)
    clearTimeout(placeholder.runTimeout)
    if (placeholder.typingTimer) {
      clearInterval(placeholder.typingTimer)
      placeholder.typingTimer = undefined
    }
    if (placeholder.flushTimer) {
      clearTimeout(placeholder.flushTimer)
      placeholder.flushTimer = undefined
    }
    if (placeholder.disableTimer) {
      clearTimeout(placeholder.disableTimer)
      placeholder.disableTimer = undefined
    }
  }

  claimPendingPlaceholder(
    subscription: { sessionRef: string; claimedHrcRunIds: Set<string> },
    event: Parameters<typeof adaptHrcLifecycleEvent>[0] & {
      ts?: string | undefined
      laneRef?: string | undefined
    }
  ): PendingPlaceholder | undefined {
    const hrcRunId = event.runId?.trim()
    const eventSessionRef = canonicalSessionRefFromEvent(event)
    if (!hrcRunId || eventSessionRef !== subscription.sessionRef) {
      return undefined
    }

    const pending = this.pendingPlaceholdersBySessionRef.get(subscription.sessionRef) ?? []
    const placeholder = pending.find(
      (candidate) =>
        candidate.claimedHrcRunId === undefined &&
        eventTimestampIsClaimable({
          pendingSince: candidate.pendingSince,
          eventTs: event.ts,
        })
    )
    if (placeholder === undefined) {
      return undefined
    }

    placeholder.claimedHrcRunId = hrcRunId
    subscription.claimedHrcRunIds.add(hrcRunId)
    clearTimeout(placeholder.pendingTimeout)
    log.debug('gw.live_progress.run_claimed', {
      trace: {
        gatewayId: this.options.gatewayId,
        projectId: placeholder.projectId,
        runId: hrcRunId,
      },
      data: {
        sessionRef: subscription.sessionRef,
      },
    })
    return placeholder
  }

  findPlaceholderByHrcRunId(sessionRef: string, hrcRunId: string): PendingPlaceholder | undefined {
    return this.pendingPlaceholdersBySessionRef
      .get(sessionRef)
      ?.find((placeholder) => placeholder.claimedHrcRunId === hrcRunId)
  }
}
