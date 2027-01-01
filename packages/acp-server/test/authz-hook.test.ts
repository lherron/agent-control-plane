import { describe, expect, mock, test } from 'bun:test'

import { withWiredServer } from './fixtures/wired-server.js'

describe('authz-hook', () => {
  test('without an authorize hook, a mutating request is allowed (201)', async () => {
    await withWiredServer(async (fixture) => {
      const response = await fixture.request({
        method: 'POST',
        path: '/v1/interface/bindings',
        body: {
          bindingId: 'authz-default-allow',
          gatewayId: 'discord_prod',
          conversationRef: 'channel:authz-default-allow',
          sessionRef: { scopeRef: 'agent:curly:project:demo', laneRef: 'main' },
          actor: { kind: 'human', id: 'body-operator' },
        },
      })

      expect(response.status).toBe(201)
    })
  })

  test('returns 403 authz_deny when the authorize hook denies binding creation', async () => {
    await withWiredServer(
      async (fixture) => {
        const response = await fixture.request({
          method: 'POST',
          path: '/v1/interface/bindings',
          body: {
            bindingId: 'authz-denied-project',
            gatewayId: 'discord_prod',
            conversationRef: 'channel:authz-denied-project',
            sessionRef: { scopeRef: 'agent:curly:project:demo', laneRef: 'main' },
            actor: { kind: 'human', id: 'body-operator' },
          },
        })

        expect(response.status).toBe(403)
        expect(await fixture.json<{ error: { code: string; message: string } }>(response)).toEqual({
          error: {
            code: 'authz_deny',
            message: 'forbidden',
          },
        })
      },
      {
        authorize: () => 'deny',
      }
    )
  })

  test('passes the resolved actor, operation slug, and resource to the authorize hook', async () => {
    const authorize = mock(() => 'allow' as const)

    await withWiredServer(
      async (fixture) => {
        const response = await fixture.request({
          method: 'POST',
          path: '/v1/interface/bindings',
          headers: { 'x-acp-actor': 'agent:curly' },
          body: {
            bindingId: 'authz-hook-args',
            gatewayId: 'discord_prod',
            conversationRef: 'channel:authz-hook-args',
            sessionRef: { scopeRef: 'agent:curly:project:demo', laneRef: 'main' },
            actor: { kind: 'human', id: 'body-operator' },
          },
        })

        expect(response.status).toBe(201)
        expect(authorize).toHaveBeenCalledTimes(1)
        expect(authorize).toHaveBeenCalledWith(
          { kind: 'agent', id: 'curly' },
          'interface.bindings.create',
          { kind: 'binding', id: 'authz-hook-args' }
        )
      },
      { authorize }
    )
  })
})
