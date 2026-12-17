import { writeLogLine } from 'acp-core'
import { isRecord } from '../parsers/body.js'
import type { RouteHandler } from '../routing/route-context.js'
import { SeatRestartRefusal, callScheduleStatus } from '../seat-restart-client.js'

const NO_STORE = { 'cache-control': 'no-store' }

class InvalidScheduleStatus extends Error {}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new InvalidScheduleStatus()
  }
  return value
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new InvalidScheduleStatus()
  return value
}

function string(value: unknown): string {
  if (typeof value !== 'string') throw new InvalidScheduleStatus()
  return value
}

function nullable<T>(value: unknown, parse: (value: unknown) => T): T | null {
  return value === null ? null : parse(value)
}

function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new InvalidScheduleStatus()
  return value
}

function utcTimestamp(value: unknown): string {
  const timestamp = string(value)
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(timestamp) ||
    !Number.isFinite(Date.parse(timestamp))
  ) {
    throw new InvalidScheduleStatus()
  }
  return timestamp
}

function projectTrigger(value: unknown, kind: 'schedule' | 'event-hook') {
  const trigger = record(value)
  if (kind === 'schedule' && trigger['kind'] === 'cron') {
    return {
      kind: 'cron' as const,
      cron: string(trigger['cron']),
      timezone: string(trigger['timezone']),
    }
  }
  if (kind === 'event-hook' && trigger['kind'] === 'event-hook') {
    const source = string(trigger['source'])
    const eventNames = list(trigger['eventNames']).map(string)
    const labels = list(trigger['labels']).map(string)
    return { kind: 'event' as const, source, events: source === 'wrkq' ? labels : eventNames }
  }
  throw new InvalidScheduleStatus()
}

function projectRun(value: unknown) {
  const run = record(value)
  const trigger = run['trigger']
  if (trigger !== 'cron' && trigger !== 'catch_up' && trigger !== 'manual' && trigger !== 'event') {
    throw new InvalidScheduleStatus()
  }
  return {
    id: string(run['runId']),
    status: string(run['status']),
    trigger,
    triggeredAt: utcTimestamp(run['triggeredAt']),
    startedAt: nullable(run['startedAt'], utcTimestamp),
    endedAt: nullable(run['endedAt'], utcTimestamp),
    errorCode: nullable(run['errorCode'], string),
    errorMessage: nullable(run['errorSummary'], string),
  }
}

// The phone gets named fields only, so raw diagnostics and event payloads never leave this node.
function projectJob(value: unknown) {
  const job = record(value)
  const kind = job['kind']
  if (kind !== 'schedule' && kind !== 'event-hook') throw new InvalidScheduleStatus()
  return {
    id: string(job['job']),
    agent: string(job['agent']),
    name: string(job['name']),
    kind,
    node: nullable(job['node'], string),
    project: nullable(job['project'], string),
    enabled: nullable(job['enabled'], boolean),
    state: string(job['state']),
    reason: nullable(job['reasonSummary'], string),
    trigger: nullable(job['triggerSummary'], (value) => projectTrigger(value, kind)),
    nextFireAt: nullable(job['nextFireAt'], utcTimestamp),
    lastFireAt: nullable(job['lastFireAt'], utcTimestamp),
    runs: list(job['runs']).slice(0, 5).map(projectRun),
  }
}

function projectStatus(value: unknown, readAt: string) {
  const status = record(value)
  const node = string(status['node'])
  if (node.length === 0) throw new InvalidScheduleStatus()
  const jobs = list(status['jobs'])
    .map(projectJob)
    .filter(
      (job) =>
        job.state !== 'remote' &&
        (job.node === node ||
          (job.node === null && (job.state === 'unclaimed' || job.state === 'refused')))
    )
  return { version: 1, node, readAt, jobs }
}

export const handleMobileFoundryJobs: RouteHandler = async () => {
  try {
    const status = await callScheduleStatus()
    return Response.json(projectStatus(status, new Date().toISOString()), { headers: NO_STORE })
  } catch (error) {
    const reason =
      error instanceof InvalidScheduleStatus
        ? 'invalid_status'
        : error instanceof SeatRestartRefusal
          ? 'owner_refused'
          : 'owner_unavailable'
    writeLogLine({
      level: 'warn',
      component: 'mobile-foundry',
      event: 'mobile.foundry.schedule_status_unavailable',
      data: { reason },
    })
    return Response.json(
      { ok: false, code: 'schedule_status_unavailable' },
      { status: 503, headers: NO_STORE }
    )
  }
}
