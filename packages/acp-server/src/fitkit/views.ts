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

function gridFindings(reading: ResidentRead | undefined) {
  const findings = (reading?.findings ?? []).flatMap((row) => {
    const check = string(row['check'])
    const subject = string(row['subject'])
    if (!check || !subject) return []
    return [
      {
        check,
        subject,
        measured: number(row['measured']) ?? null,
        threshold: number(row['threshold']) ?? null,
        mode: string(row['mode']) ?? null,
        since: string(row['since']) ?? null,
        waiver: row['waiver'] === true,
        surface: surfaceOf(row['surface']),
      },
    ]
  })
  return findings.sort(
    (left, right) =>
      left.check.localeCompare(right.check) || left.subject.localeCompare(right.subject)
  )
}

function gridDurations(reading: ResidentRead | undefined, series: string) {
  const best = new Map<string, { group: string; p90Ms: number; n: number; observedAt: string }>()
  for (const window of reading?.windows ?? []) {
    if (window['series'] !== series) continue
    const group = string(window['group'])
    const p90Ms = number(window['p90'])
    const n = number(window['n'])
    const observedAt = string(window['last_at'])
    if (!group || p90Ms === undefined || n === undefined || !observedAt) continue
    const existing = best.get(group)
    if (existing && Date.parse(existing.observedAt) >= Date.parse(observedAt)) continue
    best.set(group, { group, p90Ms, n, observedAt })
  }
  return [...best.values()].sort((left, right) => left.group.localeCompare(right.group))
}

function gridProject(resident: ResidentSnapshot, catalog: readonly Definition[]) {
  const { reading } = resident
  const openFindings = gridFindings(reading)
  const findingCount = new Map<string, number>()
  for (const finding of openFindings) {
    if (!finding.waiver) findingCount.set(finding.check, (findingCount.get(finding.check) ?? 0) + 1)
  }
  const adopted = keyed(reading?.adoptions ?? [], 'check')
  const ownerChecks = keyed(reading?.checks ?? [], 'check')
  const coverageGaps: Array<{ check: string; coverage: string; reason: string | null }> = []
  const checks = catalog.map((item) => {
    const check = item.definition
    const row = ownerChecks.get(check)
    const coverage = string(row?.['coverage']) ?? null
    const stage = string(adopted.get(check)?.['stage']) ?? 'unavailable'
    const source = adopted.get(check)?.['source']
    if (
      coverage === 'pending' ||
      coverage === 'insufficient' ||
      coverage === 'unavailable' ||
      stage === 'unavailable'
    ) {
      coverageGaps.push({
        check,
        coverage: coverage ?? 'unavailable',
        reason: string(row?.['coverage_reason']) ?? null,
      })
    }
    return {
      check,
      title: string(item.body['title']) ?? check,
      stage,
      source: source === 'policy' || source === 'deviation' ? source : null,
      coverage,
      openFindingCount:
        reading === undefined || stage === 'unavailable' ? null : (findingCount.get(check) ?? 0),
    }
  })
  return {
    project: resident.project,
    status: resident.observation,
    readAt: resident.readAt,
    stale: resident.stale,
    complete: reading !== undefined,
    checks,
    openFindings,
    coverageGaps,
    reviewDueCount: reading?.reviewDue.length ?? null,
    durations: {
      recipe: gridDurations(reading, 'recipe-duration'),
      hook: gridDurations(reading, 'hook-duration'),
    },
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

export function gridView(snapshot: FitkitSnapshot, definitions: readonly Definition[]) {
  const catalog = latestChecks(definitions)
  return {
    version: 1,
    snapshotAt: snapshot.publishedAt,
    projects: snapshot.residents.map((resident) => gridProject(resident, catalog)),
  }
}
