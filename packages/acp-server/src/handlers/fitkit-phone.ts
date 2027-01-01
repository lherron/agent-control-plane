import type { FleetQuery } from '../fitkit/fleet.js'
import { type NamedFinding, type WriteStatus, refusalCode } from '../fitkit/foundry.js'
import {
  DETAIL_SECTIONS,
  INDEX_SECTIONS,
  activityView,
  detailView,
  indexView,
} from '../fitkit/phone.js'
import { badRequest } from '../http.js'
import {
  parseJsonBody,
  readNonBlankStringField,
  readOptionalTrimmedStringField,
  requireRecord,
  requireTrimmedStringField,
} from '../parsers/body.js'
import type { RouteHandler } from '../routing/route-context.js'

const SELECTOR = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_.-]*)*$/
const MAX_REVIEW_DAYS = 365

const refuse = (status: number, code: string) => Response.json({ ok: false, code }, { status })
const invalidSelector = () => refuse(400, 'fitkit_selector_invalid')

const notFound: Record<string, string> = {
  fitkit_check_unknown: 'fitkit_check_not_found',
  fitkit_project_unknown: 'fitkit_project_not_found',
  fitkit_fleet_date_invalid: 'fitkit_activity_date_out_of_range',
}

async function measurements(
  deps: Parameters<RouteHandler>[0]['deps'],
  query: FleetQuery
): Promise<Response> {
  try {
    if (!deps.foundry) return refuse(503, 'fitkit_snapshot_unavailable')
    const { fleet } = await deps.foundry.fleet(query)
    const { history } = fleet
    if (!history) return refuse(503, 'fitkit_snapshot_unavailable')
    if (history.day) return Response.json(activityView(fleet, history, history.day))
    return Response.json(
      query.check === undefined && query.project === undefined
        ? indexView(fleet, history)
        : detailView(fleet, history, query)
    )
  } catch (error) {
    const code = notFound[refusalCode(error)]
    return code === undefined ? refuse(503, 'fitkit_snapshot_unavailable') : refuse(404, code)
  }
}

function pathSelector(raw: string | undefined): string | undefined {
  try {
    const value = decodeURIComponent(raw ?? '')
    return SELECTOR.test(value) ? value : undefined
  } catch {
    return undefined
  }
}

export const handleMeasurementsIndex: RouteHandler = ({ deps, url }) =>
  url.searchParams.size > 0 ? invalidSelector() : measurements(deps, { include: INDEX_SECTIONS })

export const handleMeasurementsActivity: RouteHandler = ({ deps, url }) => {
  const date = url.searchParams.get('date') ?? ''
  const day = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(date) : undefined
  // A date such as February 30 reads as the next month's.
  const real = day && !Number.isNaN(day.getTime()) && day.toISOString().startsWith(date)
  if (!real || url.searchParams.size !== 1) return refuse(400, 'fitkit_activity_date_invalid')
  return measurements(deps, { include: ['history'], date })
}

export const handleMeasurementsCheck: RouteHandler = ({ deps, params, url }) => {
  const check = pathSelector(params['check'])
  const project = url.searchParams.get('project')
  if (
    !check ||
    check.includes('/') ||
    url.searchParams.size > 1 ||
    (url.searchParams.size === 1 && !SELECTOR.test(project ?? ''))
  )
    return invalidSelector()
  return measurements(deps, {
    include: DETAIL_SECTIONS,
    check,
    ...(project === null ? {} : { project }),
  })
}

export const handleMeasurementsProject: RouteHandler = ({ deps, params, url }) => {
  const project = pathSelector(params['project'])
  if (!project || url.searchParams.size > 0) return invalidSelector()
  return measurements(deps, { include: DETAIL_SECTIONS, project })
}

function onlyFields(row: Record<string, unknown>, ...fields: string[]): void {
  const unexpected = Object.keys(row).find((field) => !fields.includes(field))
  if (unexpected !== undefined) badRequest('unexpected field', { field: unexpected })
}

function parseFindings(input: unknown): NamedFinding[] {
  if (!Array.isArray(input) || input.length === 0) {
    badRequest('findings must be a non-empty array', { field: 'findings' })
  }
  return input.map((value: unknown, index) => {
    const field = `findings[${index}]`
    const row = requireRecord(value, field)
    onlyFields(row, 'project', 'check', 'subject')
    const project = readNonBlankStringField(row, 'project')
    const check = readNonBlankStringField(row, 'check')
    const subject = readNonBlankStringField(row, 'subject')
    if (!project || !SELECTOR.test(project)) {
      badRequest('project must be an exact project selector', { field: `${field}.project` })
    }
    if (!check || check.includes('/') || !SELECTOR.test(check)) {
      badRequest('check must be an exact check selector', { field: `${field}.check` })
    }
    if (!subject) badRequest('subject must be a non-blank string', { field: `${field}.subject` })
    return { project, check, subject }
  })
}

function parseWaiver(body: Record<string, unknown>) {
  const reason = requireTrimmedStringField(body, 'reason')
  const days = body['reviewAfterDays']
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 0 || days > MAX_REVIEW_DAYS) {
    badRequest(`reviewAfterDays must be an integer from 0 to ${MAX_REVIEW_DAYS}`, {
      field: 'reviewAfterDays',
    })
  }
  return { reason, review_after_days: days }
}

function write(operation: 'fitkit.request' | 'fitkit.waive'): RouteHandler {
  return async ({ request, url, deps, mobileDeviceId }) => {
    if (url.searchParams.size > 0) badRequest('query parameters are not supported')
    const body = requireRecord(await parseJsonBody(request))
    onlyFields(
      body,
      'findings',
      ...(operation === 'fitkit.waive' ? ['reason', 'reviewAfterDays'] : ['note'])
    )
    const fields =
      operation === 'fitkit.waive'
        ? parseWaiver(body)
        : { note: readOptionalTrimmedStringField(body, 'note') }
    const findings = parseFindings(body['findings'])
    let statuses: WriteStatus[] = []
    let code = 'owner_unavailable'
    try {
      // Only a paired phone may write, and Foundry records which one.
      if (deps.foundry && mobileDeviceId !== undefined) {
        statuses = await deps.foundry.write(operation, { ...fields, findings, by: mobileDeviceId })
      }
    } catch (error) {
      code = refusalCode(error)
    }
    return Response.json({
      results: findings.map((finding, index) => {
        const { status, code: refused } = statuses[index] ?? { status: 'failed', code }
        return { ...finding, status, code: refused }
      }),
    })
  }
}

export const handleMeasurementsDispatch = write('fitkit.request')
export const handleMeasurementsWaive = write('fitkit.waive')
