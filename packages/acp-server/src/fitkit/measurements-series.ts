import { type Selection, count, exactKey, instant } from './measurements-values.js'
import { type OwnerRow, isRow, number, string } from './owner.js'
import type { ResidentSnapshot } from './snapshot.js'

function runsFrom(value: unknown) {
  if (!Array.isArray(value)) return []
  const runs = value.flatMap((entry) => {
    if (!Array.isArray(entry)) return []
    const at = instant(entry[0])
    const ms = number(entry[1])
    if (at === null || ms === undefined || ms < 0) return []
    const load = isRow(entry[2]) ? entry[2]['load1'] : null
    const load1 = number(typeof load === 'string' && load.trim() !== '' ? Number(load) : load)
    return [{ at, ms, load1: load1 ?? null }]
  })
  return runs.sort((left, right) => left.at.localeCompare(right.at))
}

function headsFrom(window: OwnerRow) {
  const heads = window['heads']
  const flakes = window['flaky']
  if (!Array.isArray(heads) || !Array.isArray(flakes)) return []
  const identity = (entry: unknown) => (isRow(entry) ? string(entry['sha']) : undefined)
  const identities = new Set(heads.map(identity))
  const shas = new Set(flakes.map(identity))
  if (
    identities.has(undefined) ||
    shas.has(undefined) ||
    [...shas].some((sha) => !identities.has(sha))
  )
    return []
  return heads.flatMap((entry) => {
    const head = identity(entry)
    return head && isRow(entry)
      ? [
          {
            head,
            at: instant(entry['first_at']),
            flaky: shas.has(head),
            failedAt: instant(entry['failed_at']),
            passedAt: instant(entry['passed_at']),
          },
        ]
      : []
  })
}

function seriesFrom(project: string, window: OwnerRow) {
  const kind = window['series']
  const group = string(window['group'])
  if (
    !group ||
    (kind !== 'recipe-duration' && kind !== 'hook-duration' && kind !== 'verify-flake')
  ) {
    return []
  }
  const threshold = number(window['threshold']) ?? null
  return [
    {
      project,
      kind,
      group,
      recipe: string(window['by_recipe']) ?? null,
      node: string(window['by_node']) ?? null,
      hook: string(window['by_hook']) ?? null,
      hookClass: string(window['by_class']) ?? null,
      n: count(window['n']),
      p50Ms: number(window['p50']) ?? null,
      p90Ms: number(window['p90']) ?? null,
      maxMs: number(window['max']) ?? null,
      observedAt: instant(window['last_at']),
      budgetMs: kind === 'verify-flake' ? null : threshold,
      flakeThreshold: kind === 'verify-flake' ? count(threshold) : null,
      runs: runsFrom(window['runs']),
      heads: kind === 'verify-flake' ? headsFrom(window) : [],
    },
  ]
}

export type Series = ReturnType<typeof seriesFrom>[number]

export function measuredSeries(residents: readonly ResidentSnapshot[]): Series[] {
  const groups = new Map<string, Series>()
  for (const { project, reading } of residents) {
    for (const window of reading?.windows ?? []) {
      for (const item of seriesFrom(project, window)) {
        const key = exactKey(item.project, item.kind, item.group)
        const old = groups.get(key)
        if (!old || (item.observedAt ?? '') > (old.observedAt ?? '')) groups.set(key, item)
      }
    }
  }
  return [...groups.values()]
}

export function selectedSeries(series: readonly Series[], selection: Selection): Series[] {
  if (selection.check === undefined) return [...series]
  if (selection.check !== 'hook-duration')
    return series.filter((item) => item.kind === selection.check)
  const hooks = new Set(
    series.flatMap((item) =>
      item.kind === 'hook-duration' && item.hook ? [exactKey(item.project, item.hook)] : []
    )
  )
  return series.filter(
    (item) =>
      item.kind === 'hook-duration' ||
      (item.kind === 'verify-flake' &&
        item.hook !== null &&
        hooks.has(exactKey(item.project, item.hook)))
  )
}

export function requestTiming(residents: readonly ResidentSnapshot[], selection: Selection) {
  if (selection.check !== undefined && selection.check !== 'request-timing') return []
  return residents.flatMap(({ project, reading }) => {
    const check = reading?.checks.find((row) => row['check'] === 'request-timing')
    const probes = check?.['probes']
    const windows = isRow(probes) ? probes['windows'] : undefined
    if (!isRow(windows)) return []
    return Object.entries(windows).flatMap(([route, row]) =>
      isRow(row)
        ? [
            {
              project,
              route,
              n: count(row['n']),
              p50Ms: number(row['p50']) ?? null,
              p95Ms: number(row['p95']) ?? null,
              maxMs: number(row['max']) ?? null,
              thresholdMs: number(row['threshold']) ?? null,
            },
          ]
        : []
    )
  })
}

function factCount(value: unknown): number | null {
  return count(typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value)
}

function upkeepPasses(facts: unknown) {
  if (!Array.isArray(facts)) return []
  return facts
    .flatMap((fact) => {
      if (!Array.isArray(fact)) return []
      const at = instant(fact[0])
      if (at === null) return []
      const attrs = isRow(fact[1]) ? fact[1] : {}
      const outcome = attrs['outcome']
      return [
        {
          at,
          outcome:
            outcome === 'clean' || outcome === 'changed' || outcome === 'blocked' ? outcome : null,
          features: factCount(attrs['features']),
          driven: factCount(attrs['driven']),
          head: string(attrs['head']) ?? null,
          task: string(attrs['task']) ?? null,
        },
      ]
    })
    .slice(0, 20)
}

export function verifyUpkeep(residents: readonly ResidentSnapshot[]) {
  return residents.map(({ project, readAt, stale, reading }) => {
    const window = reading?.windows.find(
      (row) => row['series'] === 'verify-upkeep' && row['group'] === 'verify-upkeep'
    )
    const passes = upkeepPasses(window?.['facts'])
    return {
      project,
      readAt,
      stale,
      state: passes.length > 0 ? 'available' : 'unavailable',
      passes,
    }
  })
}
