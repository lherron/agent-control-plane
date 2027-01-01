import { expect } from 'bun:test'

import type { WorkClient } from '@wrkq/client'
import { openInterfaceStore } from 'acp-interface-store'
import { GatewayDiscordApp } from '../app.js'

type FakeDiscordFile = {
  name?: string | undefined
  description?: string | null | undefined
}

export type FakeSendPayload = {
  content: string
  reply?: { messageReference: string } | undefined
  files?: FakeDiscordFile[] | undefined
  username?: string | undefined
  avatarURL?: string | undefined
  avatar_url?: string | undefined
}

export class FakeSentMessage {
  readonly edits: FakeSendPayload[] = []
  deleted = false

  constructor(
    readonly id: string,
    readonly channelId: string,
    public content: string
  ) {}

  async edit(input: string | FakeSendPayload): Promise<this> {
    const payload = typeof input === 'string' ? { content: input } : input
    this.content = payload.content
    this.edits.push(payload)
    return this
  }

  async delete(): Promise<void> {
    this.deleted = true
  }
}

export class FakeWebhook {
  readonly sent: Array<FakeSendPayload & { message: FakeSentMessage }> = []
  readonly edits: Array<{ messageId: string; payload: FakeSendPayload }> = []
  readonly failedEdits: Array<{ messageId: string; payload: FakeSendPayload; error: unknown }> = []
  failNextEditWith: unknown | undefined
  private nextId = 1

  constructor(
    readonly id: string,
    readonly token: string,
    readonly name: string,
    readonly channelId: string
  ) {}

  async send(input: string | FakeSendPayload): Promise<FakeSentMessage> {
    const payload = typeof input === 'string' ? { content: input } : input
    const message = new FakeSentMessage(`wh_${this.nextId++}`, this.channelId, payload.content)
    this.sent.push({ ...payload, message })
    return message
  }

  async editMessage(messageId: string, input: string | FakeSendPayload): Promise<FakeSentMessage> {
    const payload = typeof input === 'string' ? { content: input } : input
    if (this.failNextEditWith !== undefined) {
      const error = this.failNextEditWith
      this.failNextEditWith = undefined
      this.failedEdits.push({ messageId, payload, error })
      throw error
    }

    this.edits.push({ messageId, payload })
    return new FakeSentMessage(messageId, this.channelId, payload.content)
  }
}

export class FakeChannel {
  readonly sent: Array<FakeSendPayload & { message: FakeSentMessage }> = []
  readonly webhooks = new Map<string, FakeWebhook>()
  readonly messages = {
    fetch: async (id: string) => this.messageById.get(id) ?? null,
  }
  readonly typingPings: number[] = []

  private nextId = 1
  private readonly messageById = new Map<string, FakeSentMessage>()

  constructor(readonly id: string) {}

  isTextBased(): true {
    return true
  }

  isThread(): false {
    return false
  }

  async sendTyping(): Promise<void> {
    this.typingPings.push(Date.now())
  }

  async send(input: string | FakeSendPayload): Promise<FakeSentMessage> {
    const payload = typeof input === 'string' ? { content: input } : input
    const message = new FakeSentMessage(`m${this.nextId++}`, this.id, payload.content)
    this.sent.push({ ...payload, message })
    this.messageById.set(message.id, message)
    return message
  }

  async fetchWebhooks(): Promise<Map<string, FakeWebhook>> {
    return this.webhooks
  }

  async createWebhook(options: { name: string }): Promise<FakeWebhook> {
    const webhook = new FakeWebhook(
      `webhook_${this.webhooks.size + 1}`,
      `token_${this.webhooks.size + 1}`,
      options.name,
      this.id
    )
    this.webhooks.set(webhook.id, webhook)
    return webhook
  }
}

export class FakeClient {
  readonly channels = {
    fetch: async (id: string) => this.channelMap.get(id) ?? null,
  }

  readonly user = { id: 'bot-user', tag: 'bot#0001' }
  private readonly channelMap = new Map<string, FakeChannel>()

  addChannel(channel: FakeChannel): void {
    this.channelMap.set(channel.id, channel)
  }

