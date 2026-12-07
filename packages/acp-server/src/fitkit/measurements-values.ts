import { posix } from 'node:path'
import { number, string } from './owner.js'

export const MEASUREMENTS_ZONE = 'America/Chicago'
export const HISTORY_DAYS = 70
export const DAILY_FLOW_DAYS = 14
export const FITKIT_PROJECT_SELECTOR =
  /^[a-zA-Z0-9][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_.-]*)*$/
const DAY_MS = 86_400_000

export type Coverage = {
  state: 'complete' | 'partial' | 'unavailable'
  asOf: string | null
  reason: string | null
}

export type Selection = { check?: string; project?: string }

export function inSelection(selection: Selection, row: { project: string; check: string }) {
  return (
    (selection.project === undefined || selection.project === row.project) &&
    (selection.check === undefined || selection.check === row.check)
  )
}

export function exactKey(...selectors: string[]) {
  return JSON.stringify(selectors)
}

export function count(value: unknown): number | null {
  const integer = number(value)
  return integer !== undefined && Number.isSafeInteger(integer) && integer >= 0 ? integer : null
}

export function repoPath(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.startsWith('/') ||
    /^[a-z][a-z\d+.-]*:/i.test(value) ||
    /[\\\p{Cc}]/u.test(value)
  )
    return null
  const normalized = posix.normalize(value).replace(/\/$/, '')
  return normalized === '.' || normalized === '..' || normalized.startsWith('../') ? null : value
}

export function instant(value: unknown): string | null {
  const raw = string(value)
  const match = raw?.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.(\d+))?(?:Z|[+-]\d{2}:\d{2})$/)
  if (!raw || !match) return null
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) return null
  const utc = new Date(ms).toISOString()
  return `${utc.slice(0, 20)}${(match[1] ?? '').padEnd(9, '0').slice(0, 9)}Z`
}

export function nowInstant(): string {
  return new Date().toISOString().replace('Z', '000000Z')
}

const centralDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: MEASUREMENTS_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

export function calendarDate(at: string): string {
  return centralDate.format(new Date(at))
}

const localDay = /^\d{4}-\d{2}-\d{2}$/

export function calendarDay(value: unknown): string | null {
  return typeof value === 'string' &&
    localDay.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().startsWith(value)
    ? value
    : null
}

export function calendarDays(asOf: string, length: number): string[] {
  // Shift the Central calendar label using UTC date arithmetic. Local days can
  // be 23 or 25 hours long, so shifting the observation instant would skip days.
  const end = Date.parse(calendarDate(asOf))
  return Array.from({ length }, (_, offset) =>
    new Date(end - (length - offset - 1) * DAY_MS).toISOString().slice(0, 10)
  )
}

export function rollingCutoff(asOf: string, days: number): string {
  return new Date(Date.parse(asOf) - days * DAY_MS).toISOString().replace('Z', '000000Z')
}
