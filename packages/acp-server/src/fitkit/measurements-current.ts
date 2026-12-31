import { checkDisplay, classSeverity, issueSeverity } from './measurements-display.js'
import { findingMeasureEvidence } from './measurements-finding-evidence.js'
import type { Series } from './measurements-series.js'
import { STRICT_CONFIG_CHECK, strictConfigCoverage } from './measurements-strict-config.js'
import { findingSubjectEvidence } from './measurements-subject.js'
import { type Selection, calendarDate, count, exactKey, instant } from './measurements-values.js'
import { type Definition, type OwnerRow, isRow, number, string } from './owner.js'
import type { ResidentSnapshot } from './snapshot.js'
import { keyed, surfaceOf } from './views.js'

function checkView(item: Definition) {
  const { body } = item
  const display = isRow(item['display']) ? item['display'] : {}
  const action = isRow(body['action']) ? body['action'] : {}
  const probe = isRow(body['probe']) ? body['probe'] : {}
  const thresholds = isRow(body['thresholds']) ? body['thresholds'] : {}
  const rules = isRow(display['rules'])
    ? Object.entries(display['rules']).flatMap(([rule, value]) => {
        if (!rule.trim() || !isRow(value)) return []
        const subjectNoun = string(value['subject_noun'])
        const unit = value['unit'] === null ? null : string(value['unit'])
        if (!subjectNoun?.trim() || (unit !== null && !unit?.trim())) return []
        return [[rule, { subjectNoun, unit }] as const]
      })
    : []
  const classLabels = isRow(display['class_labels'])
    ? Object.entries(display['class_labels']).flatMap(([subject, value]) => {
        const label = string(value)
        return subject.trim() && label?.trim() ? [[subject, label] as const] : []
      })
    : []
  const findingClasses = Array.isArray(display['classes'])
    ? display['classes'].filter(isRow).flatMap((value) => {
        const subject = string(value['subject'])
        const meaning = string(value['meaning'])
        if (!subject?.trim() || !meaning?.trim()) return []
        return [
          {
            class: string(value['class']) ?? null,
            subject,
            meaning,
            severity: classSeverity(value['severity']),
          },
        ]
      })
    : []
  const kind = action['kind']
  const shape = probe['shape']
  return {
    check: item.definition,
    ...checkDisplay(display),
    title: string(display['title']) ?? string(body['title']) ?? item.definition,
    subjectNoun: string(display['subject_noun']) ?? null,
    areaId: string(display['area']) ?? null,
    areaTitle: string(display['area_title']) ?? null,
    summary: string(body['summary']) ?? null,
    shape: shape === 'point' || shape === 'window' ? shape : null,
    unit: string(display['unit']) ?? null,
    ...(rules.length > 0 ? { rules: Object.fromEntries(rules) } : {}),
    ...(classLabels.length > 0 ? { classLabels: Object.fromEntries(classLabels) } : {}),
    ...(findingClasses.length > 0 ? { findingClasses } : {}),
    thresholds: Object.fromEntries(
      Object.entries(thresholds).filter(([, value]) => number(value) !== undefined)
    ),
    action:
      kind === 'note' || kind === 'task' || kind === 'steer' || kind === 'queue'
        ? {
            kind,
            brief: string(action['brief']) ?? null,
            batch: typeof action['batch'] === 'boolean' ? action['batch'] : null,
          }
        : null,
  }
}

type Check = ReturnType<typeof checkView>
export type TaskLabel = { title: string | null; state: string | null }

export function artifactTask(check: string, subject: string): string | undefined {
  if (check !== 'artifact-size') return undefined
  return /^artifact-(?:content|size|unowned):(T-\d{5,}(?:\.[a-zA-Z0-9_-]+)?)$/.exec(subject)?.[1]
}

function findingLabel(
  check: string,
  subject: string,
  detail: OwnerRow,
  taskId?: string,
  label?: TaskLabel
) {
  if (label?.title) return label.title
  const summary = string(detail['summary'])
  if (summary) return summary
  if (taskId) return `Artifact folder ${taskId}`
  const leak = /^leak:[a-f0-9]+:(.+):[^:]+:\d+$/.exec(subject)?.[1]
  if (leak) return leak
  if (check === 'hook-duration' || check === 'recipe-duration') return subject
  const colon = subject.indexOf(':')
  return colon >= 0 && colon < subject.length - 1 ? subject.slice(colon + 1) : subject
}

export type AttemptCounts = ReadonlyMap<string, { skips: number; failures: number }>

function pendingRequest(value: unknown) {
  if (!isRow(value)) return undefined
  const at = instant(value['at'])
  const by = string(value['by'])
  if (at === null || by === undefined) return undefined
  const note = string(value['note'])
  return { at, by, ...(note === undefined ? {} : { note }) }
}

