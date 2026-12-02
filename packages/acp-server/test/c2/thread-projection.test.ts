import { expect, test } from 'bun:test'
import { projectThreadSeats, threadSeatState } from '../../src/c2/thread-projection.js'
import type { AcpHrcClient } from '../../src/deps.js'

test('a remote thread seat without a local runtime is marked remote', async () => {
  const scopeRef = 'agent:mable:project:agent-control-plane:task:minisvc'
  const home = {
    continuity: { scopeRef, laneRef: 'main' },
    generation: {
      hostSessionId: 'hsid-remote-thread',
      generation: 7,
      createdAt: '2026-12-02T08:00:00Z',
    },
    identity: { agentId: 'mable' },
    facts: { effectiveStatus: 'active' },
  }
  const hrc = {
    getSessionByContinuity: async () => home,
    getSessionWork: async () => ({ work: null, workEtag: 0 }),
    listRuntimes: async () => [],
    getStatus: async () => ({ node: { nodeId: 'max3' } }),
    locateScope: async () => ({ authority: { state: 'bound', isLocal: false } }),
    getSessionAttention: async () => ({
      hostSessionId: home.generation.hostSessionId,
      attention: null,
    }),
  } as unknown as AcpHrcClient
  const seats = await projectThreadSeats(hrc, new Set([scopeRef]), new Set(), Date.now())
  expect(seats.map(threadSeatState)).toEqual(['Remote seat'])
})
