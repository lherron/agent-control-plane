import { STRICT_CONFIG_CHECK, strictConfigEvidence } from './measurements-strict-config.js'
import { calendarDay, count, instant, repoPath } from './measurements-values.js'
import { type OwnerRow, isRow, number, string } from './owner.js'
import type { ResidentSnapshot } from './snapshot.js'

const object = (value: unknown): OwnerRow => (isRow(value) ? value : {})
const display = (value: unknown) => string(value) ?? null
const boolean = (value: unknown) => (typeof value === 'boolean' ? value : null)

function nonnegative(value: unknown): number | null {
  const numeric = number(value)
  return numeric !== undefined && numeric >= 0 ? numeric : null
}

function unixSeconds(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return null
  const date = new Date(value * 1000)
  return Number.isFinite(date.getTime()) ? instant(date.toISOString()) : null
}

function docsReviewInstant(value: unknown): string | null {
  const raw = string(value)
  // Date.parse can roll an impossible date or 24:00 into the next day.
  if (!raw || !calendarDay(raw.slice(0, 10)) || raw.slice(11, 13) === '24') return null
  return instant(raw)
}

function oneOf<const T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return allowed.find((item) => item === value) ?? null
}

function observed<T extends Record<string, unknown>>(fields: T): T | null {
  return Object.values(fields).some((value) => value !== null) ? fields : null
}

function admitted<T, U>(entries: T[], parse: (entry: T) => U | null): U[] | null {
  const items = entries.flatMap((entry) => {
    const item = parse(entry)
    return item === null ? [] : [item]
  })
  return entries.length === 0 || items.length > 0 ? items : null
}

function array<T>(value: unknown, parse: (entry: unknown) => T | null): T[] | null {
  return Array.isArray(value) ? admitted(value, parse) : null
}

function distinctText<T extends string>(value: unknown, parse: (entry: unknown) => T | null) {
  const items = array(value, parse)
  return items === null ? null : [...new Set(items)]
}

function displayText(value: unknown): string | null {
  return typeof value === 'string' &&
    value.length <= 4096 &&
    value.trim() &&
    !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
    ? value
    : null
}

function positiveLine(value: unknown): number | null {
  const line = count(value)
  return line === 0 ? null : line
}

function logPathText(value: unknown): string | null {
  const path = displayText(value)
  return path !== null && !/^(?:[a-z][a-z\d+.-]*:|\/\/)|:\/\//i.test(path.trimStart()) ? path : null
}

function logPaths(value: unknown) {
  const paths = object(value)
  return observed({
    stdout: logPathText(paths['stdout']),
    stderr: logPathText(paths['stderr']),
  })
}

function ignoreRule(value: unknown) {
  const rule = object(value)
  const pattern = displayText(rule['pattern'])
  const source = repoPath(displayText(rule['source']))
  if (pattern === null || source === null) return null
  const parts = source.split('/')
  if (
    parts.at(-1) !== '.gitignore' ||
    parts.some(
      (part) => part === '' || part === '.' || part === '..' || part.toLowerCase() === '.git'
    )
  )
    return null
  return { pattern, source, line: positiveLine(rule['line']) }
}

function reasonCodes(detail: OwnerRow, allowed: readonly string[]) {
  return distinctText(detail['reason_codes'], (entry) => oneOf(entry, allowed))
}

function entries<T>(value: unknown, parse: (entry: [string, unknown]) => T | null): T[] | null {
  return isRow(value) ? admitted(Object.entries(value), parse) : null
}

function truncated(values: readonly unknown[] | null, limit: number): boolean | null {
  return values === null ? null : values.length > limit
}

const signals = ['cases_lost', 'new_skips', 'assertions_lost'] as const
const missingFields = ['listener', 'route', 'op', 'client'] as const
const contentKinds = ['build-tree', 'binary', 'raw-dump'] as const

