import { WidgetValidationError } from './mobile-widget-content.js'

export type MobileWidgetTarget = {
  scopeRef?: string | undefined
  sessionRef?: string | undefined
  command?: string | undefined
  params?: Record<string, unknown> | undefined
}

export function normalizeSessionRefString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  return trimmed.includes('/lane:') ? trimmed : `${trimmed}/lane:main`
}

export function stripLaneFromRef(raw: string): { scopeRef: string; laneRef: string } {
  const trimmed = raw.trim()
  const idx = trimmed.indexOf('/lane:')
  if (idx === -1) return { scopeRef: trimmed, laneRef: 'main' }
  const scopeRef = trimmed.slice(0, idx)
  const laneRef = trimmed.slice(idx + '/lane:'.length).trim() || 'main'
  return { scopeRef, laneRef }
}

export function resolveTargetSessionRef(
  target: MobileWidgetTarget | null,
  seatScopeRef: string | null
): string | null {
  if (target !== null) {
    const direct =
      normalizeSessionRefString(target.sessionRef) ??
      normalizeSessionRefString(target.scopeRef) ??
      (target.params !== undefined
        ? (normalizeSessionRefString(target.params['sessionRef']) ??
          normalizeSessionRefString(target.params['scopeRef']))
        : null)
    if (direct !== null) return direct
  }
  return normalizeSessionRefString(seatScopeRef)
}

export function normalizeWidgetTarget(value: unknown): MobileWidgetTarget | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new WidgetValidationError(
      'invalid_target',
      'target must be null or {scopeRef?, sessionRef?, command?, params?}'
    )
  }
  const obj = value as Record<string, unknown>
  const out: MobileWidgetTarget = {}
  for (const key of ['scopeRef', 'sessionRef', 'command'] as const) {
    const field = obj[key]
    if (typeof field === 'string' && field.trim()) out[key] = field.trim()
  }
  const params = obj['params']
  if (params !== undefined) {
    if (params === null || typeof params !== 'object' || Array.isArray(params)) {
      throw new WidgetValidationError('invalid_target', 'target.params must be an object')
    }
    out.params = params as Record<string, unknown>
  }
  if (out.scopeRef === undefined && out.sessionRef === undefined && out.command === undefined) {
    throw new WidgetValidationError(
      'invalid_target',
      'target must include scopeRef, sessionRef, or command'
    )
  }
  return out
}

export function targetScope(target: MobileWidgetTarget | null): string | null {
  const ref = resolveTargetSessionRef(target, null)
  return explicitScope(ref)
}

export function explicitScope(ref: string | null): string | null {
  return ref ? stripLaneFromRef(ref).scopeRef : null
}
