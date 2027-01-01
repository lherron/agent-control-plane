import type { DeliveryRequest, InterfaceSessionRef } from 'acp-core'
import type { Client, Message } from 'discord.js'
import { createDiscordAttachments, fetchMediaAttachments } from './attachments.js'
import { type BindingIndex, conversationRefToChannelId, threadRefToThreadId } from './bindings.js'
import { classifyDiscordError, isDiscordRateLimit, isDiscordWebhookGone } from './discord-errors.js'
import {
  type DiscordAgentMessageIdentity,
  type DiscordWebhookAvatar,
  avatarFor,
  formatSessionSubtext,
  identityFromSessionRef,
} from './identity.js'
import { type RenderOptions, extractImagesFromFrame, extractMediaRefsFromFrame } from './render.js'
import type { RenderFrame, UiHandle } from './types.js'
import type { createWebhookManager } from './webhooks.js'
import { buildProgressEditContent, planFinalDeliveryWrite } from './write-plan.js'

import { log } from './gateway-log.js'

async function buildFrameFilesPayload(frame: RenderFrame) {
  const imageAttachments = extractImagesFromFrame(frame)
  const mediaRefs = extractMediaRefsFromFrame(frame)
  const mediaFiles = await fetchMediaAttachments(mediaRefs, undefined)
  const discordFiles = [...createDiscordAttachments(imageAttachments), ...mediaFiles]
  return discordFiles.length > 0 ? { files: discordFiles } : {}
}

function defaultMessageIdentity(sessionRef: InterfaceSessionRef): DiscordAgentMessageIdentity {
  const identity = identityFromSessionRef(sessionRef)
  return {
    agentId: identity.agentId,
    subtext: formatSessionSubtext(sessionRef),
    avatarUrl: avatarFor(identity.agentId),
  }
}

function webhookIdentityPayload(identity: DiscordAgentMessageIdentity): {
  username: string
  avatarURL?: string | undefined
  webhookAvatar?: DiscordWebhookAvatar | undefined
} {
  return {
    username: identity.agentId,
    ...(identity.avatarUrl !== undefined ? { avatarURL: identity.avatarUrl } : {}),
    ...(identity.webhookAvatar !== undefined ? { webhookAvatar: identity.webhookAvatar } : {}),
  }
}

export class DiscordOutput {
  private agentPictures: ReadonlyMap<string, string> = new Map()
  constructor(
    private readonly options: {
      bindings: BindingIndex
      client: Client
      gatewayId: string
      maxChars: number
      renderOptions: RenderOptions
      /** The pictures the agents' profiles declare. Without it every picture is generated. */
      readAgentPictures?: (() => Promise<ReadonlyMap<string, string>>) | undefined
      webhooks: ReturnType<typeof createWebhookManager>
    }
  ) {}

  avatarForAgent = (agentId: string): string => avatarFor(agentId, this.agentPictures.get(agentId))

  /** Keeps the pictures it has when the kernel can't answer. */
  async refreshAgentAvatars(): Promise<void> {
    if (this.options.readAgentPictures === undefined) return
    try {
      this.agentPictures = await this.options.readAgentPictures()
    } catch (error) {
      log.warn('gw.discord.agent_pictures.unavailable', {
        message: "Could not read the agents' pictures from the kernel",
        trace: { gatewayId: this.options.gatewayId },
        err: { message: error instanceof Error ? error.message : String(error) },
      })
    }
  }

  private async resolveMessageIdentity(
    sessionRef: InterfaceSessionRef
  ): Promise<DiscordAgentMessageIdentity> {
    const identity = defaultMessageIdentity(sessionRef)
    return { ...identity, avatarUrl: this.avatarForAgent(identity.agentId) }
  }

  async deliverToDiscord(delivery: DeliveryRequest): Promise<void> {
    const binding = this.options.bindings.getBindingFor({
      conversationRef: delivery.conversationRef,
      ...(delivery.threadRef ? { threadRef: delivery.threadRef } : {}),
    })

    // Resolve agent identity from the delivery's sessionRef.
    const identity = await this.resolveMessageIdentity(delivery.sessionRef)
    const plan = planFinalDeliveryWrite({
      delivery,
      binding,
      identity,
      maxChars: this.options.maxChars,
      renderOptions: this.options.renderOptions,
    })

    // Always post through the webhook, so the message carries the agent's identity.
    // NEVER fall back to Rex for agent-originated content.
    const targetChannelId =
      threadRefToThreadId(delivery.threadRef) ??
      conversationRefToChannelId(delivery.conversationRef)
    if (!targetChannelId) {
      throw new Error(`Unsupported Discord conversationRef: ${delivery.conversationRef}`)
    }

    const filesPayload = await buildFrameFilesPayload(plan.frame)

    for (let index = 0; index < plan.chunks.length; index += 1) {
      const isLastChunk = index === plan.chunks.length - 1
      const chunkFiles = isLastChunk ? filesPayload : {}
      const chunkContent = plan.chunks[index] ?? ''
      try {
        await this.options.webhooks.send(targetChannelId, {
          content: chunkContent,
          ...webhookIdentityPayload(identity),
          ...chunkFiles,
        })
      } catch (error) {
        classifyDiscordError(error, 'send', { channelId: targetChannelId })
        throw error
      }
    }
  }

