import { describe, expect, test } from 'bun:test'

import { type ConversationStore, createInMemoryConversationStore } from 'acp-conversation'

import type { AcpServerDeps } from '../src/index.js'

import { withWiredServer } from './fixtures/wired-server.js'

const ACTOR_ROWS = [
  {
    name: 'header beats body',
    headers: { 'x-acp-actor': 'agent:curly' },
    bodyActor: { kind: 'human', id: 'body-operator' },
    expected: { kind: 'agent', id: 'curly' },
  },
  {
    name: 'body without header',
    headers: undefined,
    bodyActor: { kind: 'human', id: 'body-operator' },
    expected: { kind: 'human', id: 'body-operator' },
  },
  {
    name: 'neither falls back to the default system actor',
    headers: undefined,
    bodyActor: undefined,
    expected: { kind: 'system', id: 'acp-local' },
  },
] as const

function createLaunchOverrides(): Partial<AcpServerDeps> {
  return {
    runtimeResolver: async () => ({
      agentRoot: '/tmp/agents/larry',
      projectRoot: '/tmp/project',
      cwd: '/tmp/project',
      runMode: 'task',
      bundle: { kind: 'compose', compose: [] },
      harness: { provider: 'openai', interactive: true },
    }),
    launchRoleScopedRun: async (input) => {
      await input.onEvent?.({
        type: 'message_end',
        messageId: 'assistant-visible',
        message: { role: 'assistant', content: 'Visible response' },
      })

      return {
        runId: input.acpRunId ?? 'launch-run-fallback',
        sessionId: 'session-launch-001',
      }
    },
  }
}

function readAssistantTurn(store: ConversationStore) {
  const threads = store.listThreads()
  expect(threads).toHaveLength(1)
  const turns = store.listTurns(threads[0]!.threadId).filter((turn) => turn.role === 'assistant')
  expect(turns).toHaveLength(1)
  return turns[0]
}

describe('actor-stamp: conversation turns', () => {
  test('prefers X-ACP-Actor over body actor when creating assistant turns', async () => {
    for (const row of ACTOR_ROWS) {
      const conversationStore = createInMemoryConversationStore()

      try {
        await withWiredServer(
          async (fixture) => {
            fixture.interfaceStore.bindings.create({
              bindingId: 'ifb_123',
              gatewayId: 'discord_prod',
              conversationRef: 'channel:123',
              scopeRef: `agent:larry:project:${fixture.seed.projectId}`,
              laneRef: 'main',
              projectId: fixture.seed.projectId,
              status: 'active',
              createdAt: '2026-04-23T12:05:00.000Z',
              updatedAt: '2026-04-23T12:05:00.000Z',
            })

            const response = await fixture.request({
              method: 'POST',
              path: '/v1/interface/messages',
              headers: row.headers,
              body: {
                ...(row.bodyActor !== undefined ? { actor: row.bodyActor } : {}),
                source: {
                  gatewayId: 'discord_prod',
                  conversationRef: 'channel:123',
                  messageRef: 'discord:message:456',
                  authorRef: 'discord:user:999',
                },
                content: `Need an assistant reply (${row.name}).`,
              },
            })

            expect(response.status, row.name).toBe(201)
            expect(readAssistantTurn(conversationStore)?.actor, row.name).toEqual(row.expected)
          },
          {
            conversationStore,
            ...createLaunchOverrides(),
          }
        )
      } finally {
        conversationStore.close()
      }
    }
  })
})
