import { describe, expect, test } from 'bun:test'
import { runTaskRunCommand } from '../../src/commands/task-run.js'

describe('CLI --as actor alias', () => {
  test('task run --as agent:larry sends actor header larry and body actor {kind:agent,id:larry}', async () => {
    const seen: Array<{ header: string | null; body: unknown }> = []
    await runTaskRunCommand(
      [
        '--server',
        'http://acp.test',
        '--as',
        'agent:larry',
        '--task',
        'T-1',
        '--role',
        'collector',
        '--harness',
        'codex',
      ],
      {
        fetchImpl: async (_input, init) => {
          seen.push({
            header: new Headers(init?.headers).get('x-acp-actor-agent-id'),
            body: JSON.parse(String(init?.body)),
          })
          return new Response(
            JSON.stringify({
              participantRun: {
                runId: 'run_1',
                kind: 'participant',
                taskId: 'T-1',
                role: 'collector',
                actor: { kind: 'agent', id: 'larry' },
                status: 'launched',
                taskVersionAtStart: 0,
                contextHash: 'sha256:context',
                createdAt: '2026-05-10T12:00:00.000Z',
              },
              context: { contextHash: 'sha256:context', task: { id: 'T-1', version: 0 } },
            }),
            { status: 201, headers: { 'content-type': 'application/json' } }
          )
        },
      }
    )

    expect(seen[0]).toMatchObject({
      header: 'larry',
      body: { actor: { kind: 'agent', id: 'larry' } },
    })
  })
})
