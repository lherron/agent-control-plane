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
    migrateMobileTimelineSourceFrontiers(sqlite)
  })()
}