const frontmatterReasons = [
  'missing_frontmatter',
  'unclosed_frontmatter',
  'invalid_yaml',
  'frontmatter_not_mapping',
  'unresolved_skill',
  'missing_name',
  'non_string_name',
  'blank_name',
  'missing_description',
  'non_string_description',
  'blank_description',
]
const verifySkillReasons = {
  'index:': ['missing_index', 'missing_link_target', 'unlinked_feature'],
  'helper:': ['helper_not_executable', 'helper_undocumented'],
  'gate:': [
    'missing_justfile',
    'uninspectable_justfile',
    'missing_coverage_recipe',
    'missing_verify_recipe',
    'coverage_recipe_unreachable',
  ],
}
const logFormatReasons = ['malformed_json', 'non_object_record', 'invalid_fields', 'missing_fields']
const logFieldNames = ['component', 'event', 'level', 'ts'] as const
const linkFailureReasons = ['missing_target', 'missing_anchor', 'invalid_link_encoding'] as const

function escapeHatchEvidence(detail: OwnerRow) {
  const files = detail['by_file']
  const totalOccurrences = count(detail['total_occurrences'])
  const omittedFiles = count(detail['omitted_files'])
  const omittedOccurrences = count(detail['omitted_occurrences'])
  const observedHead = display(detail['observed_head'])
  if (
    !Array.isArray(files) ||
    files.length > 100 ||
    totalOccurrences === null ||
    omittedFiles === null ||
    omittedOccurrences === null ||
    !observedHead?.trim() ||
    omittedOccurrences < omittedFiles ||
    (omittedFiles === 0 && omittedOccurrences !== 0) ||
    (files.length === 0 && totalOccurrences !== 0)
  )
    return null

  const byFile: { path: string; count: number }[] = []
  const paths = new Set<string>()
  let listedOccurrences = 0
  for (const file of files) {
    if (!isRow(file)) return null
    const path = repoPath(file['path'])
    const occurrences = count(file['count'])
    // Owner file names are Git paths. Reject aliases of the same file.
    if (
      path === null ||
      path.split('/').some((part) => part === '' || part === '.' || part === '..') ||
      paths.has(path) ||
      occurrences === null
    )
      return null
    paths.add(path)
    byFile.push({ path, count: occurrences })
    listedOccurrences += occurrences
  }
  if (listedOccurrences !== totalOccurrences - omittedOccurrences) return null

  const growthHead = display(detail['growth_head'])
  return {
    byFile,
    totalOccurrences,
    omittedFiles,
    omittedOccurrences,
    observedHead,
    growthHead: growthHead?.trim() ? growthHead : null,
  }
}