  on(): void {}
  off(): void {}
  once(): void {}
  destroy(): void {}
}

export type LiveProgressHarness = {
  app: GatewayDiscordApp
  channel: FakeChannel
  client: FakeClient
  eventRequests: URL[]
  interfaceMessages: unknown[]
  /** T-12177: POST /v1/interface/ledger-inputs/:envelopeId/cancel calls. */
  ledgerCancels: Array<{ envelopeId: string; body: Record<string, unknown> }>
  emit: (event: Record<string, unknown>) => void
  closeEvents: () => void
  /** The seat's answer in the room, as the ledger egress hands it to Discord. */
  reply: (text: string) => Promise<void>
  inboundMessage: () => never
  webhook: () => FakeWebhook
}

const encoder = new TextEncoder()
const LIVE_PROGRESS_HRC_TAIL = 100

export function createRateLimitError(): Error & { status: number; retryAfter: number } {
  const error = new Error('rate limited') as Error & { status: number; retryAfter: number }
  error.status = 429
  error.retryAfter = 0
  return error
}

export function createLiveProgressHarness(
  options: {
    interfaceMessageResponse?: (ingressCount: number) => Record<string, unknown>
    beforeInterfaceMessageResponse?: () => Promise<void>
    typingRefreshMs?: number
    ledgerCancelResponse?: (envelopeId: string) => Response | Promise<Response>
  } = {}
): LiveProgressHarness {
  const channel = new FakeChannel('chan_live_progress')
  const client = new FakeClient()
  client.addChannel(channel)

  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined
  const pendingEvents: string[] = []
  const eventRequests: URL[] = []
  const interfaceMessages: unknown[] = []
  const ledgerCancels: LiveProgressHarness['ledgerCancels'] = []
  let ingressCount = 0

  const enqueue = (line: string) => {
    if (streamController) {
      streamController.enqueue(encoder.encode(line))
    } else {
      pendingEvents.push(line)
    }
  }

  const fetchImpl = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(String(input), init)
    const url = new URL(request.url)

    if (url.pathname === '/v1/interface/bindings') {
      return Response.json({
        bindings: [
          {
            bindingId: 'ifb_live_progress',
            gatewayId: 'discord_prod',
            conversationRef: 'channel:chan_live_progress',
            scopeRef: 'agent:smokey:project:agent-spaces',
            laneRef: 'main',
            sessionRef: {
              scopeRef: 'agent:smokey:project:agent-spaces',
              laneRef: 'main',
            },
            projectId: 'agent-spaces',
            status: 'active',
            createdAt: '2026-05-06T19:00:00.000Z',
            updatedAt: '2026-05-06T19:00:00.000Z',
          },
        ],
      })
    }

    if (url.pathname === '/v1/interface/messages') {
      expect(request.method).toBe('POST')
      interfaceMessages.push(await request.clone().json())
      ingressCount += 1
      await options.beforeInterfaceMessageResponse?.()
      return Response.json(
        options.interfaceMessageResponse?.(ingressCount) ?? {
          currentState: {
            delivery: 'collaboration_ledger',
            roomUuid: 'room_live_progress',
            roomKey: 'R-00001',
            envelopeId: `EN-${ingressCount}`,
          },
        },
        { status: 201 }
      )
    }

    const ledgerCancelMatch = url.pathname.match(
      /^\/v1\/interface\/ledger-inputs\/([^/]+)\/cancel$/
    )
    if (ledgerCancelMatch !== null) {
      expect(request.method).toBe('POST')
      const envelopeId = decodeURIComponent(ledgerCancelMatch[1] ?? '')
      ledgerCancels.push({
        envelopeId,
        body: (await request.clone().json()) as Record<string, unknown>,
      })
      return (
        (await options.ledgerCancelResponse?.(envelopeId)) ??
        Response.json({ outcome: 'interrupted', node: 'max3', runtimeId: 'rt_live_progress' })
      )
    }

    if (url.pathname === '/v1/session-refs/events') {
      eventRequests.push(url)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller
          while (pendingEvents.length > 0) {
            const pending = pendingEvents.shift()
            if (pending !== undefined) {
              controller.enqueue(encoder.encode(pending))
            }
          }
        },
        cancel() {
          streamController = undefined
        },
      })
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/x-ndjson' },
      })
    }

    return new Response('not found', { status: 404 })
  }

  const app = new GatewayDiscordApp({
    acpBaseUrl: 'http://acp.test',
    gatewayId: 'discord_prod',
    client: client as never,
    fetchImpl,
    ...(options.typingRefreshMs !== undefined ? { typingRefreshMs: options.typingRefreshMs } : {}),
    // The app is never started, so it makes no wrkq call.
    ledgerHumanEgress: {
      client: {} as WorkClient,
      store: openInterfaceStore({ dbPath: ':memory:' }),
    },
    dashboardSnapshotImpl: async () => ({
      type: 'dashboard_snapshot',
      cursors: { lastHrcSeq: LIVE_PROGRESS_HRC_TAIL },
      sessions: [],
    }),
  })

  return {
    app,
    channel,
    client,
    eventRequests,
    interfaceMessages,
    ledgerCancels,
    emit: (event) =>
      enqueue(
        `${JSON.stringify({
          ...event,
          hrcSeq: Number(event['hrcSeq'] ?? 0) + LIVE_PROGRESS_HRC_TAIL,
          streamSeq: Number(event['streamSeq'] ?? 0) + LIVE_PROGRESS_HRC_TAIL,
        })}\n`
      ),
    closeEvents: () => {
      streamController?.close()
      streamController = undefined
    },
    reply: async (text) => {
      const { ledger } = app as unknown as {
        ledger: { sendLedgerEnvelopeSink(sink: unknown): Promise<unknown> }
      }
      await ledger.sendLedgerEnvelopeSink({
        kind: 'human-notice',
        channelId: channel.id,
        payload: { content: text, username: 'smokey' },
        envelope: {
          id: 'EN-90001',
          messageSeq: 90001,
          roomKey: 'R-00001',
          createdAt: new Date().toISOString(),
          from: { principalRef: 'agent:smokey' },
        },
        route: { roomUuid: 'room_live_progress', bindingId: 'ifb_live_progress' },
      })
    },
    inboundMessage: () =>
      ({
        guildId: 'guild_1',
        author: { id: 'user_1', bot: false },
        content: 'render live tool progress',
        attachments: { size: 0 },
        channelId: 'chan_live_progress',
        id: 'msg_live_progress',
        channel: {
          isThread: () => false,
        },
        reply: async () => undefined,
      }) as never,
    webhook: () => {
      const webhook = [...channel.webhooks.values()].find((item) => item.name === 'agent-pulpit')
      expect(webhook).toBeDefined()
      return webhook as FakeWebhook
    },
  }
}

