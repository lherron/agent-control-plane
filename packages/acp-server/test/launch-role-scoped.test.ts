import { describe, expect, test } from 'bun:test'
import { resolveAcpServerDeps } from '../src/deps.js'
import { resolveLaunchIntent } from '../src/index.js'
import { withWiredServer } from './fixtures/wired-server.js'

describe('resolveLaunchIntent env injection', () => {
  test('supplied launch env lands in intent.launch.env alongside the prompt', async () => {
    await withWiredServer(async (fixture) => {
      const deps = resolveAcpServerDeps({
        coordStore: fixture.coordStore,
        interfaceStore: fixture.interfaceStore,
        inputAttemptStore: fixture.inputAttemptStore,
        runStore: fixture.runStore,
        runtimeResolver: async () => ({
          agentRoot: '/tmp/agents/demo-writer',
          projectRoot: '/tmp/project',
          cwd: '/tmp/project',
        }),
      })

      const intent = await resolveLaunchIntent(
        deps,
        {
          scopeRef: `agent:demo-writer:project:${fixture.seed.projectId}:task:T-42100:role:agent`,
          laneRef: 'main',
        },
        {
          initialPrompt: 'do the thing',
          env: { WRKF_ACTOR: 'demo-writer', WRKF_ROLE: 'agent', WRKF_TASK: 'T-42100' },
        }
      )

      expect(intent.launch?.env).toMatchObject({
        WRKF_ACTOR: 'demo-writer',
        WRKF_ROLE: 'agent',
        WRKF_TASK: 'T-42100',
      })
      expect(intent.initialPrompt).toBe('do the thing')
    })
  })

  test('omits launch.env when no env option is supplied', async () => {
    await withWiredServer(async (fixture) => {
      const deps = resolveAcpServerDeps({
        coordStore: fixture.coordStore,
        interfaceStore: fixture.interfaceStore,
        inputAttemptStore: fixture.inputAttemptStore,
        runStore: fixture.runStore,
        runtimeResolver: async () => ({
          agentRoot: '/tmp/agents/demo-writer',
          projectRoot: '/tmp/project',
          cwd: '/tmp/project',
        }),
      })

      const intent = await resolveLaunchIntent(deps, {
        scopeRef: `agent:demo-writer:project:${fixture.seed.projectId}:task:T-42101:role:agent`,
        laneRef: 'main',
      })

      expect(intent.launch?.env).toBeUndefined()
    })
  })
})
