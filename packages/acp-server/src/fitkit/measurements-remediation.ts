import {
  type Coverage,
  type Selection,
  calendarDate,
  calendarDays,
  exactKey,
  inSelection,
  instant,
  nowInstant,
  rollingCutoff,
} from './measurements-values.js'
import {
  type FitkitOwner,
  OwnerRefusal,
  type OwnerRow,
  type Resident,
  isRow,
  number,
  string,
} from './owner.js'

export const REMEDIATION_EVENTS = [
  'remediation_started',
  'attempt_resolved',
  'attempt_failed',
  'attempt_abandoned',
  'attempt_settling',
  'skipped',
  'waived',
] as const

type EventKind = (typeof REMEDIATION_EVENTS)[number]
type Settlement = {
  measured: number | null
  threshold: number | null
  settlingHead: string | null
  gone: boolean | null
}
type Event = {
  seq: number
  project: string
  check: string
  subject: string
  event: EventKind
  at: string
  task: string | null
  agent: string | null
  skipReason: string | null
  settlement?: Settlement
}

const eventKinds = new Set<string>(REMEDIATION_EVENTS)
const PAGES_PER_REFRESH = 8
const SKIP_REASON_LIMIT = 240

function skipReason(detail: unknown): string | null {
  const reason = isRow(detail) ? string(detail['reason']) : undefined
  if (!reason) return null
  const plain = reason.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()
  return Array.from(plain).slice(0, SKIP_REASON_LIMIT).join('').trimEnd() || null
}

function settlementFrom(row: OwnerRow): Settlement {
  const detail = row['detail']
  const gone = isRow(detail) ? detail['gone'] : undefined
  return {
    measured: number(row['measured']) ?? null,
    threshold: number(row['threshold']) ?? null,
    settlingHead: string(row['head']) ?? null,
    gone: typeof gone === 'boolean' ? gone : null,
  }
}

function settlementUnit(
  { check, subject }: Pick<Event, 'check' | 'subject'>,
  unit: string | null | undefined
) {
  if (unit !== 'lines' && unit !== 'bytes' && unit !== 'count' && unit !== 'ms') return null
  // These owner subjects measure a different quantity than the check display.
  switch (check) {
    case 'project-probe':
    case 'docs-review':
      return null
    case 'skill-validity':
      return subject.startsWith('lines:') ? null : unit
    case 'agent-doc-root':
      return subject === 'link:CLAUDE.md' ? null : unit
    case 'priming-budget':
      return subject.startsWith('missing:') ? null : unit
    case 'hook-duration':
    case 'recipe-duration':
      return unit === 'ms' ? unit : null
    case 'verify-flake':
      return unit === 'count' ? unit : null
    default:
      return unit
  }
}

function eventFrom(row: OwnerRow): Event {
  const seq = row['seq']
  const project = string(row['project'])
  const check = string(row['check'])
  const subject = string(row['subject'])
  const event = string(row['event'])
  const at = instant(row['at'])
  if (
    typeof seq !== 'number' ||
    !Number.isSafeInteger(seq) ||
    seq < 1 ||
    !project ||
    !check ||
    !subject ||
    !event ||
    !eventKinds.has(event) ||
    !at
  )
    throw new OwnerRefusal('invalid_fitkit_ledger')
  return {
    seq,
    project,
    check,
    subject,
    event: event as EventKind,
    at,
    task: string(row['task']) ?? null,
    agent: string(row['agent']) ?? null,
    skipReason: event === 'skipped' ? skipReason(row['detail']) : null,
    ...(event === 'attempt_resolved' || event === 'attempt_failed'
      ? { settlement: settlementFrom(row) }
      : {}),
  }
}

function failed(event: EventKind): boolean {
  return event === 'attempt_failed' || event === 'attempt_abandoned'
}

function terminal(event: EventKind): boolean {
  return event === 'attempt_resolved' || failed(event)
}

function attemptKey(row: Event): string | null {
  return row.task === null ? null : exactKey(row.project, row.check, row.subject, row.task)
}

function retainLedger(events: Event[], asOf: string): Event[] {
  const cutoff = rollingCutoff(asOf, 30)
  const retained: Event[] = []
  const active = new Map<string, Event[]>()
  const recent = new Set<string>()
  for (const row of events) {
    const key = attemptKey(row)
    const lifetime = row.event === 'remediation_started' || terminal(row.event)
    if (key === null || !lifetime) {
      if (row.at >= cutoff) retained.push(row)
    } else if (recent.has(key)) {
      retained.push(row)
    } else if (row.at >= cutoff) {
      recent.add(key)
      retained.push(...(active.get(key) ?? []), row)
      active.delete(key)
    } else if (row.event === 'remediation_started') {
      // Two starts suffice to preserve ambiguity until a terminal event.
      const pending = active.get(key) ?? []
      if (pending.length < 2) pending.push(row)
      active.set(key, pending)
    } else {
      active.delete(key)
    }
  }
  return retained.concat(...active.values()).sort((left, right) => left.seq - right.seq)
}

type Scan = { before?: number; head?: number; sampledAt?: string; events: Event[] }