export function hrcEvent(seq: number, payload: Record<string, unknown>): Record<string, unknown> {
  return {
    hrcSeq: seq,
    streamSeq: seq,
    ts: new Date(Date.now() + seq * 1000).toISOString(),
    hostSessionId: 'hsid_live_progress',
    scopeRef: 'agent:smokey:project:agent-spaces',
    identity: { kind: 'project', agentId: 'smokey', projectId: 'agent-spaces' },
    laneRef: 'main',
    generation: 7,
    runtimeId: 'rt_live_progress',
    runId: 'hrc_run_live_progress',
    category: 'turn',
    eventKind: String(payload['type'] ?? 'unknown'),
    replayed: false,
    payload,
  }
}

export function toolStart(
  seq: number,
  toolUseId: string,
  toolName: string,
  input: Record<string, unknown>
): Record<string, unknown> {
  return hrcEvent(seq, {
    type: 'tool_execution_start',
    toolUseId,
    toolName,
    input,
  })
}

export function toolEnd(seq: number, toolUseId: string, toolName: string): Record<string, unknown> {
  return hrcEvent(seq, {
    type: 'tool_execution_end',
    toolUseId,
    toolName,
    result: { content: [{ type: 'text', text: 'ok' }] },
  })
}

export async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const startedAt = Date.now()
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`waitFor: nothing after ${timeoutMs} ms: ${predicate}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
