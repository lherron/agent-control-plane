import { type OwnerRow, isRow, string } from './owner.js'

function standardRef(row: OwnerRow) {
  const scope = string(row['scope'])
  const slug = string(row['slug'])
  const title = string(row['title'])
  const status = string(row['status'])
  return scope && slug && title && status ? { scope, slug, title, status } : undefined
}

export function standardsView(rows: readonly OwnerRow[] = []) {
  const standards = rows.flatMap((row) => {
    const body = row['body']
    if (!isRow(body)) return []
    const ref = standardRef({ ...row, title: body['title'] })
    const icon = string(row['icon'])
    const rule = string(body['rule'])
    if (!ref || !icon || !rule) return []
    return [{ ...ref, icon, area: string(row['area']), body: { rule, why: string(body['why']) } }]
  })
  // An empty catalog would suppress the phone's bundled standards.
  return standards.length ? { standards } : {}
}

function entries<T>(value: unknown, project: (row: OwnerRow) => T | undefined) {
  if (!Array.isArray(value)) return undefined
  return value
    .filter(isRow)
    .map(project)
    .filter((entry) => entry !== undefined)
}

function metric(row: OwnerRow) {
  const field = string(row['field'])
  const label = string(row['label'])
  const unit = string(row['unit'])
  return field && label && unit ? { field, label, unit } : undefined
}

function limit(row: OwnerRow) {
  const label = string(row['label'])
  const param = string(row['param'])
  const unit = string(row['unit'])
  const classes = row['classes']
  if (!label || !param || !unit || !Array.isArray(classes) || !classes.every(string))
    return undefined
  return {
    label,
    param,
    unit,
    classes,
    field: string(row['field']),
    field_unit: string(row['field_unit']),
    probe: string(row['probe']),
    probe_unit: string(row['probe_unit']),
  }
}

export function checkDisplay(row: OwnerRow) {
  return {
    icon: string(row['icon']),
    plain: string(row['plain']),
    explain: string(row['explain']),
    standards: entries(row['standards'], standardRef),
    metrics: entries(row['metrics'], metric),
    limits: entries(row['limits'], limit),
  }
}

type Severity = 'high' | 'normal' | 'low'

export function classSeverity(value: unknown): Severity | undefined {
  return value === 'high' || value === 'normal' || value === 'low' ? value : undefined
}

// Mirror MeasurementFindingClass.matches. Each placeholder consumes at least
// one character before searching for the next literal part.
function matches(subject: string, parts: string[]) {
  const first = parts[0] ?? ''
  if (parts.length === 1) return subject === first
  if (!subject.startsWith(first)) return false
  let offset = first.length
  for (const literal of parts.slice(1, -1)) {
    if (offset >= subject.length || !literal) return false
    const found = subject.indexOf(literal, offset + 1)
    if (found < 0) return false
    offset = found + literal.length
  }
  const last = parts.at(-1) ?? ''
  return subject.length > offset + last.length && subject.endsWith(last)
}

export function issueSeverity(
  classes: readonly { subject: string; severity: Severity | undefined }[] | undefined,
  items: readonly { check: string; subject: string; detail: { level: string | undefined } | null }[]
): Severity | undefined {
  if (!classes?.some((item) => item.severity)) return undefined
  const patterns = classes
    .map(({ subject, severity }) => {
      const parts = subject.split(/<[^>]*>/)
      return { parts, severity, length: parts.join('').length }
    })
    .sort((a, b) => b.length - a.length)
  let highest: Severity = 'low'
  for (const item of items) {
    const severity =
      item.check === 'project-probe'
        ? item.detail?.level === 'red'
          ? 'high'
          : 'normal'
        : (patterns.find(({ parts }) => matches(item.subject, parts))?.severity ?? 'normal')
    if (severity === 'high') return 'high'
    if (severity === 'normal') highest = 'normal'
  }
  return highest
}
