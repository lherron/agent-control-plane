import {
  type Definition,
  type OwnerRow,
  type ResidentRead,
  isRow,
  number,
  string,
} from './owner.js'
import type { FitkitSnapshot, ResidentSnapshot } from './snapshot.js'

export function keyed(rows: readonly OwnerRow[], field: string): Map<string, OwnerRow> {
  const entries = new Map<string, OwnerRow>()
  for (const row of rows) {
    const key = string(row[field])
    if (key !== undefined) entries.set(key, row)
  }
  return entries
}

export function observedChecks(reading: ResidentRead): OwnerRow[] {
  // include_inactive also returns stored inactive rows. The legacy measurements
  // and detect readouts describe the default status read, which lists probes.
  return reading.checks.filter(
    ({ config, stage }) => (isRow(config) && config['enabled'] === true) || stage === 'observing'
  )
}

export function projectView(project: ResidentSnapshot) {
  const { reading, observation } = project
  if (reading === undefined || observation === 'offline') {
    return {
      project: project.project,
      status: 'offline' as const,
      error: project.error ?? 'Complete check status unavailable from resident',
    }
  }
  const checks = keyed(reading.checks, 'check')
  const assessments = new Map<string, OwnerRow>()
  for (const verdict of ['observing', 'declined', 'deferred'] as const) {
    for (const { check, reason, by, at, revisit_at } of reading[verdict]) {
      if (typeof check === 'string') assessments.set(check, { reason, by, at, revisit_at, verdict })
    }
  }
  const adoptions = reading.adoptions.map((adoption) => {
    const { check, version, stage, source, policy_stage, policy_reason, needs_standup } = adoption
    const status = typeof check === 'string' ? checks.get(check) : undefined
    const checkConfig = isRow(status?.['config']) ? status['config'] : undefined
    const config = checkConfig?.['version'] === version ? checkConfig : undefined
    const standup = isRow(status?.['standup']) ? status['standup'] : undefined
    const assessment = typeof check === 'string' ? assessments.get(check) : undefined
    return {
      definition: check,
      version,
      stage,
      source,
      policy_stage,
      policy_reason,
      needs_standup:
        stage === 'needs_standup' || needs_standup === true || status?.['needs_standup'] === true,
      standup_task: standup?.['task'] ?? config?.['standup_task'] ?? null,
      config: config?.['overrides'] ?? (assessment ? { assessment } : {}),
      updated_at: config?.['updated_at'] ?? assessment?.['at'] ?? null,
    }
  })
  return {
    project: project.project,
    status: observation,
    profile: reading.profile,
    adoptions: adoptions.filter(({ stage }) => stage !== 'unassessed'),
    waivers: reading.waivers.map(({ check, subject, reason, by, at, review_at }) => ({
      definition: check,
      subject,
      reason,
      by,
      at,
      review_at,
    })),
    unassessed: adoptions.filter(({ stage }) => stage === 'unassessed'),
  }
}

function coverage(reading: ResidentRead) {
  return Object.fromEntries(
    observedChecks(reading).map(({ check, coverage, samples }) => [check, { coverage, samples }])
  )
}

// These fields were introduced for the mobile v2 projection. The desktop
// measurements endpoint retains its original owner payload shape.
const legacyFindingDetail = new Set(['project-probe', 'priming-budget', 'skill-validity'])
const timedSeries = new Set(['recipe-duration', 'hook-duration', 'verify-flake'])

function desktopWindow(window: OwnerRow): OwnerRow {
  if (!timedSeries.has(string(window['series']) ?? '')) return window
  const { threshold: _threshold, threshold_key: _thresholdKey, ...legacy } = window
  return legacy
}

function desktopFinding(finding: OwnerRow): OwnerRow {
  if (legacyFindingDetail.has(string(finding['check']) ?? '')) return finding
  const { detail: _detail, ...legacy } = finding
  return legacy
}

export function measurementsView(snapshot: FitkitSnapshot) {
  return Object.fromEntries(
    snapshot.residents.map((resident) => {
      const { readAt, observedAt, reading, observation, project, error } = resident
      const base = {
        project,
        status: observation,
        read_at: readAt ?? observedAt,
        ...(error !== undefined ? { error } : {}),
        windows: reading?.windows.map(desktopWindow) ?? [],
        findings: reading?.findings.map(desktopFinding) ?? [],
      }
      return [
        project,
        reading
          ? {
              ...base,
              truncated: false,
              review_due: reading.reviewDue,
              plays: reading.plays,
              coverage: coverage(reading),
            }
          : base,
      ]
    })
  )
}

type Surface = { kind: string; name: string }
export function surfaceOf(value: unknown): Surface | null {
  if (!isRow(value)) return null
  const kind = string(value['kind'])
  const name = string(value['name'])
  return kind && name ? { kind, name } : null
}

type DetectCell =
  | { project: string; status: 'offline'; stage?: never; open?: never }
  | {
      project: string
      status: 'online' | 'bootstrapping'
      stage: string
      source: unknown
      open: number | null
      groups?: Array<{ surface: Surface | null; subjects: string[] }>
      groups_partial?: boolean
    }

