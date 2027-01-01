import type {
  CatalogCheck,
  Fleet,
  FleetFinding,
  FleetHistory,
  FleetIssue,
  FleetProject,
  FleetQuery,
  FleetSeries,
  Row,
  Section,
} from './fleet.js'
import { UNREACHED } from './foundry.js'
import { measureEvidence, strictConfigCoverage, subjectEvidence } from './phone-evidence.js'

export const INDEX_SECTIONS: Section[] = ['checks', 'issues', 'history', 'standards']
export const DETAIL_SECTIONS: Section[] = [...INDEX_SECTIONS, 'findings', 'series']

const SKIP_REASON_LIMIT = 240
const UPKEEP_PASSES = 20

/** The answer's rows grouped by project, as the phone asks for them. */
const byProject = (fleet: Fleet) => new Map(fleet.projects.map((row) => [row.project, row]))

const status = ({ state }: FleetProject) => (state === 'unavailable' ? 'offline' : state)

function snapshot(fleet: Fleet) {
  return {
    version: 2,
    snapshotAt: fleet.as_of,
    projectsIncluded: fleet.projects.map(({ project }) => project),
    timeZone: fleet.time_zone,
  }
}

// Foundry gives its reasons as sentences; installed phones know these codes.
const historyReasons: Record<string, string> = {
  'a selected project has no complete measure yet': 'history_cohort_unconfirmed',
  'some checks were first measured inside this window': 'history_coverage_incomplete',
  [UNREACHED]: 'history_unavailable',
}

function historyReason({ complete, reason }: FleetHistory) {
  return complete ? null : (historyReasons[reason ?? ''] ?? 'history_coverage_incomplete')
}

/**
 * The phone takes a day's activity and the chart as one reading only when their
 * times are equal, and they come from two calls. Rounding down to 30 s, the age
 * these answers had before, lets the second call match the first.
 */
function historyTime(at: string): string {
  const step = 30_000
  return new Date(Math.floor(Date.parse(at) / step) * step).toISOString()
}

function historyCoverage(history: FleetHistory) {
  return {
    state: history.complete ? 'complete' : 'partial',
    asOf: historyTime(history.as_of),
    reason: historyReason(history),
  }
}

function checkView({ check, title, summary, shape, action, thresholds, display }: CatalogCheck) {
  const { area, area_title, subject_noun, unit, rules, class_labels, classes, ...copy } = display
  return {
    check,
    icon: copy['icon'],
    plain: copy['plain'],
    explain: copy['explain'],
    standards: copy['standards'],
    metrics: copy['metrics'],
    limits: copy['limits'],
    title,
    subjectNoun: subject_noun ?? null,
    areaId: area ?? null,
    areaTitle: area_title ?? null,
    summary,
    shape,
    unit: unit ?? null,
    rules:
      rules &&
      Object.fromEntries(
        Object.entries(rules as Record<string, Row>).map(([rule, { subject_noun, unit }]) => [
          rule,
          { subjectNoun: subject_noun, unit },
        ])
      ),
    classLabels: class_labels,
    findingClasses: classes,
    thresholds: thresholds ?? {},
    action: action && {
      kind: action['kind'],
      brief: action['brief'] ?? null,
      batch: action['batch'] ?? null,
    },
  }
}

function projectView(project: FleetProject, checks: readonly CatalogCheck[], detail: boolean) {
  const rows = new Map(project.checks.map((row) => [row.check, row]))
  return {
    project: project.project,
    status: status(project),
    readAt: project.measured_at,
    stale: project.stale,
    complete: project.recorded && project.state !== 'unavailable',
    checks: checks.map(({ check }) => {
      const row = rows.get(check)
      return {
        check,
        stage: row?.stage ?? 'unavailable',
        source: row?.source ?? null,
        coverage: row?.coverage ?? null,
        coverageReason: row?.coverage_reason ?? null,
        ...(detail && row?.unresolved
          ? { strictConfigCoverage: strictConfigCoverage(row.unresolved) }
          : {}),
        openFindingCount: project.recorded ? (row?.open ?? null) : null,
      }
    }),
    openFindingCount: project.open_findings,
  }
}

