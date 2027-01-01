import type { Fleet, FleetCheck, FleetFinding, FleetProject, Section } from './fleet.js'

export const OVERVIEW_SECTIONS: Section[] = ['definitions', 'findings', 'standards']
export const MEASUREMENT_SECTIONS: Section[] = ['findings', 'windows']

const measured = ({ enabled, stage }: FleetCheck) => enabled || stage === 'observing'

function grouped<T extends { project: string }>(rows: readonly T[] = []): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    const group = groups.get(row.project)
    if (group) group.push(row)
    else groups.set(row.project, [row])
  }
  return groups
}

function adoptionView(row: FleetCheck) {
  return {
    definition: row.check,
    version: row.version,
    stage: row.stage,
    source: row.source,
    policy_stage: row.policy_stage,
    policy_reason: row.policy_reason,
    needs_standup: row.needs_standup,
    standup_task: row.standup?.task ?? null,
    config:
      Object.keys(row.overrides).length === 0 && row.assessment
        ? { assessment: row.assessment }
        : row.overrides,
    updated_at: row.updated_at,
  }
}

function projectView(row: FleetProject) {
  const { project, state, profile } = row
  if (state === 'unavailable') return { project, status: 'offline', error: row.stale_reason }
  const adoptions = row.checks.map(adoptionView)
  return {
    project,
    status: state,
    profile,
    adoptions: adoptions.filter(({ stage }) => stage !== 'unassessed'),
    waivers: row.waivers.map(({ check, ...waiver }) => ({ definition: check, ...waiver })),
    unassessed: adoptions.filter(({ stage }) => stage === 'unassessed'),
  }
}

/** One project's state for a check a standard relies on, by surface where it has one. */
function detectCell(
  { project, state, checks }: FleetProject,
  check: string,
  surfaces: ReadonlyMap<string, unknown>,
  findings: readonly FleetFinding[]
) {
  if (state === 'unavailable') return { project, status: 'offline' }
  const row = checks.find((row) => row.check === check)
  const open = row && measured(row) ? (row.open ?? 0) + row.waived : 0
  const cell = {
    project,
    status: state,
    stage: row === undefined || row.stage === 'unassessed' ? 'no_stage' : row.stage,
    source: row?.source,
    open,
  }
  const surface = surfaces.get(`${check}/${row?.version}`)
  if (!surface || surface === 'project') return cell
  const groups = new Map<string, { surface: FleetFinding['surface']; subjects: string[] }>()
  for (const { surface, subject } of findings.filter((finding) => finding.check === check)) {
    const key = `${surface?.kind ?? ''} ${surface?.name ?? ''}`
    const group = groups.get(key) ?? { surface, subjects: [] }
    group.subjects.push(subject)
    groups.set(key, group)
  }
  return {
    ...cell,
    groups: [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([, group]) => group),
    groups_partial: state !== 'online',
  }
}

export function overviewView(fleet: Fleet) {
  const definitions = (fleet.definitions ?? []).filter(({ kind }) => kind === 'check')
  const standards = fleet.standards ?? []
  const surfaces = new Map(
    definitions.map(({ definition, version, body }) => [
      `${definition}/${version}`,
      body['surface'],
    ])
  )
  const findings = grouped(fleet.findings)
  const checks = new Set(
    standards
      .flatMap(({ clauses }) => clauses.flatMap(({ enforcers }) => enforcers ?? []))
      .filter(({ kind, planned }) => kind === 'detect' && !planned)
      .map(({ ref }) => ref)
  )
  return {
    definitions,
    projects: fleet.projects.map(projectView),
    detect: Object.fromEntries(
      [...checks].map((check) => [
        check,
        fleet.projects.map((project) =>
          detectCell(project, check, surfaces, findings.get(project.project) ?? [])
        ),
      ])
    ),
    standards,
  }
}

export function measurementsView(fleet: Fleet) {
  const findings = grouped(fleet.findings)
  const windows = grouped(fleet.windows)
  return Object.fromEntries(
    fleet.projects.map((row) => [
      row.project,
      {
        project: row.project,
        status: row.state === 'unavailable' ? 'offline' : row.state,
        read_at: row.measured_at,
        ...(row.state === 'unavailable' ? { error: row.stale_reason } : {}),
        windows: (windows.get(row.project) ?? []).map(
          ({ project: _project, threshold: _threshold, threshold_key: _key, ...window }) => window
        ),
        findings: (findings.get(row.project) ?? []).map((finding) => ({
          check: finding.check,
          subject: finding.subject,
          measured: finding.measured,
          threshold: finding.threshold,
          mode: finding.mode,
          waiver: finding.waived,
          since: finding.since,
          surface: finding.surface,
          // Shown only in a check page's raw source data.
          task: finding.attempt?.task,
          agent: finding.attempt?.agent,
          cooldown_until: finding.cooldown_until ?? undefined,
          evidence_observed_at: finding.evidence.recorded_at ?? undefined,
          detail: finding.evidence.fields ?? undefined,
        })),
        truncated: false,
        review_due: row.review_due,
        plays: row.plays,
        coverage: Object.fromEntries(
          row.checks
            .filter(measured)
            .map(({ check, coverage, samples }) => [check, { coverage, samples }])
        ),
      },
    ])
  )
}

export function standupsView(fleet: Fleet) {
  return Object.fromEntries(
    fleet.projects.flatMap(({ checks }) =>
      checks.flatMap(({ standup }) =>
        standup?.state
          ? [
              [
                standup.task,
                {
                  phase: standup.phase,
                  workflow_status: standup.workflow_status,
                  task_state: standup.state,
                },
              ],
            ]
          : []
      )
    )
  )
}
