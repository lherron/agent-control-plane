import {
  type Coverage,
  HISTORY_DAYS,
  MEASUREMENTS_ZONE,
  type Selection,
  calendarDate,
  calendarDays,
  count,
  exactKey,
  inSelection,
  instant,
} from './measurements-values.js'
import {
  type FitkitOwner,
  OwnerRefusal,
  type OwnerRow,
  type Resident,
  isRow,
  string,
} from './owner.js'

type Pair = { project: string; check: string }
type CoveredPair = Pair & { since: string }
type Counts = { open: number; opened: number; resolved: number }
type History = {
  asOf: string
  projects: Set<string>
  pairs: CoveredPair[]
  rows: Map<string, Counts>
}
type CurrentScope = {
  projects: readonly string[]
  registryStale: boolean
  pairs: readonly Pair[]
  today: number | null
}

const zero = { open: 0, opened: 0, resolved: 0 }
const unknown = { open: null, opened: null, resolved: null }
const localDay = /^\d{4}-\d{2}-\d{2}$/

function day(value: unknown): string | null {
  return typeof value === 'string' &&
    localDay.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().startsWith(value)
    ? value
    : null
}

function recordList(value: unknown): OwnerRow[] {
  if (!Array.isArray(value) || !value.every(isRow)) throw new OwnerRefusal('invalid_fitkit_history')
  return value
}

function historyFrom(reply: OwnerRow): History {
  const asOf = instant(reply['as_of'])
  const projectList = reply['projects']
  if (
    reply['zone'] !== MEASUREMENTS_ZONE ||
    !asOf ||
    !Array.isArray(projectList) ||
    !projectList.every((project) => string(project))
  )
    throw new OwnerRefusal('invalid_fitkit_history')

  const projects = new Set<string>(projectList)
  if (projects.size !== projectList.length) throw new OwnerRefusal('invalid_fitkit_history')
  const coverage = new Map<string, CoveredPair>()
  for (const item of recordList(reply['coverage'])) {
    const project = string(item['project'])
    const check = string(item['check'])
    const since = day(item['exact_since'])
    if (!project || !check || !since || !projects.has(project)) {
      throw new OwnerRefusal('invalid_fitkit_history')
    }
    const key = exactKey(project, check)
    if (coverage.has(key)) throw new OwnerRefusal('invalid_fitkit_history')
    coverage.set(key, { project, check, since })
  }

  const rows = new Map<string, Counts>()
  const days = new Set(calendarDays(asOf, HISTORY_DAYS))
  for (const item of recordList(reply['rows'])) {
    const stamp = day(item['day'])
    const project = string(item['project'])
    const check = string(item['check'])
    const open = count(item['open'])
    const opened = count(item['opened'])
    const resolved = count(item['resolved'])
    if (
      !project ||
      !check ||
      !stamp ||
      !days.has(stamp) ||
      open === null ||
      opened === null ||
      resolved === null
    )
      throw new OwnerRefusal('invalid_fitkit_history')
    const pair = coverage.get(exactKey(project, check))
    const key = exactKey(project, check, stamp)
    if (!pair || stamp < pair.since || rows.has(key))
      throw new OwnerRefusal('invalid_fitkit_history')
    rows.set(key, { open, opened, resolved })
  }
  return { asOf, projects, pairs: [...coverage.values()], rows }
}

export class MeasurementHistory {
  private history?: History
  private reason: string | null = 'history_pending'

  async refresh(owner: FitkitOwner, roots: readonly Resident[]): Promise<void> {
    for (const root of roots) {
      try {
        this.history = historyFrom(
          await owner.measurementHistory(root, HISTORY_DAYS, MEASUREMENTS_ZONE)
        )
        this.reason = null
        return
      } catch (error) {
        this.reason =
          error instanceof OwnerRefusal && error.code === 'unknown_operation'
            ? 'history_unsupported'
            : 'history_unavailable'
        if (this.reason === 'history_unsupported') return
      }
    }
    this.reason = 'history_unavailable'
  }

  read(selection: Selection, current: CurrentScope, asOf: string) {
    const owner = this.history
    const lastOwnerDay = owner && calendarDate(owner.asOf)
    const ownerDays = owner && new Set(calendarDays(owner.asOf, HISTORY_DAYS))
    const expected = new Set(current.projects)
    const ownerProjects =
      owner &&
      [...owner.projects].filter(
        (project) => selection.project === undefined || selection.project === project
      )
    const sameCohort =
      ownerProjects !== undefined &&
      ownerProjects.length === expected.size &&
      ownerProjects.every((project) => expected.has(project))
    const pairs = owner?.pairs.filter((pair) => inSelection(selection, pair)) ?? []
    const covered = new Set(pairs.map(({ project, check }) => exactKey(project, check)))
    const hasPairs = pairs.length > 0 || (sameCohort && expected.size === 0)
    const coversPairs =
      hasPairs && current.pairs.every(({ project, check }) => covered.has(exactKey(project, check)))
    // Retained registry membership can still identify the historical cohort.
    // Today's open count uses only a separately proven current observation.
    const matchesSelection = sameCohort && coversPairs
    const dates = calendarDays(asOf, HISTORY_DAYS)
    const today = dates.at(-1)
    const buckets = dates.map((date) => {
      if (
        !owner ||
        !matchesSelection ||
        !ownerDays?.has(date) ||
        (date === lastOwnerDay && date !== today) ||
        pairs.some((pair) => pair.since > date)
      ) {
        return unknown
      }
      return pairs.reduce((sum, { project, check }) => {
        const row = owner.rows.get(exactKey(project, check, date)) ?? zero
        return {
          open: sum.open + row.open,
          opened: sum.opened + row.opened,
          resolved: sum.resolved + row.resolved,
        }
      }, zero)
    })
    const fullyCovered = buckets.every((entry) => entry.open !== null)
    const coverage: Coverage = {
      state:
        owner === undefined
          ? 'unavailable'
          : fullyCovered && this.reason === null && !current.registryStale
            ? 'complete'
            : 'partial',
      asOf: owner?.asOf ?? null,
      reason:
        this.reason ??
        (!sameCohort || current.registryStale
          ? 'history_cohort_unconfirmed'
          : !fullyCovered
            ? 'history_coverage_incomplete'
            : null),
    }

    const dailyOpen = dates.map((date, i) => ({
      date,
      open:
        i === dates.length - 1 && current.today !== null
          ? current.today
          : (buckets[i]?.open ?? null),
    }))
    const dailyFlow = dates.slice(-14).map((date, i) => {
      const row = buckets[buckets.length - 14 + i]
      return { date, opened: row?.opened ?? null, resolved: row?.resolved ?? null }
    })
    const weeklyFlow = Array.from({ length: HISTORY_DAYS / 7 }, (_, index) => {
      const entries = buckets.slice(index * 7, index * 7 + 7)
      const partial = entries.some((entry) => entry.opened === null || entry.resolved === null)
      const weekStart = dates[index * 7] as string
      return {
        weekStart,
        opened: partial ? null : entries.reduce((sum, entry) => sum + (entry.opened ?? 0), 0),
        resolved: partial ? null : entries.reduce((sum, entry) => sum + (entry.resolved ?? 0), 0),
        partial: partial || lastOwnerDay === dates[index * 7 + 6],
      }
    })
    return { coverage, dailyOpen, dailyFlow, weeklyFlow }
  }
}