function issueView(issue: FleetIssue) {
  const { timed } = issue
  return {
    check: issue.check,
    project: issue.action === 'note' ? null : issue.project,
    projects: issue.projects,
    cardProject: issue.project,
    actionKind: issue.action,
    handling: issue.handling,
    mode: issue.mode,
    openCount: issue.open,
    severity: issue.severity ?? undefined,
    requestedCount: issue.requested || undefined,
    fixingCount: issue.being_fixed || undefined,
    firstOpenedAt: issue.first_opened_at,
    lastOpenedAt: issue.last_opened_at,
    cooldownUntil: issue.cooldown_until,
    recentSkipsAndFailures: issue.skips_and_failures_30d,
    worstRatio: issue.worst_ratio,
    card: {
      budgets: issue.budgets,
      sizes: issue.sizes.map(({ bytes, kinds }) => ({ sizeBytes: bytes, kinds })),
      openedTodayCount: issue.opened_today,
      timed: timed && {
        project: timed.project,
        kind: timed.series,
        group: timed.group,
        budgetMs: timed.threshold,
        runMs: timed.run_ms,
      },
    },
  }
}

function findingDetail({ check, evidence, task }: FleetFinding) {
  const fields = evidence.fields ?? {}
  const { content, citations } = fields
  const detail = {
    archivedProject: fields['archived_project'],
    level: check === 'project-probe' ? fields['level'] : undefined,
    summary: fields['summary'] ?? null,
    sizeBytes: fields['size_bytes'] ?? null,
    contentKinds: content ? Object.keys(content).sort() : [],
    citationCount: Array.isArray(citations) ? citations.length : (fields['citation_count'] ?? null),
    taskState: task?.state ?? null,
  }
  const known = Object.values(detail).some((value) =>
    Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null
  )
  return known ? detail : null
}

function findingView(finding: FleetFinding, project: FleetProject | undefined, noun: unknown) {
  const { waiver, attempt, request } = finding
  return {
    project: finding.project,
    check: finding.check,
    subject: finding.subject,
    subjectLabel: finding.label,
    subjectEvidence: subjectEvidence(finding),
    measureEvidence: measureEvidence(finding, project),
    openRequest: request
      ? { at: request.at, by: request.by, note: request.note ?? undefined }
      : undefined,
    subjectKind: noun ?? null,
    measured: finding.measured,
    threshold: finding.threshold,
    mode: finding.mode,
    since: finding.since,
    surface: finding.surface,
    detail: findingDetail(finding),
    attempt: attempt && { task: attempt.task, agent: attempt.agent },
    cooldownUntil: finding.cooldown_until,
    recentSkips: finding.skips_30d,
    recentFailures: finding.failures_30d,
    waived: finding.waived,
    waiver: waiver && {
      reason: waiver.reason,
      by: waiver.by,
      at: waiver.at,
      reviewAt: waiver.review_at,
    },
  }
}

function seriesView(window: FleetSeries['windows'][number]) {
  const flake = window.series === 'verify-flake'
  return {
    project: window.project,
    kind: window.series,
    group: window.group,
    recipe: window.recipe,
    node: window.node,
    hook: window.hook,
    hookClass: window.class,
    n: window.n,
    p50Ms: window.p50,
    p90Ms: window.p90,
    maxMs: window.max,
    observedAt: window.last_at,
    budgetMs: flake ? null : window.threshold,
    flakeThreshold: flake ? window.threshold : null,
    runs: window.runs,
    heads: flake
      ? window.heads.map(({ head, at, flaky, failed_at, passed_at }) => ({
          head,
          at,
          flaky,
          failedAt: failed_at,
          passedAt: passed_at,
        }))
      : [],
  }
}

function attemptView({
  seq,
  skip_reason,
  settlement,
  ...event
}: FleetHistory['attempts']['timeline'][number]) {
  return {
    ...event,
    ledgerSeq: seq,
    skipReason:
      skip_reason?.replace(/\s+/g, ' ').trim().slice(0, SKIP_REASON_LIMIT).trimEnd() || null,
    settlement: settlement
      ? {
          measured: settlement.measured,
          threshold: settlement.threshold,
          settlingHead: settlement.head,
          gone: settlement.gone,
          unit: settlement.unit,
        }
      : undefined,
  }
}