const projections = {
  [STRICT_CONFIG_CHECK]: strictConfigEvidence,
  'escape-hatches': escapeHatchEvidence,

  'docs-review': (detail: OwnerRow) => {
    const lastActivityAt = docsReviewInstant(detail['last_activity_at'])
    if (lastActivityAt === null) return null
    return {
      lastActivityAt,
      lastActivityKind: oneOf(detail['last_activity_kind'], ['commit', 'review']),
      elapsedDays: count(detail['elapsed_days']),
    }
  },

  'skill-lifecycle': (detail: OwnerRow) => ({
    windowDays: count(detail['days']),
    useCount: count(detail['count']),
    maintenanceReads: count(detail['maintenance']),
    lastUsedAt: instant(detail['last']),
    oldestRetainedAt: instant(detail['oldest_retained_at']),
    coverage: display(detail['coverage']),
  }),

  'skill-validity': (detail: OwnerRow, subject: string) => {
    if (subject.startsWith('frontmatter:')) {
      return { reasonCodes: reasonCodes(detail, frontmatterReasons) }
    }
    if (!subject.startsWith('task-citation:')) return null
    const citations = array(detail['citations'], (entry) => {
      const citation = object(entry)
      const line = count(citation['line'])
      const task = display(citation['task'])
      return line === null || task === null ? null : { line, task }
    })
    return {
      path: display(detail['path']),
      citations: citations?.slice(0, 20) ?? null,
      citationsTruncated: truncated(citations, 20),
    }
  },

  'verify-skill': (detail: OwnerRow, subject: string) => {
    const variant = Object.entries(verifySkillReasons).find(([prefix]) =>
      subject.startsWith(prefix)
    )
    if (variant) return { reasonCodes: reasonCodes(detail, variant[1]) }
  },

  'log-format': (detail: OwnerRow, subject: string) => {
    if (subject.startsWith('ansi:')) {
      return {
        reasonCodes: reasonCodes(detail, ['ansi_escape']),
        offendingFields: null,
        missingFields: null,
      }
    }
    if (subject.startsWith('format:')) {
      return {
        reasonCodes: reasonCodes(detail, logFormatReasons),
        offendingFields: distinctText(detail['offending_fields'], (entry) =>
          oneOf(entry, logFieldNames)
        ),
        missingFields: distinctText(detail['missing_fields'], (entry) =>
          oneOf(entry, logFieldNames)
        ),
      }
    }
  },

  'launchd-jobs': (detail: OwnerRow, subject: string) => {
    if (subject.startsWith('log-path:') || subject.startsWith('log-path-installed:')) {
      return {
        actualLogPaths: logPaths(detail['actual_log_paths']),
        expectedLogPaths: logPaths(detail['expected_log_paths']),
      }
    }
  },

  'tracked-artifacts': (detail: OwnerRow, subject: string) => {
    if (subject.startsWith('tracked:')) {
      return { matchedPatterns: distinctText(detail['matched_patterns'], displayText) }
    }
  },

  'lockfile-ignored': (detail: OwnerRow, subject: string) => {
    if (subject.startsWith('ignored:')) return { ignoreRule: ignoreRule(detail['ignore_rule']) }
  },

  'agent-docs-resolve': (detail: OwnerRow, subject: string) => {
    if (subject.startsWith('link:')) {
      return {
        linkFailureReason: oneOf(detail['link_failure_reason'], linkFailureReasons),
        sourceLine: positiveLine(detail['source_line']),
      }
    }
  },

  'priming-budget': (detail: OwnerRow) => {
    const largest = object(detail['largest_file'])
    return {
      agent: display(detail['agent']),
      bytes: count(detail['bytes']),
      largestFile: observed({
        path: display(largest['path']),
        bytes: count(largest['bytes']),
        lines: count(largest['lines']),
      }),
    }
  },

  'compiled-prompt-size': (detail: OwnerRow) => {
    const sections = entries(detail['sections'], ([name, value]) => {
      const bytes = count(value)
      return name && bytes !== null ? { name, bytes } : null
    })
    sections?.sort((left, right) => right.bytes - left.bytes || left.name.localeCompare(right.name))
    return {
      agentId: display(detail['agentId']),
      projectId: display(detail['projectId']),
      harness: display(detail['harness']),
      totalBytes: count(detail['totalBytes']),
      callerInputBytes: count(detail['callerInputBytes']),
      sections: sections?.slice(0, 12) ?? null,
      sectionsTruncated: truncated(sections, 12),
    }
  },

  'test-weakening': (detail: OwnerRow) => {
    const files = entries(detail['files'], ([path]) => display(path))
    return {
      commit: display(detail['commit']),
      signals: array(detail['signals'], (entry) => oneOf(entry, signals)),
      testsBefore: count(detail['tests_before']),
      testsAfter: count(detail['tests_after']),
      skipsBefore: count(detail['skips_before']),
      skipsAfter: count(detail['skips_after']),
      assertionsBefore: count(detail['assertions_before']),
      assertionsAfter: count(detail['assertions_after']),
      testFiles: files?.sort().slice(0, 12) ?? null,
      testFilesTruncated: truncated(files, 12),
    }
  },

  'request-timing': (detail: OwnerRow) => {
    const slowest = array(detail['slowest'], (entry) => {
      const sample = object(entry)
      const at = instant(sample['ts'])
      const ms = nonnegative(sample['value'])
      return at === null || ms === null ? null : { at, ms }
    })
    return {
      listener: display(detail['listener']),
      n: count(detail['n']),
      p50Ms: nonnegative(detail['p50']),
      p95Ms: nonnegative(detail['p95']),
      maxMs: nonnegative(detail['max']),
      thresholdMs: nonnegative(detail['threshold']),
      slowest: slowest?.slice(0, 3) ?? null,
    }
  },

  'request-log': (detail: OwnerRow) => {
    const first = object(detail['first'])
    return {
      incompleteCount: count(detail['incomplete']),
      firstEvent: oneOf(first['event'], ['http.request', 'rpc.request']),
      firstAt: instant(first['ts']),
      missingFields: array(first['missing'], (entry) => oneOf(entry, missingFields)),
    }
  },

  'client-caller': (detail: OwnerRow) => ({
    unattributed: count(detail['unattributed']),
    total: count(detail['total']),
  }),

  'log-location': (detail: OwnerRow) => ({
    sizeBytes: count(detail['size']),
    lastModifiedAt: unixSeconds(detail['mtime']),
  }),

  'scratch-hygiene': (detail: OwnerRow) => {
    const task = object(detail['task'])
    const repos = array(detail['repos'], (entry) => {
      const repo = object(entry)
      const path = display(repo['path'])
      const unpushed = count(repo['unpushed'])
      return path === null || unpushed === null ? null : { path, unpushed }
    })
    return {
      path: display(detail['path']),
      sizeBytes: count(detail['size_bytes']),
      files: count(detail['files']),
      ageHours: nonnegative(detail['age_hours']),
      owner: display(detail['owner']),
      totalBytes: count(detail['total_bytes']),
      capGiB: count(detail['cap_gib']),
      task: observed({
        id: display(detail['task']) ?? display(task['id']),
        state: display(task['state']),
        project: display(task['project']),
      }),
      repos: repos?.slice(0, 10) ?? null,
      reposTruncated: truncated(repos, 10),
      newestGuardAt: unixSeconds(detail['newest_at']),
      guardMissing: boolean(detail['missing']),
    }
  },

  'artifact-size': (detail: OwnerRow) => {
    const largestFiles = array(detail['largest_files'], (entry) => {
      const file = object(entry)
      const path = display(file['path'])
      const bytes = count(file['bytes'])
      return path === null || bytes === null ? null : { path, bytes }
    })
    const checkouts = array(detail['checkouts'], (entry) => {
      const checkout = object(entry)
      const path = checkout['path']
      const kind = oneOf(checkout['kind'], ['clone', 'worktree'])
      return typeof path !== 'string' || kind === null ? null : { path, kind }
    })
    return {
      sizeBytes: count(detail['size_bytes']),
      files: count(detail['files']),
      oversized: boolean(detail['oversized']),
      owner: display(detail['owner']),
      contentKinds:
        entries(detail['content'], ([kind]) => oneOf(kind, contentKinds))?.sort() ?? null,
      largestFiles: largestFiles?.slice(0, 5) ?? null,
      checkouts: checkouts?.slice(0, 10) ?? null,
    }
  },

  'project-probe': (detail: OwnerRow) => {
    const owner = object(detail['owner'])
    return {
      summary: display(detail['summary']),
      value: number(detail['value']) ?? null,
      unit: display(detail['unit']),
      level: oneOf(detail['level'], ['amber', 'red', 'ok']),
      owner: observed({ agent: display(owner['agent']), project: display(owner['project']) }),
      probe: display(detail['probe']),
    }
  },
}

function supported(check: string): check is keyof typeof projections {
  return Object.hasOwn(projections, check)
}

export function findingMeasureEvidence(
  finding: OwnerRow,
  check: string,
  subject: string,
  { readAt, stale }: ResidentSnapshot
) {
  if (!supported(check)) return undefined
  const detail = object(finding['detail'])
  const projected = projections[check](detail, subject)
  if (projected === undefined) return undefined
  const fields = projected === null ? null : observed(projected)
  const measuredAt =
    check === 'skill-lifecycle'
      ? detail['observed_at']
      : check === 'compiled-prompt-size'
        ? detail['ts']
        : null
  const ownerInstant = check === 'docs-review' ? docsReviewInstant : instant
  const recordedAt = instant(measuredAt) ?? ownerInstant(finding['evidence_observed_at'])
  return {
    state: fields === null ? ('unavailable' as const) : ('available' as const),
    readAt,
    recordedAt,
    stale,
    fields,
  }
}
