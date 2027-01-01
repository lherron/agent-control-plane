import type { FleetFinding, FleetProject, Row } from './fleet.js'

const camel = (name: string) => name.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())

function camelKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelKeys)
  if (typeof value !== 'object' || value === null) return value ?? null
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [camel(key), camelKeys(item)])
  )
}

/** The named fields, in the phone's spelling. */
function pick(row: Row, ...fields: string[]): Row {
  return Object.fromEntries(fields.map((field) => [camel(field), camelKeys(row[field])]))
}

/** At most `limit` items, and whether that left any out. */
function first(name: string, value: unknown, limit: number): Row {
  const items = Array.isArray(value) ? value : null
  return {
    [name]: camelKeys(items?.slice(0, limit)),
    [`${name}Truncated`]: items && items.length > limit,
  }
}

const row = (value: unknown): Row =>
  typeof value === 'object' && value !== null ? (value as Row) : {}
const keys = (value: unknown) => (value ? Object.keys(row(value)).sort() : null)

/** One form for every time: the phone reads some only with fractional seconds. */
const instant = (value: unknown) =>
  typeof value === 'string' ? new Date(value).toISOString() : null

// What the phone shows for each check, by its own names. Undefined means the
// phone has nothing to show for that kind of subject.
const shapes: Record<string, (fields: Row, rule: unknown) => Row | undefined> = {
  'agent-docs-resolve': (f, rule) =>
    rule === 'link' ? pick(f, 'link_failure_reason', 'source_line') : undefined,
  'artifact-size': (f) => ({
    ...pick(f, 'size_bytes', 'files', 'oversized', 'owner'),
    contentKinds: keys(f['content']),
    largestFiles: first('files', f['largest_files'], 5)['files'],
    checkouts: first('items', f['checkouts'], 10)['items'],
  }),
  'client-caller': (f) => pick(f, 'unattributed', 'total'),
  'compiled-prompt-size': (f) => ({
    ...pick(f, 'agentId', 'projectId', 'harness', 'totalBytes', 'callerInputBytes'),
    ...first(
      'sections',
      Object.entries(row(f['sections']))
        .map(([name, bytes]) => ({ name, bytes: Number(bytes) }))
        .sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name)),
      12
    ),
  }),
  'docs-review': (f) => ({
    ...pick(f, 'last_activity_kind', 'elapsed_days'),
    lastActivityAt: instant(f['last_activity_at']),
  }),
  'escape-hatches': (f) =>
    pick(
      f,
      'by_file',
      'total_occurrences',
      'omitted_files',
      'omitted_occurrences',
      'observed_head',
      'growth_head'
    ),
  'launchd-jobs': (f, rule) =>
    String(rule).startsWith('log-path')
      ? pick(f, 'actual_log_paths', 'expected_log_paths')
      : undefined,
  'lockfile-ignored': (f) => pick(f, 'ignore_rule'),
  'log-format': (f) => pick(f, 'reason_codes', 'offending_fields', 'missing_fields'),
  'log-location': (f) => ({
    sizeBytes: f['size'] ?? null,
    lastModifiedAt: instant(f['modified_at']),
  }),
  'priming-budget': (f) => pick(f, 'agent', 'bytes', 'largest_file'),
  'project-probe': (f) => pick(f, 'summary', 'value', 'unit', 'level', 'owner', 'probe'),
  'request-log': (f) => ({
    incompleteCount: f['incomplete'] ?? null,
    firstEvent: row(f['first'])['event'] ?? null,
    firstAt: row(f['first'])['ts'] ?? null,
    missingFields: row(f['first'])['missing'] ?? null,
  }),
  'request-timing': (f) => ({
    ...pick(f, 'listener', 'n'),
    p50Ms: f['p50'] ?? null,
    p95Ms: f['p95'] ?? null,
    maxMs: f['max'] ?? null,
    thresholdMs: f['threshold'] ?? null,
    slowest: Array.isArray(f['slowest'])
      ? f['slowest'].slice(0, 3).map((sample) => ({ at: sample.ts, ms: sample.value }))
      : null,
  }),
  'scratch-hygiene': (f) => ({
    ...pick(f, 'path', 'size_bytes', 'files', 'age_hours', 'owner', 'total_bytes'),
    capGiB: f['cap_gib'] ?? null,
    task:
      typeof f['task'] === 'string'
        ? { id: f['task'], state: null, project: null }
        : camelKeys(f['task']),
    ...first('repos', f['repos'], 10),
    newestGuardAt: instant(f['newest_guard_at']),
    guardMissing: f['missing'] ?? null,
  }),
  'skill-lifecycle': (f) => ({
    windowDays: f['days'] ?? null,
    useCount: f['count'] ?? null,
    maintenanceReads: f['maintenance'] ?? null,
    lastUsedAt: f['last'] ?? null,
    ...pick(f, 'oldest_retained_at', 'coverage'),
  }),
  'skill-validity': (f, rule) =>
    rule === 'task-citation'
      ? { ...pick(f, 'path'), ...first('citations', f['citations'], 20) }
      : pick(f, 'reason_codes'),
  'test-weakening': (f) => ({
    ...pick(f, 'commit', 'signals', 'tests_before', 'tests_after', 'skips_before', 'skips_after'),
    ...pick(f, 'assertions_before', 'assertions_after'),
    ...first('testFiles', keys(f['files']), 12),
  }),
  'tracked-artifacts': (f) => pick(f, 'matched_patterns'),
  'typecheck-strict': (f) => ({
    ...pick(f, 'stack', 'config_path', 'has_compiler_options', 'references_only'),
    ...pick(f, 'effective_strict', 'effective_flags', 'python_settings'),
    resolution: f['resolution']
      ? {
          complete: row(f['resolution'])['complete'] ?? null,
          ...first('links', row(f['resolution'])['links'], 100),
        }
      : null,
    ...first('policyTriggers', f['policy_triggers'], 100),
  }),
  'verify-skill': (f, rule) =>
    rule === 'index' || rule === 'helper' || rule === 'gate' ? pick(f, 'reason_codes') : undefined,
}

export function measureEvidence(finding: FleetFinding, project: FleetProject | undefined) {
  const shape = shapes[finding.check]
  const fields = shape?.(finding.evidence.fields ?? {}, finding.subject_parts?.['rule'])
  if (fields === undefined) return undefined
  const known = Object.values(fields).some((value) => value !== null)
  return {
    state: known ? 'available' : 'unavailable',
    readAt: project?.measured_at ?? null,
    recordedAt: finding.evidence.recorded_at,
    stale: project?.stale ?? true,
    fields: known ? fields : null,
  }
}

/** The phone's typed subject needs the rule; a subject without one shows its label. */
export function subjectEvidence({ subject_parts: parts }: FleetFinding) {
  return parts?.['rule'] === undefined ? undefined : camelKeys(parts)
}

export function strictConfigCoverage(unresolved: {
  count: number | null
  configs: Record<string, Row[]> | null
}) {
  return {
    unresolvedCount: unresolved.count,
    unresolvedConfigs:
      unresolved.configs &&
      Object.entries(unresolved.configs)
        .slice(0, 100)
        .map(([configPath, reasons]) => ({
          configPath,
          reasons: first('items', reasons, 100)['items'],
        })),
  }
}