function standardsView({ standards = [] }: Fleet) {
  // An empty catalog would hide the standards built into the phone.
  if (standards.length === 0) return {}
  return {
    standards: standards.map(({ scope, slug, status, icon, area, body }) => ({
      scope,
      slug,
      title: body['title'],
      status,
      icon,
      area,
      body: { rule: body['rule'], why: body['why'] ?? undefined },
    })),
  }
}

function current(fleet: Fleet, history: FleetHistory, detail: boolean) {
  const checks = fleet.checks ?? []
  const { complete } = history.attempts
  return {
    ...snapshot(fleet),
    historyCoverage: historyCoverage(history),
    remediationCoverage: {
      state: complete ? 'complete' : 'partial',
      asOf: history.as_of,
      reason: complete ? null : 'ledger_unavailable',
    },
    ...standardsView(fleet),
    checks: checks.map(checkView),
    projects: fleet.projects.map((project) => projectView(project, checks, detail)),
    issues: (fleet.issues ?? []).map(issueView),
  }
}

export function indexView(fleet: Fleet, history: FleetHistory) {
  const { week } = history.attempts
  return {
    ...current(fleet, history, false),
    openFindingCount: fleet.open_findings,
    history: {
      dailyOpen: history.daily_open,
      dailyFlow: history.daily_flow,
      week: {
        started: week.started,
        resolved: week.resolved,
        failed: week.failed,
        medianResolvedSeconds: week.median_resolved_seconds,
      },
    },
  }
}

export function detailView(fleet: Fleet, history: FleetHistory, { check, project }: FleetQuery) {
  const projects = byProject(fleet)
  const base = current(fleet, history, true)
  const nouns = new Map(base.checks.map(({ check, subjectNoun }) => [check, subjectNoun]))
  const series = fleet.series
  return {
    ...base,
    check: check === undefined ? null : (base.checks[0] ?? null),
    project: project ?? null,
    findings: (fleet.findings ?? []).map((finding) =>
      findingView(finding, projects.get(finding.project), nouns.get(finding.check))
    ),
    series: (series?.windows ?? []).map(seriesView),
    requestTiming: (series?.request_timing ?? []).map((window) => ({
      project: window.project,
      route: window.route,
      n: window.n,
      p50Ms: window.p50,
      p95Ms: window.p95,
      maxMs: window.max,
      thresholdMs: window.threshold,
    })),
    ...(check === undefined || check === 'verify-upkeep'
      ? {
          verifyUpkeep: (series?.upkeep ?? []).map(({ project, passes }) => ({
            project,
            readAt: projects.get(project)?.measured_at ?? null,
            stale: projects.get(project)?.stale ?? true,
            state: passes.length > 0 ? 'available' : 'unavailable',
            passes: passes.slice(0, UPKEEP_PASSES),
          })),
        }
      : {}),
    history: {
      dailyOpen: history.daily_open,
      weeklyFlow:
        check === undefined
          ? []
          : history.weekly_flow.map(({ week_start, ...week }) => ({
              weekStart: week_start,
              ...week,
            })),
      remediation: history.attempts.timeline.map(attemptView),
    },
  }
}

export function activityView(
  fleet: Fleet,
  history: FleetHistory,
  day: NonNullable<FleetHistory['day']>
) {
  return {
    ...snapshot(fleet),
    historyCoverage: historyCoverage(history),
    date: day.date,
    opened: day.opened,
    resolved: day.resolved,
    rows: day.transitions
      .map(({ seq, at, project, check, subject, event }) => ({
        ledgerSeq: seq,
        at,
        project,
        check,
        subject,
        event,
      }))
      .sort((left, right) => right.at.localeCompare(left.at) || right.ledgerSeq - left.ledgerSeq),
    dayCoverage: day.complete
      ? { state: 'complete', reason: null }
      : { state: 'partial', reason: historyReason(history) },
  }
}