function findingView(
  resident: ResidentSnapshot,
  row: OwnerRow,
  catalog: Map<string, Check>,
  waivers: Map<string, OwnerRow>,
  labels: ReadonlyMap<string, TaskLabel>,
  attempts: AttemptCounts,
  knownAttempts: boolean,
  includeMeasureEvidence: boolean
) {
  const { project } = resident
  const check = string(row['check'])
  const subject = string(row['subject'])
  if (!check || !subject) return []
  const subjectEvidence = findingSubjectEvidence(check, subject)
  const measureEvidence = includeMeasureEvidence
    ? findingMeasureEvidence(row, check, subject, resident)
    : undefined
  const id = artifactTask(check, subject)
  const label = id === undefined ? undefined : labels.get(id)
  const source = isRow(row['detail']) ? row['detail'] : {}
  const content = isRow(source['content']) ? Object.keys(source['content']).sort() : []
  const citations = source['citations']
  const level = check === 'project-probe' ? source['level'] : undefined
  const detail = {
    archivedProject: string(source['archived_project']),
    level: level === 'red' || level === 'amber' || level === 'ok' ? level : undefined,
    summary: string(source['summary']) ?? null,
    sizeBytes: count(source['size_bytes']),
    contentKinds: content,
    citationCount: Array.isArray(citations) ? citations.length : count(source['citation_count']),
    taskState: label?.state ?? null,
  }
  const task = string(row['task']) ?? null
  const agent = string(row['agent']) ?? null
  const waiver = waivers.get(exactKey(check, subject))
  const recent = attempts.get(exactKey(project, check, subject))
  const openRequest = pendingRequest(row['open_request'])
  return [
    {
      project,
      check,
      subject,
      subjectLabel: findingLabel(check, subject, source, id, label),
      ...(subjectEvidence === undefined ? {} : { subjectEvidence }),
      ...(measureEvidence === undefined ? {} : { measureEvidence }),
      ...(openRequest === undefined ? {} : { openRequest }),
      subjectKind: catalog.get(check)?.subjectNoun ?? null,
      measured: number(row['measured']) ?? null,
      threshold: number(row['threshold']) ?? null,
      mode: string(row['mode']) ?? null,
      since: instant(row['since']),
      surface: surfaceOf(row['surface']),
      detail: Object.values(detail).some(
        (value) => value !== undefined && value !== null && (!Array.isArray(value) || value.length)
      )
        ? detail
        : null,
      attempt: task === null && agent === null ? null : { task, agent },
      cooldownUntil: instant(row['cooldown_until']),
      recentSkips: knownAttempts ? (recent?.skips ?? 0) : null,
      recentFailures: knownAttempts ? (recent?.failures ?? 0) : null,
      waived: row['waiver'] === true || waiver !== undefined,
      waiver: waiver
        ? {
            reason: string(waiver['reason']) ?? null,
            by: string(waiver['by']) ?? null,
            at: instant(waiver['at']),
            reviewAt: instant(waiver['review_at']),
          }
        : null,
    },
  ]
}

type Finding = ReturnType<typeof findingView>[number]

function projectView(
  resident: ResidentSnapshot,
  checks: readonly Check[],
  findings: readonly Finding[],
  includeMeasureEvidence: boolean
) {
  const { project, observation, readAt, stale, reading } = resident
  const adopted = keyed(reading?.adoptions ?? [], 'check')
  const observed = keyed(reading?.checks ?? [], 'check')
  const counts = new Map<string, number>()
  for (const row of findings) counts.set(row.check, (counts.get(row.check) ?? 0) + 1)
  return {
    project,
    status: observation,
    readAt,
    stale,
    complete: reading !== undefined,
    checks: checks.map(({ check }) => {
      const row = observed.get(check)
      const stage = string(adopted.get(check)?.['stage']) ?? 'unavailable'
      const source = adopted.get(check)?.['source']
      return {
        check,
        stage,
        source: source === 'policy' || source === 'deviation' ? source : null,
        coverage: string(row?.['coverage']) ?? null,
        coverageReason: string(row?.['coverage_reason']) ?? null,
        ...(includeMeasureEvidence && check === STRICT_CONFIG_CHECK && row
          ? { strictConfigCoverage: strictConfigCoverage(row) }
          : {}),
        openFindingCount:
          reading === undefined || stage === 'unavailable' ? null : (counts.get(check) ?? 0),
      }
    }),
    openFindingCount: reading === undefined ? null : findings.length,
  }
}

function ratio(row: Finding): number {
  return row.measured !== null && row.threshold !== null && row.threshold > 0
    ? row.measured / row.threshold
    : Number.NEGATIVE_INFINITY
}

