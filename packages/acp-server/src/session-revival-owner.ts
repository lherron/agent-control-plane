import type { ResolvedAcpServerDeps } from './deps.js'
import { callReapedSessionRecap } from './seat-restart-client.js'

export type RevivalFence = { hostSessionId: string; expectedGeneration: number }
export type RevivalMode = 'continue' | 'recap'
export type RevivalLookup = RevivalFence & { requestId?: string }
export type RevivalRequest = RevivalFence & {
  requestId: string
  mode: RevivalMode
  retryStart?: true
}

// Older SDK tuples and embedded clients can lack the additive revival port.
export type SessionRevivalSdk = {
  getSessionRevivalEligibility(input: RevivalFence): Promise<unknown>
  getSessionRevivalRequest(input: RevivalFence & { requestId: string }): Promise<unknown>
  reviveSession(input: RevivalRequest & { mode: 'continue' }): Promise<unknown>
}

export type SessionRevivalOwner = {
  read(input: RevivalLookup): Promise<unknown>
  act(input: RevivalRequest): Promise<unknown>
}

export function sessionRevivalOwner(deps: ResolvedAcpServerDeps): SessionRevivalOwner {
  if (deps.sessionRevivalOwner !== undefined) return deps.sessionRevivalOwner

  return {
    async read({ requestId, ...fence }) {
      const hrc = deps.hrcClient
      return requestId === undefined
        ? hrc?.getSessionRevivalEligibility?.(fence)
        : hrc?.getSessionRevivalRequest?.({ ...fence, requestId })
    },
    async act(input) {
      const hrc = deps.hrcClient
      if (input.mode === 'continue') return hrc?.reviveSession?.({ ...input, mode: input.mode })

      // Recap needs the original host's seat even after a successful rotation.
      const original = await hrc?.getSession(input.hostSessionId)
      if (
        original?.hostSessionId !== input.hostSessionId ||
        !original.scopeRef ||
        !original.laneRef
      ) {
        return undefined
      }
      const lane = original.laneRef.replace(/^lane:/, '')
      if (!lane) return undefined
      return callReapedSessionRecap({
        seat: `${original.scopeRef}/lane:${lane}`,
        expectedHostSessionId: input.hostSessionId,
        expectedGeneration: input.expectedGeneration,
        requestId: input.requestId,
        ...(input.retryStart === true ? { retryStart: true } : {}),
      })
    },
  }
}
