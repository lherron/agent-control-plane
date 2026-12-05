// These delimiters come from Foundry's finding writers. Free-form fields can
// contain colons, so only a uniquely valid split is evidence.
function splitSubject(value: string, validTarget: (target: string) => boolean) {
  let fields: { sourcePath: string; target: string } | undefined
  for (let at = value.indexOf(':', 1); at >= 0; at = value.indexOf(':', at + 1)) {
    const target = value.slice(at + 1)
    if (!target || !validTarget(target)) continue
    if (fields) return undefined
    fields = { sourcePath: value.slice(0, at), target }
  }
  return fields
}

function lastField(value: string) {
  const at = value.lastIndexOf(':')
  return at > 0 && at < value.length - 1
    ? { sourcePath: value.slice(0, at), target: value.slice(at + 1) }
    : undefined
}

function relativeLink(target: string): boolean {
  // The Markdown writer drops anchors to the current page, scheme-prefixed
  // links and network paths before testing whether a target resolves.
  return !target.startsWith('#') && !target.startsWith('//') && !/^[^/#?]*:/.test(target)
}

function namedDocPath(target: string): boolean {
  if (!/^(?![/-])[a-zA-Z0-9_./+-]+$/.test(target) || !/[^./]/.test(target)) return false
  // Foundry preserves lexical paths with a slash, or basenames with one of
  // the extensions it recognizes in inline code.
  return (
    target.includes('/') ||
    /^[^.][^/]*\.(?:md|json|jsonl|ts|tsx|js|mjs|cjs|rs|py|go|sh|swift|toml|yaml|yml|txt|lock|sql|html|css)$/.test(
      target
    )
  )
}
const citationPath = /^[a-zA-Z0-9_./+-]+\.[a-zA-Z0-9]+$/
const citationSymbol = /^([a-zA-Z0-9_./+-]+)#([a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*)$/
const citationFile = /^[a-zA-Z0-9_./+-]+\.(?:rs|py|ts|tsx|js|mjs|swift|go|kt|java|c|h|cpp|sh)$/
const sectionSuffix = / (§\p{Decimal_Number}+(?:\.\p{Decimal_Number}+)*[a-z]?)( \(ambiguous\))?$/u

function citationLine(digits: string): number | undefined {
  if (!/^\p{Decimal_Number}+$/u.test(digits)) return undefined
  // Rust's citation regex also admits Unicode decimal digits. Each contiguous
  // run of those code points consists of one or more ordered sets of ten.
  let line = 0
  for (const digit of digits) {
    const code = digit.codePointAt(0) ?? 0
    let start = code
    while (/^\p{Decimal_Number}$/u.test(String.fromCodePoint(start - 1))) start--
    line = line * 10 + ((code - start) % 10)
    if (!Number.isSafeInteger(line)) return undefined
  }
  return line
}

function citationEvidence(rule: string, value: string) {
  if (rule === 'section') {
    const suffix = sectionSuffix.exec(value)
    if (!suffix?.[1]) return undefined
    // A configured alias can contain colons, so the section suffix alone
    // cannot tell which colon separates the source and citation token.
    const fields = splitSubject(value.slice(0, suffix.index), () => true)
    return fields && { rule, ...fields, section: suffix[1], ambiguous: suffix[2] !== undefined }
  }
  const suffix = lastField(value)
  if (!suffix) return undefined
  switch (rule) {
    case 'symbol': {
      const match = citationSymbol.exec(suffix.target)
      if (!match?.[1] || !match[2] || match[1].endsWith('.md')) return undefined
      return { rule, sourcePath: suffix.sourcePath, targetPath: match[1], symbol: match[2] }
    }
    case 'path':
      return citationPath.test(suffix.target)
        ? { rule, sourcePath: suffix.sourcePath, targetPath: suffix.target }
        : undefined
    case 'line': {
      const fields = lastField(suffix.sourcePath)
      const line = citationLine(suffix.target)
      if (!fields || !citationFile.test(fields.target) || line === undefined) return undefined
      return { rule, sourcePath: fields.sourcePath, targetPath: fields.target, line }
    }
  }
}

export function findingSubjectEvidence(check: string, subject: string) {
  const at = subject.indexOf(':')
  if (at < 0) {
    if (check === 'recipe-standard' && subject === 'marker') return { rule: subject }
    if ((check === 'recipe-standard' || check === 'launchd-jobs') && subject === 'unmeasurable') {
      return { rule: subject }
    }
    return undefined
  }
  const rule = subject.slice(0, at)
  const value = subject.slice(at + 1)
  if (!value || value.includes('\0')) return undefined

  switch (check) {
    case 'agent-doc-root':
      if (subject === 'lines:AGENTS.md' || subject === 'link:CLAUDE.md')
        return { rule, path: value }
      break
    case 'agent-docs-resolve': {
      const validTarget =
        rule === 'recipe'
          ? (target: string) => /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(target)
          : rule === 'path'
            ? namedDocPath
            : rule === 'link'
              ? relativeLink
              : undefined
      if (!validTarget) break
      const fields = splitSubject(value, validTarget)
      return fields && { rule, ...fields }
    }
    case 'diagram-pairs': {
      if (rule === 'row') {
        const fields = lastField(value)
        if (fields && /^[a-zA-Z0-9_+.-]+\.arris\.json$/.test(fields.target)) {
          return { rule, indexPath: fields.sourcePath, diagramName: fields.target }
        }
      } else if (
        rule === 'native' ||
        rule === 'index-missing' ||
        ((rule === 'preview' || rule === 'index') && value.endsWith('.arris.json'))
      ) {
        return { rule, path: value }
      }
      break
    }
    case 'doc-citations':
      return citationEvidence(rule, value)
    case 'doc-set':
      if (
        [
          'missing',
          'uncatalogued',
          'kind',
          'decisions',
          'spec-code',
          'spec-grader',
          'rendered',
          'place',
        ].includes(rule)
      ) {
        return { rule, path: value }
      }
      break
    case 'docs-placement':
      if (
        rule === 'task-path' ||
        (rule === 'stray' && value.endsWith('.md') && value.includes('/')) ||
        (rule === 'root' &&
          value.endsWith('.md') &&
          !value.includes('/') &&
          !['README.md', 'AGENTS.md', 'CLAUDE.md'].includes(value))
      ) {
        return { rule, path: value }
      }
      break
    case 'recipe-standard':
      if (
        rule === 'missing' ||
        (rule === 'synonym' && ['tests', 'type-check', 'hooks-install'].includes(value)) ||
        (['name', 'doc'].includes(rule) && /^[\p{ID_Start}_][\p{ID_Continue}-]*$/u.test(value))
      ) {
        return { rule, recipe: value }
      }
      break
    case 'launchd-jobs':
      if (
        ['log-path', 'placement', 'host-local', 'label'].includes(rule) &&
        value.endsWith('.plist')
      ) {
        return { rule, path: value }
      }
      if (
        (rule === 'missing' && (value === 'launchd-install' || value === 'launchd-uninstall')) ||
        (rule === 'adopt' && value === 'launchd-install')
      ) {
        return { rule, recipe: value }
      }
      if (
        (rule === 'log-path-installed' || rule === 'unadopted') &&
        value.startsWith('com.praesidium.')
      ) {
        return { rule, jobLabel: value }
      }
      break
    case 'secrets-history': {
      if (rule !== 'leak') break
      const match = /^([a-f0-9]{40}|[a-f0-9]{64}):([^:]+):([^:]+):([0-9]+)$/.exec(value)
      if (!match?.[1] || !match[2] || !match[3]) break
      const line = Number(match[4])
      if (Number.isSafeInteger(line) && line > 0) {
        return { rule, commit: match[1], path: match[2], ruleId: match[3], line }
      }
      break
    }
  }
  return undefined
}