  async editPlaceholderProgress(
    ui: UiHandle & { kind: 'message'; webhookId: string },
    frame: RenderFrame,
    identity: DiscordAgentMessageIdentity
  ): Promise<{ ok: boolean; rateLimited: boolean; webhookGone: boolean }> {
    if (!ui.channelId) {
      return { ok: false, rateLimited: false, webhookGone: false }
    }

    const content = buildProgressEditContent({
      frame,
      identity,
      maxChars: Math.min(this.options.maxChars, 2000),
      maxLines: 12,
    })

    try {
      await this.options.webhooks.editMessageOnce(ui.channelId, ui.id, ui.webhookId, {
        content,
      })
      return { ok: true, rateLimited: false, webhookGone: false }
    } catch (error) {
      classifyDiscordError(error, 'edit', {
        channelId: ui.channelId,
        uiId: ui.id,
      })
      return {
        ok: false,
        rateLimited: isDiscordRateLimit(error),
        webhookGone: isDiscordWebhookGone(error),
      }
    }
  }

  async createPlaceholder(input: {
    message: Message
    channelId: string
    threadId?: string | undefined
    content: string
    sessionRef?: InterfaceSessionRef | undefined
  }): Promise<
    | (UiHandle & {
        kind: 'message'
        webhookId?: string
        identity?: DiscordAgentMessageIdentity
      })
    | undefined
  > {
    try {
      const promptPreview =
        input.content.length > 100 ? `${input.content.slice(0, 100)}…` : input.content

      if (input.sessionRef) {
        // Agent-originated: post via webhook with agent identity
        const identity = await this.resolveMessageIdentity(input.sessionRef)
        const sent = await this.options.webhooks.send(input.channelId, {
          content: `-# ${identity.subtext}\n⏳ **Processing:** ${promptPreview}`,
          ...webhookIdentityPayload(identity),
        })

        const webhook = await this.options.webhooks.getOrCreateWebhook(input.channelId)

        return {
          gatewayId: this.options.gatewayId,
          kind: 'message',
          id: sent.id,
          channelId: input.channelId,
          ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
          webhookId: webhook.id,
          identity,
        }
      }

      // No sessionRef means no agent identity. For bound channels this should
      // never happen (handleMessageCreate always passes binding.sessionRef).
      // Do NOT fall back to Rex — log and skip so we never post agent content
      // under the bot identity.
      log.warn('gw.discord.placeholder.no_session_ref', {
        message: 'createPlaceholder called without sessionRef; skipping to avoid Rex identity leak',
        trace: { gatewayId: this.options.gatewayId },
        data: { channelId: input.channelId },
      })
      return undefined
    } catch (error) {
      log.warn('gw.discord.placeholder.failed', {
        message: 'Failed to send placeholder',
        trace: { gatewayId: this.options.gatewayId },
        data: { channelId: input.channelId },
        err: {
          message: error instanceof Error ? error.message : String(error),
        },
      })
      return undefined
    }
  }

  async deletePlaceholder(
    ui: UiHandle & { kind: 'message'; webhookId?: string | undefined }
  ): Promise<void> {
    if (!ui.channelId) {
      return
    }

    try {
      if (ui.webhookId) {
        // Webhook-created placeholder: delete via the same webhook, which owns
        // the message; the bot user may lack Manage Messages for it.
        await this.options.webhooks.deleteMessage(ui.channelId, ui.id, ui.webhookId)
        return
      }
      const channel = await this.options.client.channels.fetch(ui.channelId)
      if (!channel || !channel.isTextBased() || !('messages' in channel)) {
        return
      }
      const message = await channel.messages.fetch(ui.id)
      if (message) {
        await message.delete()
      }
    } catch {
      // best-effort cleanup only
    }
  }

  async replyIngressFailure(message: Message, reason: string): Promise<void> {
    try {
      await message.reply(`⚠️ ${reason}`)
    } catch {
      // best-effort: never surface a secondary failure
    }
  }

  async failPlaceholder(
    ui: UiHandle & { kind: 'message'; webhookId?: string | undefined },
    reason: string
  ): Promise<boolean> {
    return this.editPlaceholderContent(ui, `⚠️ ${reason}`)
  }

  async noticePlaceholder(
    ui: UiHandle & {
      kind: 'message'
      webhookId?: string | undefined
      identity?: DiscordAgentMessageIdentity | undefined
    },
    content: string
  ): Promise<void> {
    if (!ui.channelId) return
    const rendered = ui.identity !== undefined ? `-# ${ui.identity.subtext}\n${content}` : content
    await this.editPlaceholderContent(ui, rendered)
  }

  private async editPlaceholderContent(
    ui: UiHandle & { kind: 'message'; webhookId?: string | undefined },
    content: string
  ): Promise<boolean> {
    if (!ui.channelId) return false
    try {
      if (ui.webhookId) {
        await this.options.webhooks.editMessage(ui.channelId, ui.id, ui.webhookId, { content })
        return true
      }
      const channel = await this.options.client.channels.fetch(ui.channelId)
      if (!channel || !channel.isTextBased() || !('messages' in channel)) return false
      const message = await channel.messages.fetch(ui.id)
      if (!message) return false
      await message.edit({ content })
      return true
    } catch {
      // Best-effort notices must never surface a secondary failure.
      return false
    }
  }
}
