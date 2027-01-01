// The parts of Foundry's `fitkit.fleet` answer that ACP's clients need.
// `foundry direct help fitkit.fleet` describes the operation.

export type Row = Record<string, unknown>

export type Section =
  | 'checks'
  | 'definitions'
  | 'findings'
  | 'issues'
  | 'series'
  | 'windows'
  | 'history'
  | 'standards'

export type FleetQuery = {
  include?: Section[]
  project?: string
  check?: string
  date?: string
}

export type FleetCheck = {
  check: string
  version: number
  stage: string
  source: string
  policy_stage: string
  policy_reason: string | null
  enabled: boolean
  needs_standup: boolean
  overrides: Row
  updated_at: string | null
  assessment: Row | null
  coverage: string | null
  coverage_reason: string | null
  samples: unknown
  standup: {
    task: string
    state: string | null
    phase: string | null
    workflow_status: string | null
  } | null
  open: number | null
  waived: number
  unresolved?: { count: number | null; configs: Record<string, Row[]> | null }
}

export type FleetProject = {
  project: string
  state: 'online' | 'bootstrapping' | 'unavailable'
  measured_at: string | null
  stale: boolean
  stale_reason: string | null
  recorded: boolean
  profile: Row | null
  open_findings: number | null
  checks: FleetCheck[]
  review_due: Row[]
  waivers: Row[]
  plays: Row[]
}

export type CatalogCheck = {
  check: string
  title: string
  summary: string | null
  shape: string | null
  action: Row | null
  thresholds: Record<string, number> | null
  display: Row
}

export type FleetFinding = {
  project: string
  check: string
  subject: string
  label: string
  subject_parts: Row | null
  measured: number | null
  threshold: number | null
  mode: string | null
  since: string | null
  surface: { kind: string; name: string } | null
  evidence: { recorded_at: string | null; fields: Row | null }
  waived: boolean
  waiver: { reason: string; by: string; at: string; review_at: string | null } | null
  request: { at: string; by: string; note?: string | null } | null
  attempt: { task: string | null; agent: string | null } | null
  cooldown_until: string | null
  skips_30d: number
  failures_30d: number
  task: { id: string; title: string | null; state: string | null } | null
}

export type FleetIssue = {
  check: string
  project: string | null
  projects: string[]
  action: string | null
  handling: string
  mode: string | null
  severity: string | null
  worst_ratio: number | null
  open: number
  opened_today: number
  requested: number
  being_fixed: number
  first_opened_at: string | null
  last_opened_at: string | null
  cooldown_until: string | null
  skips_and_failures_30d: number
  budgets: Row[]
  sizes: Array<{ bytes: number; kinds: string[] }>
  timed: {
    project: string
    series: string
    group: string
    threshold: number | null
    run_ms: number[]
  } | null
}

export type FleetSeries = {
  windows: Array<{
    project: string
    series: string
    group: string
    recipe: string | null
    node: string | null
    hook: string | null
    class: string | null
    n: number | null
    p50: number | null
    p90: number | null
    max: number | null
    last_at: string | null
    threshold: number | null
    runs: Row[]
    heads: Array<{
      head: string
      at: string | null
      flaky: boolean
      failed_at: string | null
      passed_at: string | null
    }>
  }>
  request_timing: Array<{
    project: string
    route: string
    n: number | null
    p50: number | null
    p95: number | null
    max: number | null
    threshold: number | null
  }>
  upkeep: Array<{ project: string; passes: Row[] }>
}

export type FleetHistory = {
  as_of: string
  complete: boolean
  reason: string | null
  daily_open: Row[]
  daily_flow: Row[]
  weekly_flow: Array<{
    week_start: string
    opened: number | null
    resolved: number | null
    partial: boolean
  }>
  day?: {
    date: string
    opened: number | null
    resolved: number | null
    complete: boolean
    transitions: Array<{
      seq: number
      at: string
      project: string
      check: string
      subject: string
      event: string
    }>
  }
  attempts: {
    complete: boolean
    week: {
      started: number
      resolved: number
      failed: number
      median_resolved_seconds: number | null
    }
    timeline: Array<{
      seq: number
      project: string
      check: string
      subject: string
      event: string
      at: string
      task: string | null
      agent: string | null
      skip_reason: string | null
      settlement: {
        measured: number | null
        threshold: number | null
        unit: string | null
        head: string | null
        gone: boolean | null
      } | null
    }>
  }
}

export type Clause = Row & {
  enforcers?: Array<{ kind: string; ref: string; planned: boolean }>
}
export type Standard = Row & { body: Row; clauses: Clause[] }

export type Fleet = {
  as_of: string
  time_zone: string
  open_findings: number | null
  projects: FleetProject[]
  checks?: CatalogCheck[]
  definitions?: Array<Row & { definition: string; version: number; kind: string; body: Row }>
  findings?: FleetFinding[]
  issues?: FleetIssue[]
  series?: FleetSeries
  windows?: Array<Row & { project: string }>
  history?: FleetHistory
  standards?: Standard[]
}
