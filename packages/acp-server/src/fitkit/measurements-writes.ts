import { badRequest } from '../http.js'
import {
  parseJsonBody,
  readNonBlankStringField,
  readOptionalTrimmedStringField,
  requireRecord,
  requireTrimmedStringField,
} from '../parsers/body.js'
import type { RouteHandler } from '../routing/route-context.js'
import { FITKIT_PROJECT_SELECTOR, exactKey } from './measurements-values.js'
import {
  type MeasurementStatus,
  type MeasurementWrite,
  OwnerRefusal,
  type Resident,
  ownerErrorCode,
} from './owner.js'

type FindingKey = { project: string; check: string; subject: string }
type WriteResult = FindingKey & ({ status: MeasurementStatus } | { status: 'failed'; code: string })
type WriteGroup = {
  project: string
  check: string
  inputs: Array<{ finding: FindingKey; index: number }>
}

const REFRESH_WAIT_MS = 2_000
const MAX_REVIEW_DAYS = 365

function rejectExtraFields(row: Record<string, unknown>, fields: readonly string[]): void {
  const unexpected = Object.keys(row).find((field) => !fields.includes(field))
  if (unexpected !== undefined) badRequest('unexpected field', { field: unexpected })
}

function groupFindings(input: unknown): WriteGroup[] {
  if (!Array.isArray(input) || input.length === 0) {
    badRequest('findings must be a non-empty array', { field: 'findings' })
  }
  const groups = new Map<string, WriteGroup>()
  input.forEach((value: unknown, index) => {
    const field = `findings[${index}]`
    const row = requireRecord(value, field)
    rejectExtraFields(row, ['project', 'check', 'subject'])
    const project = readNonBlankStringField(row, 'project')
    const check = readNonBlankStringField(row, 'check')
    const subject = readNonBlankStringField(row, 'subject')
    if (!project || !FITKIT_PROJECT_SELECTOR.test(project)) {
      badRequest('project must be an exact project selector', { field: `${field}.project` })
    }
    if (!check || check.includes('/') || !FITKIT_PROJECT_SELECTOR.test(check)) {
      badRequest('check must be an exact check selector', { field: `${field}.check` })
    }
    if (!subject) badRequest('subject must be a non-blank string', { field: `${field}.subject` })

    const key = exactKey(project, check)
    const group = groups.get(key) ?? { project, check, inputs: [] }
    group.inputs.push({ finding: { project, check, subject }, index })
    groups.set(key, group)
  })
  return [...groups.values()]
}

function parseWrite(
  kind: MeasurementWrite['kind'],
  body: Record<string, unknown>
): MeasurementWrite {
  if (kind === 'dispatch') {
    rejectExtraFields(body, ['findings', 'note'])
    return { kind, note: readOptionalTrimmedStringField(body, 'note') }
  }
  rejectExtraFields(body, ['findings', 'reason', 'reviewAfterDays'])
  const reason = requireTrimmedStringField(body, 'reason')
  const days = body['reviewAfterDays']
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 0 || days > MAX_REVIEW_DAYS) {
    badRequest(`reviewAfterDays must be an integer from 0 to ${MAX_REVIEW_DAYS}`, {
      field: 'reviewAfterDays',
    })
  }
  return { kind, reason, reviewAfterDays: days }
}

async function waitForRefresh(refresh: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      refresh.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, REFRESH_WAIT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function handleWrite(kind: MeasurementWrite['kind']): RouteHandler {
  return async ({ request, url, deps, mobileDeviceId }) => {
    if (url.searchParams.size > 0) badRequest('query parameters are not supported')
    const body = requireRecord(await parseJsonBody(request))
    const write = parseWrite(kind, body)
    const groups = groupFindings(body['findings'])
    const service = deps.fitkit
    const results: WriteResult[] = []
    const touched = new Map<string, Resident>()
    let residents: Map<string, Resident> | undefined
    let registryError = 'owner_unavailable'
    try {
      if (service) {
        residents = new Map((await service.enrolledResidents()).map((root) => [root.project, root]))
      }
    } catch (error) {
      registryError = ownerErrorCode(error)
    }

    await Promise.all(
      groups.map(async ({ project, check, inputs }) => {
        try {
          if (service === undefined || residents === undefined)
            throw new OwnerRefusal(registryError)
          const root = residents.get(project)
          if (root === undefined) throw new OwnerRefusal('fitkit_project_not_found')
          if (mobileDeviceId === undefined) throw new OwnerRefusal('owner_unavailable')
          touched.set(project, root)
          const subjects = [...new Set(inputs.map(({ finding }) => finding.subject))]
          const outcomes = await service.writeMeasurements(
            root,
            check,
            subjects,
            write,
            mobileDeviceId
          )
          for (const { finding, index } of inputs) {
            const status = outcomes.get(finding.subject)
            results[index] =
              status === undefined
                ? { ...finding, status: 'failed', code: 'invalid_owner_reply' }
                : { ...finding, status }
          }
        } catch (error) {
          const code = ownerErrorCode(error)
          for (const { finding, index } of inputs) {
            results[index] = { ...finding, status: 'failed', code }
          }
        }
      })
    )
    if (service) await waitForRefresh(service.refreshAfterWrite([...touched.values()]))
    return Response.json({ results })
  }
}

export const handleMeasurementsDispatch = handleWrite('dispatch')
export const handleMeasurementsWaive = handleWrite('waive')
