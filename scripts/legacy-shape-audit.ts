#!/usr/bin/env bun

import { homedir } from 'node:os'
import { join } from 'node:path'

import { Database } from 'bun:sqlite'
import { type InterfaceBinding, resolveBinding } from 'acp-core'
import {
  buildScopeRef,
  normalizeLaneRef,
  normalizeSessionRef,
  parseScopeRef,
  validateScopeRef,
} from 'agent-scope'

type Verdict = 'PASS' | 'FAIL'
type CheckStatus = Verdict | 'SKIP'

type AuditCheck = {
  name: 'scope_ref parse' | 'lane_ref parse' | 'session_ref canonical' | 'binding routing'
  status: CheckStatus
  detail?: string | undefined
  error?: string | undefined
}

type AuditRow = {
  table: 'interface_bindings'
  id: string
  slugOrLookup: string
  agent: string
  project: string
  kind: string
  verdict: Verdict
  failures: Array<{ check: AuditCheck['name']; error: string }>
  checks: AuditCheck[]
}

type InterfaceBindingRow = {
  binding_id: string
  gateway_id: string
  gateway_type: string
  conversation_ref: string
  thread_ref: string | null
  lane_ref: string
  project_id: string
  agent_id: string
  task_id: string | null
  role_name: string | null
  status: 'active' | 'disabled'
  created_at: string
  updated_at: string
}

export type LegacyShapeAuditOptions = {
  interfaceDbPath?: string | undefined
}

export type LegacyShapeAuditReport = {
  generatedAt: string
  readOnly: true
  databases: {
    interface: string
  }
  parserExports: Array<{
    module: string
    exportName: string
    purpose: string
  }>
  summary: {
    verdict: Verdict
    interfaceBindings: { total: number; pass: number; fail: number }
  }
  interfaceBindings: AuditRow[]
}

const DEFAULT_INTERFACE_DB = join(homedir(), 'praesidium/var/db/acp-interface.db')

const PARSER_EXPORTS = [
  {
    module: 'acp-core',
    exportName: 'resolveBinding',
    purpose: 'Validate active interface binding lookup/routing semantics.',
  },
  {
    module: 'agent-scope',
    exportName: 'normalizeSessionRef',
    purpose:
      'Canonicalize stored scope_ref/lane_ref; this is the utility ACP-core uses internally.',
  },
  {
    module: 'agent-scope',
    exportName: 'validateScopeRef',
    purpose: 'Distinguish scope_ref parse failures from lane_ref parse failures.',
  },
  {
    module: 'agent-scope',
    exportName: 'normalizeLaneRef',
    purpose: 'Distinguish lane_ref parse failures from scope_ref parse failures.',
  },
] as const

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function pass(name: AuditCheck['name'], detail?: string): AuditCheck {
  return { name, status: 'PASS', ...(detail !== undefined ? { detail } : {}) }
}

function skip(name: AuditCheck['name'], detail: string): AuditCheck {
  return { name, status: 'SKIP', detail }
}

function fail(name: AuditCheck['name'], error: string): AuditCheck {
  return { name, status: 'FAIL', error }
}

function finalizeRow(row: Omit<AuditRow, 'verdict' | 'failures'>): AuditRow {
  const failures = row.checks
    .filter((check) => check.status === 'FAIL')
    .map((check) => ({
      check: check.name,
      error: check.error ?? 'unknown parser error',
    }))
  return {
    ...row,
    verdict: failures.length === 0 ? 'PASS' : 'FAIL',
    failures,
  }
}

function openReadOnlyDatabase(path: string): Database {
  const database = new Database(path, { readonly: true })
  database.exec('PRAGMA query_only = ON;')
  return database
}

function queryRows<T>(database: Database, sql: string): T[] {
  return database.query(sql).all() as T[]
}