function issueView(
  items: readonly Finding[],
  check: string,
  cardProject: string | null,
  definition: Check | undefined,
  attempts: AttemptCounts,
  series: ReadonlyMap<string, Series>,
  asOf: string
) {
  const actionKind = definition?.action?.kind ?? null
  const since = items.flatMap((item) => item.since ?? []).sort()
  const cooldownUntil =
    items
      .flatMap((item) => item.cooldownUntil ?? [])
      .sort()
      .at(-1) ?? null
  const strongest = ['enforcing', 'observing', 'standup'] as const
  const mode = strongest.find((mode) => items.some((item) => item.mode === mode)) ?? null
  const knownAttempts = items.every(
    (item) => item.recentSkips !== null && item.recentFailures !== null
  )
  const maxEvents = Math.max(
    0,
    ...items.map((row) => {
      const count = attempts.get(exactKey(row.project, row.check, row.subject))
      return (count?.skips ?? 0) + (count?.failures ?? 0)
    })
  )
  const handling =
    actionKind === 'note' || maxEvents >= 2
      ? 'call'
      : !knownAttempts
        ? 'unavailable'
        : cooldownUntil !== null && cooldownUntil > asOf
          ? 'cool'
          : mode === 'enforcing'
            ? 'auto'
            : 'idle'
  const ranked = [...items].sort((left, right) => ratio(right) - ratio(left))
  const points = ranked.flatMap(({ measured, threshold }) =>
    measured !== null && threshold !== null && threshold > 0 ? [{ measured, threshold }] : []
  )
  const timed =
    check === 'recipe-duration' || check === 'hook-duration'
      ? ranked
          .map(({ project, check, subject }) => series.get(exactKey(project, check, subject)))
          .find((item) => item && item.runs.length > 0)
      : undefined
  const today = calendarDate(asOf)
  const requestedCount = items.filter((item) => item.openRequest !== undefined).length
  const fixingCount = items.filter((item) => item.attempt !== null).length
  return {
    check,
    project: actionKind === 'note' ? null : cardProject,
    projects: [...new Set(items.map((item) => item.project))].sort(),
    cardProject,
    actionKind,
    handling,
    mode,
    openCount: items.length,
    severity: issueSeverity(definition?.findingClasses, items),
    ...(requestedCount === 0 ? {} : { requestedCount }),
    ...(fixingCount === 0 ? {} : { fixingCount }),
    firstOpenedAt: since[0] ?? null,
    lastOpenedAt: since.at(-1) ?? null,
    cooldownUntil,
    recentSkipsAndFailures: knownAttempts ? maxEvents : null,
    worstRatio: points[0] ? points[0].measured / points[0].threshold : null,
    card: {
      budgets: points.slice(0, 6),
      sizes: items
        .flatMap(({ detail }) =>
          detail?.sizeBytes ? [{ sizeBytes: detail.sizeBytes, kinds: detail.contentKinds }] : []
        )
        .sort((left, right) => right.sizeBytes - left.sizeBytes),
      openedTodayCount:
        since.length === items.length
          ? since.filter((at) => calendarDate(at) === today).length
          : null,
      timed: timed
        ? {
            project: timed.project,
            kind: timed.kind,
            group: timed.group,
            budgetMs: timed.budgetMs,
            runMs: timed.runs.map(({ ms }) => ms),
          }
        : null,
    },
  }
}

export function currentMeasurements(
  residents: readonly ResidentSnapshot[],
  definitions: readonly Definition[],
  selection: Selection,
  labels: ReadonlyMap<string, TaskLabel>,
  attempts: AttemptCounts,
  knownAttempts: boolean,
  series: readonly Series[],
  asOf: string,
  includeMeasureEvidence: boolean
) {
  const checks = definitions
    .filter((item) => selection.check === undefined || item.definition === selection.check)
    .map(checkView)
  const catalog = new Map(checks.map((item) => [item.check, item]))
  const timed = new Map(series.map((item) => [exactKey(item.project, item.kind, item.group), item]))
  const byIssue = new Map<
    string,
    {
      check: string
      cardProject: string | null
      items: Finding[]
    }
  >()
  const findings: Finding[] = []
  const projects = residents.map((resident) => {
    const { reading } = resident
    const waivers = new Map<string, OwnerRow>()
    for (const row of reading?.waivers ?? []) {
      const check = string(row['check'])
      const subject = string(row['subject'])
      if (check && subject) waivers.set(exactKey(check, subject), row)
    }
    const rows = (reading?.findings ?? []).flatMap((row) =>
      selection.check !== undefined && row['check'] !== selection.check
        ? []
        : findingView(
            resident,
            row,
            catalog,
            waivers,
            labels,
            attempts,
            knownAttempts,
            includeMeasureEvidence
          )
    )
    findings.push(...rows)
    const open = rows.filter((row) => !row.waived)
    for (const item of open) {
      const action = catalog.get(item.check)?.action?.kind ?? null
      const cardProject = action === 'note' ? (selection.project ?? null) : item.project
      const key = exactKey(item.check, ...(cardProject === null ? [] : [cardProject]))
      const group = byIssue.get(key) ?? { check: item.check, cardProject, items: [] }
      group.items.push(item)
      byIssue.set(key, group)
    }
    return projectView(resident, checks, open, includeMeasureEvidence)
  })
  return {
    checks,
    projects,
    findings,
    issues: [...byIssue.values()].map(({ check, cardProject, items }) =>
      issueView(items, check, cardProject, catalog.get(check), attempts, timed, asOf)
    ),
    openFindingCount: projects.every((row) => row.openFindingCount !== null)
      ? projects.reduce((sum, row) => sum + (row.openFindingCount ?? 0), 0)
      : null,
  }
}
