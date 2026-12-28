import {
  type Coverage,
  DAILY_FLOW_DAYS,
  HISTORY_DAYS,
  MEASUREMENTS_ZONE,
  type Selection,
  calendarDate,
  calendarDay,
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
type Activity = Pair & {
  ledgerSeq: number
  at: string
  subject: string
  event: 'opened' | 'reopened' | 'resolved'
}
type History = {
  asOf: string
  projects: Set<string>
  pairs: CoveredPair[]
  rows: Map<string, Counts>
  activity?: Map<string, Activity[]> | undefined
}
type CurrentScope = {
  projects: readonly string[]
  registryStale: boolean
  pairs: readonly Pair[]
  today: number | null
}

const zero = { open: 0, opened: 0, resolved: 0 }
const unknown = { open: null, opened: null, resolved: null }

function recordList(value: unknown): OwnerRow[] {
  if (!Array.isArray(value) || !value.every(isRow)) throw new OwnerRefusal('invalid_fitkit_history')
  return value
}

function activityFrom(
  value: unknown,
  days: readonly string[],
  coverage: ReadonlyMap<string, CoveredPair>,
  counts: ReadonlyMap<string, Counts>,
  asOf: string
): Map<string, Activity[]> | undefined {
  if (!Array.isArray(value)) return undefined
  const window = new Set(days)
  const activity = new Map<string, Activity[]>()
  const tallies = new Map<string, { opened: number; resolved: number }>()
  let previousSeq = 0
  for (const row of value) {
    if (!isRow(row)) return undefined
    const { seq, event } = row
    const date = calendarDay(row['day'])
    const at = instant(row['at'])
    const project = string(row['project'])
    const check = string(row['check'])
    const subject = string(row['subject'])
    if (
      typeof seq !== 'number' ||
      !Number.isSafeInteger(seq) ||
      seq <= previousSeq ||
      (event !== 'opened' && event !== 'reopened' && event !== 'resolved') ||
      !date ||
      !window.has(date) ||
      !at ||
      at > asOf ||
      calendarDate(at) !== date ||
      !project ||
      !check ||
      !subject
    )
      return undefined
    const pair = coverage.get(exactKey(project, check))
    if (!pair || date < pair.since) return undefined

    previousSeq = seq
    const key = exactKey(project, check, date)
    const expected = counts.get(key)
    if (!expected) return undefined
    const tally = tallies.get(key) ?? { opened: 0, resolved: 0 }
    const field = event === 'resolved' ? 'resolved' : 'opened'
    if (++tally[field] > expected[field]) return undefined
    tallies.set(key, tally)
    const entries = activity.get(date) ?? []
    entries.push({ ledgerSeq: seq, at, project, check, subject, event })
    activity.set(date, entries)
  }

  // Check every pair/day independently, including aggregate rows for which
  // the projection supplied no transitions at all.
  for (const { project, check } of coverage.values()) {
    for (const date of days) {
      const key = exactKey(project, check, date)
      const expected = counts.get(key) ?? zero
      const actual = tallies.get(key) ?? zero
      if (expected.opened !== actual.opened || expected.resolved !== actual.resolved)
        return undefined
    }
  }
  for (const entries of activity.values()) {
    entries.sort(
      (left, right) => right.at.localeCompare(left.at) || right.ledgerSeq - left.ledgerSeq
    )
  }
  return activity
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
    const since = calendarDay(item['exact_since'])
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
    const stamp = calendarDay(item['day'])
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
  const activity = activityFrom(
    reply['activity'],
    [...days].slice(-DAILY_FLOW_DAYS),
    coverage,
    rows,
    asOf
  )
  return { asOf, projects, pairs: [...coverage.values()], rows, activity }
}

export class MeasurementHistory {
  private history?: History
  private reason: string | null = 'history_pending'

  async refresh(owner: FitkitOwner, roots: readonly Resident[]): Promise<void> {
    for (const root of roots) {
      try {
        this.history = historyFrom(
          await owner.measurementHistory(root, HISTORY_DAYS, MEASUREMENTS_ZONE, DAILY_FLOW_DAYS)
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
        (date === lastOwnerDay && date !== today)
      ) {
        return unknown
      }
      // Each check counts from the day its record starts, so a new one leaves earlier days intact.
      const recorded = pairs.filter((pair) => pair.since <= date)
      if (pairs.length > 0 && recorded.length === 0) return unknown
      return recorded.reduce((sum, { project, check }) => {
        const row = owner.rows.get(exactKey(project, check, date)) ?? zero
        return {
          open: sum.open + row.open,
          opened: sum.opened + row.opened,
          resolved: sum.resolved + row.resolved,
        }
      }, zero)
    })
    const fullyCovered =
      buckets.every((entry) => entry.open !== null) &&
      pairs.every((pair) => pair.since <= (dates[0] as string))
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
    const dailyFlow = dates.slice(-DAILY_FLOW_DAYS).map((date, i) => {
      const row = buckets[buckets.length - DAILY_FLOW_DAYS + i]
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
    const freshnessReason =
      this.reason ?? (current.registryStale ? 'history_cohort_unconfirmed' : null)
    const activity = (date: string) => {
      const flow = dailyFlow.find((entry) => entry.date === date)
      if (!flow) return undefined
      if (!owner?.activity) {
        return {
          date,
          opened: null,
          resolved: null,
          rows: [],
          dayCoverage: {
            state: 'unavailable',
            reason: owner ? 'history_activity_unavailable' : coverage.reason,
          },
        }
      }
      if (flow.opened === null || flow.resolved === null) {
        return {
          ...flow,
          rows: [],
          dayCoverage: { state: 'partial', reason: coverage.reason },
        }
      }
      return {
        ...flow,
        rows: (owner.activity.get(date) ?? []).filter((row) => inSelection(selection, row)),
        dayCoverage: {
          state: freshnessReason === null ? 'complete' : 'partial',
          reason: freshnessReason,
        },
      }
    }
    return { coverage, dailyOpen, dailyFlow, weeklyFlow, activity }
  }
}
