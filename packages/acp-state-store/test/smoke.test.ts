import { describe, expect, test } from 'bun:test'

import { openAcpStateStore } from '../src/index.js'

describe('acp-state-store smoke', () => {
  test('constructs an in-memory store and persists actor-stamped records', () => {
    const store = openAcpStateStore({ dbPath: ':memory:' })

    const outboxRecord = store.transitionOutbox.append({
      transitionEventId: 'evt_smoke',
      taskId: 'T-smoke',
      projectId: 'project-test',
      fromPhase: 'ready',
      toPhase: 'done',
      actor: { kind: 'system', id: 'acp-local' },
      payload: { ok: true },
      createdAt: '2026-04-23T00:00:02.000Z',
    })

    expect(store.transitionOutbox.get(outboxRecord.transitionEventId)?.actor).toEqual({
      kind: 'system',
      id: 'acp-local',
    })

    store.close()
  })
})
