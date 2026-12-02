import { describe, expect, test } from 'bun:test'

import { withWiredServer } from './fixtures/wired-server.js'

describe('admin agent detail endpoint', () => {
  test('GET /v1/admin/agents/:agentId/detail returns memberships and targets', async () => {
    await withWiredServer(async (fixture) => {
      await fixture.request({
        method: 'POST',
        path: '/v1/admin/agents',
        body: {
          agentId: 'larry',
          displayName: 'Larry',
          status: 'active',
          actor: { kind: 'agent', id: 'operator' },
        },
      })
      await fixture.request({
        method: 'POST',
        path: '/v1/admin/projects',
        body: {
          projectId: 'agent-spaces',
          displayName: 'Agent Spaces',
          actor: { kind: 'agent', id: 'operator' },
        },
      })
      await fixture.request({
        method: 'POST',
        path: '/v1/admin/memberships',
        body: {
          projectId: 'agent-spaces',
          agentId: 'larry',
          role: 'implementer',
          actor: { kind: 'agent', id: 'operator' },
        },
      })
      await fixture.request({
        method: 'POST',
        path: '/v1/admin/projects/agent-spaces/default-agent',
        body: {
          agentId: 'larry',
          actor: { kind: 'agent', id: 'operator' },
        },
      })
      const response = await fixture.request({
        method: 'GET',
        path: '/v1/admin/agents/larry/detail',
      })
      expect(response.status).toBe(200)
      const payload = await fixture.json<{
        agent: { agentId: string }
        memberships: Array<{
          projectId: string
          project?: { projectId: string }
          isDefaultAgent: boolean
        }>
        jobs: []
        scopeTargets: Array<{ scopeRef: string; laneRef: string; source: string }>
        provenance: Array<{ source: string; available: boolean }>
      }>(response)

      expect(payload.agent.agentId).toBe('larry')
      expect(payload.memberships).toEqual([
        expect.objectContaining({
          projectId: 'agent-spaces',
          project: expect.objectContaining({ projectId: 'agent-spaces' }),
          isDefaultAgent: true,
        }),
      ])
      expect(payload.jobs).toEqual([])
      expect(payload.scopeTargets).toContainEqual(
        expect.objectContaining({
          scopeRef: 'agent:larry:project:agent-spaces',
          laneRef: 'main',
          source: 'membership',
        })
      )
      expect(payload.provenance).toContainEqual(
        expect.objectContaining({ source: 'admin_store.agents', available: true })
      )
    })
  })
})
