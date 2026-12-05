import { posix } from 'node:path'
import { count } from './measurements-values.js'
import { type OwnerRow, isRow } from './owner.js'

export const STRICT_CONFIG_CHECK = 'typecheck-strict'
const sampleLimit = 100
const stacks = ['typescript', 'javascript', 'python'] as const
const outcomes = ['read', 'missing', 'parse_error', 'package_unresolved', 'cycle'] as const
const settingStatuses = ['known', 'absent', 'unknown'] as const
const pyrightModes = ['off', 'basic', 'standard', 'strict'] as const
const strictFlags = [
  'alwaysStrict',
  'noImplicitAny',
  'noImplicitThis',
  'strictBindCallApply',
  'strictFunctionTypes',
  'strictNullChecks',
  'strictPropertyInitialization',
  'useUnknownInCatchVariables',
] as const
const strictTriggerCodes = [
  'strict_false',
  'strict_absent',
  'strict_boolean_not_declared',
  'mypy_strict_false',
] as const
const localReference = /^(?:@[\p{L}\p{N}_.-]+\/)?[\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)*$/u

function oneOf<const T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return allowed.find((item) => item === value) ?? null
}

function boolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

function repoPath(value: unknown): string | null {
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

function baseReference(value: unknown): string | null {
  // These are declared references, so "../" can be relative to a nested config.
  return typeof value === 'string' && value.length <= 1024 && localReference.test(value)
    ? value
    : null
}

function link(value: unknown) {
  if (!isRow(value)) return null
  const outcome = oneOf(value['outcome'], outcomes)
  if (outcome === null) return null
  return {
    parentPath: repoPath(value['parent_path']),
    resolvedPath: repoPath(value['resolved_path']),
    base: baseReference(value['base']),
    outcome,
  }
}

function setting(value: unknown) {
  if (!isRow(value)) return null
  const status = oneOf(value['status'], settingStatuses)
  if (status === null) return null
  const flag = boolean(value['value'])
  if (status === 'known' && flag === null) return null
  return {
    status,
    value: status === 'known' ? flag : null,
    sourcePath: repoPath(value['source_path']),
  }
}

function flags(value: unknown) {
  if (!isRow(value)) return null
  const entries = strictFlags.flatMap((key) => {
    const projected = setting(value[key])
    return projected === null ? [] : [[key, projected] as const]
  })
  return entries.length > 0 || Object.keys(value).length === 0 ? Object.fromEntries(entries) : null
}

function trigger(value: unknown) {
  if (!isRow(value)) return null
  const sourcePath = repoPath(value['source_path'])
  const code = value['code']
  const key = value['setting']
  if (code === 'pyright_mode_not_strict' && key === 'typeCheckingMode') {
    return { code, setting: key, value: oneOf(value['value'], pyrightModes), sourcePath }
  }
  if (code === 'strict_family_flag_false') {
    const flag = oneOf(key, strictFlags)
    return flag === null
      ? null
      : { code, setting: flag, value: boolean(value['value']), sourcePath }
  }
  const strictCode = oneOf(code, strictTriggerCodes)
  return strictCode !== null && key === 'strict'
    ? { code: strictCode, setting: key, value: boolean(value['value']), sourcePath }
    : null
}

function pythonSetting(value: unknown, configPath: string) {
  if (!isRow(value) || value['config_path'] !== configPath) return null
  const checker = value['checker']
  const section = value['section']
  const key = value['key']
  if (checker === 'mypy' && key === 'strict' && (section === 'mypy' || section === 'tool.mypy')) {
    return { checker, configPath, section, key, value: boolean(value['value']) }
  }
  if (
    checker === 'pyright' &&
    key === 'typeCheckingMode' &&
    (section === 'root' || section === 'tool.pyright')
  ) {
    return { checker, configPath, section, key, value: oneOf(value['value'], pyrightModes) }
  }
  return null
}

function ordered<T>(
  value: unknown,
  project: (item: unknown) => T | null,
  limit = Number.POSITIVE_INFINITY
) {
  if (!Array.isArray(value)) return { items: null, truncated: null }
  const items: T[] = []
  for (const raw of value) {
    const item = project(raw)
    if (item === null) continue
    if (items.length === limit) return { items, truncated: true }
    items.push(item)
  }
  return value.length === 0 || items.length > 0
    ? { items, truncated: false }
    : { items: null, truncated: null }
}

function resolution(value: unknown) {
  if (!isRow(value)) return null
  const links = ordered(value['links'], link, sampleLimit)
  return {
    complete: boolean(value['complete']),
    links: links.items,
    linksTruncated: links.truncated,
  }
}

export function strictConfigEvidence(detail: OwnerRow, subject: string) {
  const stack = oneOf(detail['stack'], stacks)
  const configPath = repoPath(detail['config_path'])
  if (stack === null || configPath === null || subject !== `strict-off:${configPath}`) return null
  const triggers = ordered(detail['policy_triggers'], trigger, sampleLimit)
  return {
    stack,
    configPath,
    resolution: resolution(detail['resolution']),
    hasCompilerOptions: boolean(detail['has_compiler_options']),
    referencesOnly: boolean(detail['references_only']),
    effectiveStrict: setting(detail['effective_strict']),
    effectiveFlags: flags(detail['effective_flags']),
    policyTriggers: triggers.items,
    policyTriggersTruncated: triggers.truncated,
    pythonSettings: ordered(detail['python_settings'], (item) => pythonSetting(item, configPath))
      .items,
  }
}

export function strictConfigCoverage(check: OwnerRow) {
  const probes = isRow(check['probes']) ? check['probes'] : {}
  const sample = probes['unresolved_configs']
  const entries = isRow(sample) ? Object.entries(sample).slice(0, sampleLimit) : null
  const configs = entries?.flatMap(([path, value]) => {
    const configPath = repoPath(path)
    return configPath === null
      ? []
      : [{ configPath, reasons: ordered(value, link, sampleLimit).items }]
  })
  return {
    unresolvedCount: count(probes['unresolved']),
    unresolvedConfigs: configs && (entries?.length === 0 || configs.length > 0) ? configs : null,
  }
}
