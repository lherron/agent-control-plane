import type { SqliteDatabase } from './sqlite.js'

type TableInfoRow = {
  name: string
}

function listTableColumns(sqlite: SqliteDatabase, tableName: string): Set<string> {
  const rows = sqlite.prepare(`PRAGMA table_info(${tableName})`).all() as TableInfoRow[]

  return new Set(rows.map((row) => row.name))
}

function addColumnIfMissing(
  sqlite: SqliteDatabase,
  tableName: string,
  columns: Set<string>,
  columnName: string,
  definition: string
): void {
  if (columns.has(columnName)) {
    return
  }

  sqlite.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`)
  columns.add(columnName)
}

function addActorColumns(sqlite: SqliteDatabase, tableName: string, columns: Set<string>): void {
  addColumnIfMissing(sqlite, tableName, columns, 'actor_kind', "TEXT NOT NULL DEFAULT ''")
  addColumnIfMissing(sqlite, tableName, columns, 'actor_id', "TEXT NOT NULL DEFAULT ''")
  addColumnIfMissing(sqlite, tableName, columns, 'actor_display_name', 'TEXT')
}

function backfillDefaultActors(sqlite: SqliteDatabase, tableName: string): void {
  sqlite.exec(`
    UPDATE ${tableName}
       SET actor_kind = CASE WHEN actor_kind = '' THEN 'system' ELSE actor_kind END,
           actor_id = CASE WHEN actor_id = '' THEN 'acp-local' ELSE actor_id END
     WHERE actor_kind = '' OR actor_id = ''
  `)
}

function migrateTransitionOutboxActorColumns(sqlite: SqliteDatabase): void {
  const columns = listTableColumns(sqlite, 'transition_outbox')
  addActorColumns(sqlite, 'transition_outbox', columns)
  backfillDefaultActors(sqlite, 'transition_outbox')
}

function migrateWorkflowObligationLifecycleColumns(sqlite: SqliteDatabase): void {
  const columns = listTableColumns(sqlite, 'workflow_obligations')
  addColumnIfMissing(sqlite, 'workflow_obligations', columns, 'waived_at', 'TEXT')
  addColumnIfMissing(sqlite, 'workflow_obligations', columns, 'waiver_reason', 'TEXT')
  addColumnIfMissing(sqlite, 'workflow_obligations', columns, 'waiver_evidence_refs_json', 'TEXT')
  addColumnIfMissing(sqlite, 'workflow_obligations', columns, 'cancelled_at', 'TEXT')
  addColumnIfMissing(sqlite, 'workflow_obligations', columns, 'cancel_reason', 'TEXT')
  addColumnIfMissing(sqlite, 'workflow_obligations', columns, 'expired_at', 'TEXT')
  addColumnIfMissing(sqlite, 'workflow_obligations', columns, 'expire_reason', 'TEXT')
}

function migrateWorkflowEventSourcingColumns(sqlite: SqliteDatabase): void {
  const columns = listTableColumns(sqlite, 'workflow_events')
  addColumnIfMissing(
    sqlite,
    'workflow_events',
    columns,
    'workflow_seq',
    'INTEGER NOT NULL DEFAULT 0'
  )
  addColumnIfMissing(
    sqlite,
    'workflow_events',
    columns,
    'schema_version',
    'INTEGER NOT NULL DEFAULT 1'
  )
  addColumnIfMissing(sqlite, 'workflow_events', columns, 'command_type', 'TEXT')
  addColumnIfMissing(sqlite, 'workflow_events', columns, 'command_hash', 'TEXT')
  addColumnIfMissing(sqlite, 'workflow_events', columns, 'causation_id', 'TEXT')
  addColumnIfMissing(sqlite, 'workflow_events', columns, 'correlation_id', 'TEXT')
  addColumnIfMissing(sqlite, 'workflow_events', columns, 'role', 'TEXT')
  addColumnIfMissing(sqlite, 'workflow_events', columns, 'authority', 'TEXT')
  addColumnIfMissing(
    sqlite,
    'workflow_events',
    columns,
    'result',
    "TEXT NOT NULL DEFAULT 'accepted'"
  )
  addColumnIfMissing(sqlite, 'workflow_events', columns, 'rejection_code', 'TEXT')
  addColumnIfMissing(sqlite, 'workflow_events', columns, 'event_hash', "TEXT NOT NULL DEFAULT ''")
  addColumnIfMissing(sqlite, 'workflow_events', columns, 'prev_hash', 'TEXT')
}

/**
 * T-07728: v1 projections conflated an admitted atom's oldest source sequence
 * with the exclusive reverse frontier, so a producer head that no cohort
 * selected became permanently unreachable. Frontier state is not derivable from
 * a v1 row, so v1 epochs are retired rather than reinterpreted; the next open
 * mints a replacement epoch under the frontier contract.
 */
function migrateMobileTimelineSourceFrontiers(sqlite: SqliteDatabase): void {
  const columns = listTableColumns(sqlite, 'mobile_timeline_projection_epochs')
  if (columns.size === 0 || columns.has('hrc_before_seq')) return

  addColumnIfMissing(
    sqlite,
    'mobile_timeline_projection_epochs',
    columns,
    'contract_version',
    'INTEGER NOT NULL DEFAULT 1'
  )
  addColumnIfMissing(
    sqlite,
    'mobile_timeline_projection_epochs',
    columns,
    'hrc_before_seq',
    'INTEGER NOT NULL DEFAULT 0'
  )
  addColumnIfMissing(
    sqlite,
    'mobile_timeline_projection_epochs',
    columns,
    'message_before_seq',
    'INTEGER NOT NULL DEFAULT 0'
  )
  addColumnIfMissing(
    sqlite,
    'mobile_timeline_projection_epochs',
    columns,
    'origin_timeline_ordinal',
    'INTEGER NOT NULL DEFAULT 0'
  )

  sqlite.exec('UPDATE mobile_timeline_projection_epochs SET active = 0 WHERE contract_version < 2')

  for (const legacy of ['hrc_oldest_seq', 'message_oldest_seq']) {
    if (!columns.has(legacy)) continue
    sqlite.exec(`ALTER TABLE mobile_timeline_projection_epochs DROP COLUMN ${legacy}`)
  }
}

export function migrateLegacySchema(sqlite: SqliteDatabase): void {
  sqlite.transaction(() => {
    migrateTransitionOutboxActorColumns(sqlite)
    migrateWorkflowObligationLifecycleColumns(sqlite)
    migrateWorkflowEventSourcingColumns(sqlite)
    migrateMobileTimelineSourceFrontiers(sqlite)
  })()
}
