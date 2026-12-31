import type { RouteHandler } from '../routing/route-context.js'
import { currentMeasurements } from './measurements-current.js'
import { standardsView } from './measurements-display.js'
import {
  measuredSeries,
  requestTiming,
  selectedSeries,
  verifyUpkeep,
} from './measurements-series.js'
import {
  FITKIT_PROJECT_SELECTOR,
  MEASUREMENTS_ZONE,
  type Selection,
  calendarDate,
  calendarDay,
  nowInstant,
} from './measurements-values.js'
import { string } from './owner.js'
import { type FitkitSnapshotService, hasUsableRead } from './snapshot.js'
import { latestChecks, observedChecks } from './views.js'

function selector(raw: string | undefined, decode: boolean): string | undefined {
  if (!raw) return undefined
  try {
    const value = decode ? decodeURIComponent(raw) : raw
    return FITKIT_PROJECT_SELECTOR.test(value) ? value : undefined
  } catch {
    return undefined
  }
}

function refuse(status: number, code: string): Response {
  return Response.json({ ok: false, code }, { status })
}

function measurementsRead(
  service: FitkitSnapshotService | undefined,
  selection: Selection,
  view: 'index' | 'detail' | { date: string }
): Response {
  const shared = service?.read()
  const snapshot = shared && {
    ...shared,
    residents: shared.measurementsResidents ?? shared.residents,
  }
  if (!service || !snapshot || !snapshot.definitions || !hasUsableRead(snapshot)) {
    return refuse(503, 'fitkit_snapshot_unavailable')
  }
  const evidence = service.measurements
  const definitions = latestChecks(snapshot.definitions)
  if (
    selection.check !== undefined &&
    !definitions.some((item) => item.definition === selection.check)
  ) {
    return snapshot.catalogStale || snapshot.registryStale
      ? refuse(503, 'fitkit_snapshot_unavailable')
      : refuse(404, 'fitkit_check_not_found')
  }
  const residents = snapshot.residents.filter(
    ({ project }) => selection.project === undefined || selection.project === project
  )
  if (selection.project !== undefined && residents.length === 0) {
    return snapshot.registryStale
      ? refuse(503, 'fitkit_snapshot_unavailable')
      : refuse(404, 'fitkit_project_not_found')
  }

  const asOf = nowInstant()
  const projectsIncluded = residents.map(({ project }) => project)
  const pairs = residents.flatMap(({ project, reading }) => {
    if (!reading) return []
    return observedChecks(reading).flatMap((row) => {
      const check = string(row['check'])
      return check && (selection.check === undefined || selection.check === check)
        ? [{ project, check }]
        : []
    })
  })
  const readHistory = (today: number | null) =>
    evidence.history.read(
      selection,
      { projects: projectsIncluded, registryStale: snapshot.registryStale, pairs, today },
      asOf
    )
  const snapshotFields = {
    version: 2,
    snapshotAt: snapshot.measurementsPublishedAt ?? snapshot.publishedAt,
    projectsIncluded,
    timeZone: MEASUREMENTS_ZONE,
  }
  if (typeof view === 'object') {
    const history = readHistory(null)
    const activity = history.activity(view.date)
    return activity
      ? Response.json({ ...snapshotFields, historyCoverage: history.coverage, ...activity })
      : refuse(404, 'fitkit_activity_date_out_of_range')
  }

  const remediation = evidence.remediation.read(projectsIncluded, selection, asOf)
  const series = selectedSeries(measuredSeries(residents), selection)
  const current = currentMeasurements(
    residents,
    definitions,
    selection,
    evidence.taskLabels(),
    remediation.counts,
    remediation.coverage.state === 'complete',
    series,
    asOf,
    view === 'detail'
  )
  const today = calendarDate(asOf)
  const todayCovered =
    !snapshot.registryStale &&
    residents.every(
      ({ observation, readAt, stale }) =>
        observation === 'online' && !stale && readAt !== null && calendarDate(readAt) === today
    )
  const history = readHistory(todayCovered ? current.openFindingCount : null)
  const base = {
    ...snapshotFields,
    historyCoverage: history.coverage,
    remediationCoverage: remediation.coverage,
    ...standardsView(snapshot.standards),
    checks: current.checks,
    projects: current.projects,
    issues: current.issues,
  }
  return view === 'detail'
    ? Response.json({
        ...base,
        check: selection.check === undefined ? null : (current.checks[0] ?? null),
        project: selection.project ?? null,
        findings: current.findings,
        series,
        requestTiming: requestTiming(residents, selection),
        ...(selection.check === undefined || selection.check === 'verify-upkeep'
          ? { verifyUpkeep: verifyUpkeep(residents) }
          : {}),
        history: {
          dailyOpen: history.dailyOpen,
          weeklyFlow: selection.check === undefined ? [] : history.weeklyFlow,
          remediation: remediation.timeline(current.checks),
        },
      })
    : Response.json({
        ...base,
        openFindingCount: current.openFindingCount,
        history: {
          dailyOpen: history.dailyOpen,
          dailyFlow: history.dailyFlow,
          week: remediation.week(),
        },
      })
}

const invalid = () => refuse(400, 'fitkit_selector_invalid')

export const handleMeasurementsIndex: RouteHandler = ({ deps, url }) =>
  url.searchParams.size > 0 ? invalid() : measurementsRead(deps.fitkit, {}, 'index')

export const handleMeasurementsActivity: RouteHandler = ({ deps, url }) => {
  const date = calendarDay(url.searchParams.get('date'))
  if (!date || url.searchParams.size !== 1) return refuse(400, 'fitkit_activity_date_invalid')
  return measurementsRead(deps.fitkit, {}, { date })
}

export const handleMeasurementsCheck: RouteHandler = ({ deps, params, url }) => {
  const check = selector(params['check'], true)
  const projects = url.searchParams.getAll('project')
  const project = selector(projects[0], false)
  if (
    !check ||
    check.includes('/') ||
    url.searchParams.size > 1 ||
    projects.length !== url.searchParams.size ||
    (projects.length === 1 && !project)
  )
    return invalid()
  return measurementsRead(
    deps.fitkit,
    { check, ...(project === undefined ? {} : { project }) },
    'detail'
  )
}

export const handleMeasurementsProject: RouteHandler = ({ deps, params, url }) => {
  const project = selector(params['project'], true)
  if (!project || url.searchParams.size > 0) return invalid()
  return measurementsRead(deps.fitkit, { project }, 'detail')
}
