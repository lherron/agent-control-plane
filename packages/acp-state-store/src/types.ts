import type { Actor } from 'acp-core'

export type TransitionOutboxStatus = 'pending' | 'leased' | 'delivered' | 'failed'

export type TransitionOutboxRecord = {
  transitionEventId: string
  taskId: string
  projectId: string
  fromPhase: string
  toPhase: string
  actor: Actor
  payload: Readonly<Record<string, unknown>>
  status: TransitionOutboxStatus
  leasedAt?: string | undefined
  deliveredAt?: string | undefined
  attempts: number
  lastError: string | null
  createdAt: string
}

export type AppendTransitionOutboxInput = {
  transitionEventId: string
  taskId: string
  projectId: string
  fromPhase: string
  toPhase: string
  actor?: Actor | undefined
  payload: Readonly<Record<string, unknown>>
}
