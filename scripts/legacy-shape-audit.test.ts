import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'

import { renderHumanReport, runLegacyShapeAudit } from './legacy-shape-audit.js'

const tmpRoots: string[] = []

function tmpRoot(): string {
  const root = join(tmpdir(), `acp-legacy-shape-audit-${crypto.randomUUID()}`)
  mkdirSync(root, { recursive: true })
  tmpRoots.push(root)
  return root
}

function createInterfaceDb(path: string): void {
  const db = new Database(path)
  try {
    db.exec(`
      CREATE TABLE interface_bindings (
        binding_id TEXT PRIMARY KEY,
        gateway_id TEXT NOT NULL,
        gateway_type TEXT NOT NULL,
        conversation_ref TEXT NOT NULL,
        thread_ref TEXT,
        lane_ref TEXT NOT NULL,
        project_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        task_id TEXT,
        role_name TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `)
    db.query(
      `INSERT INTO interface_bindings (
         binding_id, gateway_id, gateway_type, conversation_ref, thread_ref, lane_ref,
         project_id, agent_id, task_id, role_name, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'binding-pass',
      'discord',
      'discord',
      'channel:1',
      null,
      'main',
      'agent-control-plane',
      'larry',
      'T-1',
      null,
      'active',
      '2026-06-18T00:00:00.000Z',
      '2026-06-18T00:00:00.000Z'
    )
    db.query(
      `INSERT INTO interface_bindings (
         binding_id, gateway_id, gateway_type, conversation_ref, thread_ref, lane_ref,
         project_id, agent_id, task_id, role_name, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      'binding-fail',
      'discord',
      'discord',
      'channel:2',
      null,
      'not a lane',
      'agent-control-plane',
      'larry',
      'T-2',
      null,
      'active',
      '2026-06-18T00:00:00.000Z',
      '2026-06-18T00:00:00.000Z'
    )
  } finally {
    db.close()
  }
}

afterEach(() => {
  for (const root of tmpRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('legacy shape audit', () => {
  test('invalid binding lanes fail with the parser error', () => {
    const root = tmpRoot()
    const interfaceDbPath = join(root, 'acp-interface.db')
    createInterfaceDb(interfaceDbPath)

    const report = runLegacyShapeAudit({ interfaceDbPath })

    expect(report.readOnly).toBe(true)
    expect(report.summary.verdict).toBe('FAIL')
    expect(report.summary.interfaceBindings).toEqual({ total: 2, pass: 1, fail: 1 })
    expect(report.parserExports.map((parser) => parser.exportName)).toContain('normalizeSessionRef')

    const failingBinding = report.interfaceBindings.find((row) => row.id === 'binding-fail')
    expect(failingBinding?.failures[0]?.check).toBe('lane_ref parse')

    const human = renderHumanReport(report)
    expect(human).toContain('[FAIL] interface_bindings id=binding-fail')
  })
})