export class RemediationLedger {
  private scan: Scan = { events: [] }
  private head = 0
  private asOf: string | null = null
  private events: Event[] = []
  private reason: string | null = 'ledger_pending'

  async refresh(owner: FitkitOwner, roots: readonly Resident[]): Promise<void> {
    if (!roots.length) {
      this.reason = 'ledger_unavailable'
      return
    }
    try {
      for (let page = 0; page < PAGES_PER_REFRESH; page++) {
        const startedAt = nowInstant()
        let reply: Awaited<ReturnType<FitkitOwner['remediationPage']>> | undefined
        for (const root of roots) {
          try {
            reply = await owner.remediationPage(root, REMEDIATION_EVENTS, this.scan.before)
            break
          } catch {
            // The node-wide ledger can be read through another enrolled root.
          }
        }
        if (!reply) throw new OwnerRefusal('ledger_unavailable')
        const rows = reply.events.map(eventFrom)
        const newest = rows[0]?.seq ?? 0
        if (this.scan.before === undefined && newest < this.head) {
          // The owner replaced its ledger. The old watermark cannot prove
          // continuity in the new sequence, so restart this as a cold scan.
          this.head = 0
          this.asOf = null
          this.events = []
          this.reason = 'ledger_scan_in_progress'
        }
        this.scan.head ??= newest
        this.scan.sampledAt ??= startedAt
        this.scan.events.push(...rows.filter((row) => row.seq > this.head))
        if (reply.before === undefined || reply.before <= this.head) {
          this.asOf = this.scan.sampledAt
          this.events = retainLedger(this.events.concat(this.scan.events.reverse()), this.asOf)
          this.head = this.scan.head
          this.scan = { events: [] }
          this.reason = null
          return
        }
        this.scan.before = reply.before
      }
      this.reason = 'ledger_scan_in_progress'
    } catch {
      this.reason = 'ledger_unavailable'
    }
  }

  read(projects: readonly string[], selection: Selection, asOf: string) {
    const cohort = new Set(projects)
    const events = this.events.filter(
      (row) => cohort.has(row.project) && inSelection(selection, row)
    )
    const coverage: Coverage = {
      state: this.reason === null ? 'complete' : this.asOf === null ? 'unavailable' : 'partial',
      asOf: this.asOf,
      reason: this.reason,
    }
    return remediationView(events, coverage, asOf)
  }
}

function remediationView(events: readonly Event[], coverage: Coverage, asOf: string) {
  const first = rollingCutoff(asOf, 30)
  const counts = new Map<string, { skips: number; failures: number }>()
  for (const row of events) {
    if (row.at < first || row.at > asOf || (row.event !== 'skipped' && !failed(row.event))) continue
    const key = exactKey(row.project, row.check, row.subject)
    const current = counts.get(key) ?? { skips: 0, failures: 0 }
    if (row.event === 'skipped') current.skips++
    else current.failures++
    counts.set(key, current)
  }
  return {
    coverage,
    counts,
    timeline: (checks: readonly { check: string; unit: string | null }[]) => {
      const units = new Map(checks.map(({ check, unit }) => [check, unit]))
      return events
        .filter((row) => row.at >= rollingCutoff(asOf, 21) && row.at <= asOf)
        .sort((left, right) => right.at.localeCompare(left.at) || right.seq - left.seq)
        .map(({ seq, settlement, ...row }) => ({
          ...row,
          ledgerSeq: seq,
          ...(settlement
            ? { settlement: { ...settlement, unit: settlementUnit(row, units.get(row.check)) } }
            : {}),
        }))
    },
    week: () => attemptWeek(events, coverage, asOf),
  }
}

function attemptWeek(events: readonly Event[], coverage: Coverage, asOf: string) {
  if (coverage.state !== 'complete') {
    return { started: null, resolved: null, failed: null, medianResolvedSeconds: null }
  }
  const first = calendarDays(asOf, 7)[0] as string
  const starts = new Map<string, Event | null>()
  const durations: number[] = []
  let started = 0
  let resolved = 0
  let failures = 0
  for (const row of events) {
    if (row.at > asOf) continue
    const inWeek = calendarDate(row.at) >= first
    const key = attemptKey(row)
    if (row.event === 'remediation_started') {
      if (inWeek) started++
      if (key !== null) starts.set(key, starts.has(key) ? null : row)
    } else if (terminal(row.event)) {
      const start = key === null ? null : starts.get(key)
      if (key !== null) starts.delete(key)
      if (!inWeek) continue
      if (row.event === 'attempt_resolved') {
        resolved++
        if (start && row.at >= start.at)
          durations.push((Date.parse(row.at) - Date.parse(start.at)) / 1000)
      } else {
        failures++
      }
    }
  }
  durations.sort((left, right) => left - right)
  const middle = Math.floor(durations.length / 2)
  const upper = durations[middle]
  const lower = durations[middle - 1]
  const medianResolvedSeconds =
    upper === undefined
      ? null
      : durations.length % 2 === 0 && lower !== undefined
        ? (lower + upper) / 2
        : upper
  return { started, resolved, failed: failures, medianResolvedSeconds }
}