function detectCell(
  resident: ResidentSnapshot,
  check: string,
  versionSurfaces: ReadonlyMap<string, unknown>
): DetectCell {
  const { project, reading, observation } = resident
  if (observation === 'offline' || reading === undefined) return { project, status: 'offline' }
  const adoption = reading.adoptions.find((adoption) => adoption['check'] === check)
  const observed = observedChecks(reading).find((record) => record['check'] === check)
  const stage = string(adoption?.['stage'])
  const surfaceKind = versionSurfaces.get(`${check}/${String(adoption?.['version'])}`)
  const counts = observed?.['findings']
  const open =
    observation === 'bootstrapping'
      ? null
      : observed
        ? isRow(counts)
          ? (number(counts['open']) ?? null)
          : null
        : 0
  const cell: DetectCell = {
    project,
    status: observation,
    stage: stage === undefined || stage === 'unassessed' ? 'no_stage' : stage,
    source: adoption?.['source'],
    open,
  }
  if (!surfaceKind || surfaceKind === 'project') return cell
  const groups = new Map<string, { surface: Surface | null; subjects: string[] }>()
  for (const finding of reading.findings) {
    if (finding['check'] !== check || typeof finding['subject'] !== 'string') continue
    const surface = surfaceOf(finding['surface'])
    const key = JSON.stringify(surface)
    const item = groups.get(key) ?? { surface, subjects: [] }
    item.subjects.push(finding['subject'])
    groups.set(key, item)
  }
  cell.groups = [...groups.values()].sort(
    (left, right) =>
      (left.surface?.kind ?? '').localeCompare(right.surface?.kind ?? '') ||
      (left.surface?.name ?? '').localeCompare(right.surface?.name ?? '')
  )
  cell.groups_partial =
    open === null || cell.groups.reduce((sum, group) => sum + group.subjects.length, 0) !== open
  return cell
}

function detectRefs(enforcers: unknown): string[] {
  if (!Array.isArray(enforcers)) return []
  return enforcers.flatMap((enforcer) =>
    isRow(enforcer) &&
    enforcer['kind'] === 'detect' &&
    enforcer['planned'] === false &&
    typeof enforcer['ref'] === 'string'
      ? [enforcer['ref']]
      : []
  )
}

function rollup(refs: Set<string>, detect: Record<string, DetectCell[]>) {
  const projectStages = new Map<string, Set<string>>()
  const offline = new Set<string>()
  const incomplete = new Set<string>()
  let openFindings: number | null = refs.size > 0 ? null : 0
  for (const check of refs) {
    for (const cell of detect[check] ?? []) {
      if (cell.status === 'offline') {
        offline.add(cell.project)
        continue
      }
      const projects = projectStages.get(cell.stage) ?? new Set<string>()
      projects.add(cell.project)
      projectStages.set(cell.stage, projects)
      if (cell.open === null) incomplete.add(cell.project)
      else openFindings = (openFindings ?? 0) + cell.open
    }
  }
  return {
    checks: refs.size,
    stages: Object.fromEntries(
      [...projectStages].map(([stage, projects]) => [stage, projects.size])
    ),
    offline: offline.size,
    incomplete: incomplete.size,
    open_findings: openFindings,
  }
}

export function overviewView(
  snapshot: FitkitSnapshot,
  definitions: readonly Definition[],
  standards: readonly OwnerRow[]
) {
  const surfaces = new Map(
    definitions.map(({ definition, version, body }) => [
      `${definition}/${String(version)}`,
      body['surface'],
    ])
  )
  const clausesOf = (standard: OwnerRow): OwnerRow[] =>
    Array.isArray(standard['clauses']) ? standard['clauses'].filter(isRow) : []
  const refs = new Set(
    standards.flatMap((standard) =>
      clausesOf(standard).flatMap((clause) => detectRefs(clause['enforcers']))
    )
  )
  const detect = Object.fromEntries(
    [...refs].map((check) => [
      check,
      snapshot.residents.map((resident) => detectCell(resident, check, surfaces)),
    ])
  )
  return {
    definitions,
    projects: snapshot.residents.map(projectView),
    detect,
    standards: standards.map((standard) => {
      const standardRefs = new Set<string>()
      const clauses = clausesOf(standard).map((clause) => {
        const clauseRefs = new Set(detectRefs(clause['enforcers']))
        for (const ref of clauseRefs) standardRefs.add(ref)
        return { ...clause, readout: rollup(clauseRefs, detect) }
      })
      return { ...standard, clauses, readout: rollup(standardRefs, detect) }
    }),
  }
}

export function latestChecks(definitions: readonly Definition[]): Definition[] {
  const latest = new Map<string, Definition>()
  for (const item of definitions) {
    if (item.kind !== 'check') continue
    const existing = latest.get(item.definition)
    if (!existing || item.version > existing.version) latest.set(item.definition, item)
  }
  return [...latest.values()].sort((left, right) => left.definition.localeCompare(right.definition))
}
