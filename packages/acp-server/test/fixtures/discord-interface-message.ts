import { type WorkClient, WorkRpcError } from '@wrkq/client'
import type { InterfaceMessageAttachment } from 'acp-core'

import type { AcpServerDeps } from '../../src/index.js'
import type { WiredServerFixture } from './wired-server.js'

const gatewayId = 'discord_prod'

export function bindDiscordConversation(
  fixture: WiredServerFixture,
  {
    bindingId,
    conversationRef,
    agent = 'curly',
    now = '2026-04-20T15:00:00.000Z',
  }: { bindingId: string; conversationRef: string; agent?: string; now?: string }
) {
  const { projectId } = fixture.seed
  fixture.interfaceStore.bindings.create({
    bindingId,
    gatewayId,
    conversationRef,
    scopeRef: `agent:${agent}:project:${projectId}`,
    laneRef: 'main',
    projectId,
    status: 'active',
    createdAt: now,
    updatedAt: now,
  })
}

export function postDiscordMessage(
  fixture: WiredServerFixture,
  {
    content,
    attachments,
    ...source
  }: {
    conversationRef: string
    messageRef: string
    authorRef: string
    content: string
    attachments?: InterfaceMessageAttachment[]
  }
) {
  return fixture.request({
    method: 'POST',
    path: '/v1/interface/messages',
    body: { source: { gatewayId, ...source }, content, attachments },
  })
}

type Say = Parameters<WorkClient['wrkq']['room']['say']>[0]

/** wrkq as ACP reaches it: keeps what was said, and refuses a used key with its envelope. */
export function fakeWrkq() {
  const principals: string[] = []
  const says: Say[] = []
  const sent = new Map<string, string>()
  const room = { uuid: 'room-uuid', key: 'R-00001' }
  const client = {
    wrkq: {
      commit: { wait: async () => ({ token: '1', changed: false }) },
      room: {
        say: async (input: Say) => {
          const key = String(input.idempotencyKey)
          const existingEnvelopeId = sent.get(key)
          if (existingEnvelopeId !== undefined) {
            throw new WorkRpcError({
              code: -32009,
              message: 'idempotency key already used',
              data: { code: 'WRKQ_CONFLICT', retryable: false, existingEnvelopeId },
            })
          }
          const id = `EN-${says.push(input)}`
          sent.set(key, id)
          return { room, envelopes: [{ id }] }
        },
      },
      envelope: {
        show: async ({ envelope }: { envelope: string }) => ({
          id: envelope,
          roomUuid: room.uuid,
          roomKey: room.key,
        }),
      },
    },
  } as unknown as WorkClient
  const workClientForPrincipal: AcpServerDeps['workClientForPrincipal'] = async (principal) => {
    principals.push(principal)
    return client
  }
  return { principals, says, workClientForPrincipal }
}