function sessionChecks(scopeRef: string, laneRef: string): AuditCheck[] {
  const checks: AuditCheck[] = []

  const scopeValidation = validateScopeRef(scopeRef)
  if (!scopeValidation.ok) {
    checks.push(fail('scope_ref parse', scopeValidation.error))
  } else {
    try {
      parseScopeRef(scopeRef)
      checks.push(pass('scope_ref parse'))
    } catch (error) {
      checks.push(fail('scope_ref parse', errorMessage(error)))
    }
  }

  let canonicalLaneRef: string | undefined
  try {
    canonicalLaneRef = normalizeLaneRef(laneRef)
    checks.push(pass('lane_ref parse', `canonical=${canonicalLaneRef}`))
  } catch (error) {
    checks.push(fail('lane_ref parse', errorMessage(error)))
  }

  if (checks.some((check) => check.status === 'FAIL')) {
    checks.push(skip('session_ref canonical', 'scope_ref or lane_ref parse failed'))
    return checks
  }

  try {
    const normalized = normalizeSessionRef({ scopeRef, laneRef })
    if (normalized.scopeRef !== scopeRef || normalized.laneRef !== laneRef) {
      checks.push(
        fail(
          'session_ref canonical',
          `stored session ref is non-canonical: normalized scope_ref=${normalized.scopeRef} lane_ref=${normalized.laneRef}`
        )
      )
    } else {
      checks.push(pass('session_ref canonical'))
    }
  } catch (error) {
    checks.push(fail('session_ref canonical', errorMessage(error)))
  }

  return checks
}

function optionalString(value: string | null): string | undefined {
  return value === null || value.length === 0 ? undefined : value
}

function bindingScopeRef(row: InterfaceBindingRow): string {
  return buildScopeRef({
    agentId: row.agent_id,
    projectId: row.project_id,
    ...(optionalString(row.task_id) !== undefined ? { taskId: optionalString(row.task_id) } : {}),
    ...(optionalString(row.role_name) !== undefined
      ? { roleName: optionalString(row.role_name) }
      : {}),
  })
}

