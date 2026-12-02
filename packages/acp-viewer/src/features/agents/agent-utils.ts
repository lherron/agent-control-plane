import { formatActor, formatDateTime } from '@/lib/format'
import {
  getSummaryJobFlowStepCount,
  getSummaryJobId,
  getSummaryJobKind,
  getSummaryJobProjectId,
} from '@/lib/job-summary'
import type { AgentJobSummary } from './types'

export { formatActor, formatDateTime }

export function getJobId(job: AgentJobSummary): string {
  return getSummaryJobId(job)
}

export function getJobProjectId(job: AgentJobSummary): string {
  return getSummaryJobProjectId(job)
}

export function getJobKind(job: AgentJobSummary): string {
  return getSummaryJobKind(job)
}

export function getJobFlowStepCount(job: AgentJobSummary): number {
  return getSummaryJobFlowStepCount(job)
}