function toCoreBinding(row: InterfaceBindingRow): InterfaceBinding {
  return {
    bindingId: row.binding_id,
    gatewayId: row.gateway_id,
    gatewayType: row.gateway_type,
    conversationRef: row.conversation_ref,
    ...(optionalString(row.thread_ref) !== undefined
      ? { threadRef: optionalString(row.thread_ref) }
      : {}),
    sessionRef: {
      scopeRef: bindingScopeRef(row),
      laneRef: row.lane_ref,
    },
    projectId: row.project_id,
    agentId: row.agent_id,
    ...(optionalString(row.task_id) !== undefined ? { taskId: optionalString(row.task_id) } : {}),
    ...(optionalString(row.role_name) !== undefined
      ? { roleName: optionalString(row.role_name) }
      : {}),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function bindingLookup(row: InterfaceBindingRow): string {
  const threadRef = optionalString(row.thread_ref)
  return threadRef === undefined
    ? `${row.gateway_id}/${row.conversation_ref}`
    : `${row.gateway_id}/${row.conversation_ref}/${threadRef}`
}

function auditBinding(row: InterfaceBindingRow, allBindings: InterfaceBinding[]): AuditRow {
  const scopeRef = bindingScopeRef(row)
  const checks = sessionChecks(scopeRef, row.lane_ref)

  const threadRef = optionalString(row.thread_ref)
  if (row.status === 'disabled') {
    checks.push(skip('binding routing', 'disabled binding is intentionally not routable'))
  } else {
    const resolved = resolveBinding(allBindings, {
      gatewayId: row.gateway_id,
      conversationRef: row.conversation_ref,
      ...(threadRef !== undefined ? { threadRef } : {}),
    })
    if (resolved?.bindingId === row.binding_id) {
      checks.push(pass('binding routing'))
    } else if (resolved === null) {
      checks.push(fail('binding routing', 'active binding lookup resolved no binding'))
    } else {
      checks.push(
        fail(
          'binding routing',
          `active binding lookup resolved ${resolved.bindingId} instead of ${row.binding_id}`
        )
      )
    }
  }

  return finalizeRow({
    table: 'interface_bindings',
    id: row.binding_id,
    slugOrLookup: bindingLookup(row),
    agent: row.agent_id,
    project: row.project_id,
    kind: row.gateway_type,
    checks,
  })
}

function summarize(rows: AuditRow[]): { total: number; pass: number; fail: number } {
  const failCount = rows.filter((row) => row.verdict === 'FAIL').length
  return {
    total: rows.length,
    pass: rows.length - failCount,
    fail: failCount,
  }
}

export function runLegacyShapeAudit(options: LegacyShapeAuditOptions = {}): LegacyShapeAuditReport {
  const interfaceDbPath =
    options.interfaceDbPath ?? process.env['ACP_INTERFACE_DB'] ?? DEFAULT_INTERFACE_DB

  const interfaceDb = openReadOnlyDatabase(interfaceDbPath)
  try {
    const bindingRows = queryRows<InterfaceBindingRow>(
      interfaceDb,
      `SELECT binding_id,
              gateway_id,
              gateway_type,
              conversation_ref,
              thread_ref,
              lane_ref,
              project_id,
              agent_id,
              task_id,
              role_name,
              status,
              created_at,
              updated_at
         FROM interface_bindings
        ORDER BY gateway_id, conversation_ref, COALESCE(thread_ref, ''), binding_id`
    )

    const allBindings = bindingRows.map(toCoreBinding)
    const interfaceBindings = bindingRows.map((row) => auditBinding(row, allBindings))
    const interfaceSummary = summarize(interfaceBindings)
    const verdict = interfaceSummary.fail === 0 ? 'PASS' : 'FAIL'

    return {
      generatedAt: new Date().toISOString(),
      readOnly: true,
      databases: {
        interface: interfaceDbPath,
      },
      parserExports: [...PARSER_EXPORTS],
      summary: {
        verdict,
        interfaceBindings: interfaceSummary,
      },
      interfaceBindings,
    }
  } finally {
    interfaceDb.close()
  }
}

function renderCheck(check: AuditCheck): string {
  if (check.status === 'FAIL') {
    return `    - ${check.name}: FAIL - ${check.error ?? 'unknown parser error'}`
  }
  if (check.status === 'SKIP') {
    return `    - ${check.name}: SKIP - ${check.detail ?? ''}`
  }
  return check.detail === undefined
    ? `    - ${check.name}: PASS`
    : `    - ${check.name}: PASS - ${check.detail}`
}

function renderRows(title: string, rows: AuditRow[]): string[] {
  const lines = [`${title}:`]
  for (const row of rows) {
    const marker = row.verdict === 'FAIL' ? 'FAIL' : 'PASS'
    lines.push(
      `  [${marker}] ${row.table} id=${row.id} slug/lookup=${row.slugOrLookup} agent=${row.agent} project=${row.project} kind=${row.kind}`
    )
    for (const check of row.checks) {
      lines.push(renderCheck(check))
    }
  }
  return lines
}

export function renderHumanReport(report: LegacyShapeAuditReport): string {
  const lines = [
    'ACP legacy-shape audit',
    `generated_at: ${report.generatedAt}`,
    `read_only: ${String(report.readOnly)}`,
    `interface_db: ${report.databases.interface}`,
    '',
    'parser_exports:',
    ...report.parserExports.map(
      (parser) => `  - ${parser.module}.${parser.exportName}: ${parser.purpose}`
    ),
    '',
    `summary: ${report.summary.verdict}`,
    `  interface_bindings: total=${report.summary.interfaceBindings.total} pass=${report.summary.interfaceBindings.pass} fail=${report.summary.interfaceBindings.fail}`,
    '',
    '',
    ...renderRows('interface_bindings', report.interfaceBindings),
  ]

  return lines.join('\n')
}

if (import.meta.main) {
  const failOnFailures = process.argv.includes('--fail-on-failures')
  const report = runLegacyShapeAudit()
  console.log(renderHumanReport(report))
  console.log('')
  console.log('JSON report:')
  console.log(JSON.stringify(report, null, 2))
  process.exitCode = failOnFailures && report.summary.verdict === 'FAIL' ? 1 : 0
}
