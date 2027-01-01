import { TOOL_ROWS_SQL } from './repos/mobile-timeline-contract.js'
import type { SqliteDatabase } from './sqlite.js'

export function initializeSchema(sqlite: SqliteDatabase): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS mobile_timeline_projection_epochs (
      projection_epoch TEXT PRIMARY KEY,
      session_ref TEXT NOT NULL,
      host_session_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      contract_version INTEGER NOT NULL,
      hrc_ledger_incarnation_id TEXT NOT NULL,
      wrkq_ledger_incarnation_id TEXT NOT NULL,
      hrc_before_seq INTEGER NOT NULL,
      hrc_newest_seq INTEGER NOT NULL,
      message_before_seq INTEGER NOT NULL,
      message_newest_seq INTEGER NOT NULL,
      hrc_exhausted_before INTEGER NOT NULL CHECK (hrc_exhausted_before IN (0, 1)),
      wrkq_exhausted_before INTEGER NOT NULL CHECK (wrkq_exhausted_before IN (0, 1)),
      origin_timeline_ordinal INTEGER NOT NULL,
      min_timeline_ordinal INTEGER,
      max_timeline_ordinal INTEGER,
      active INTEGER NOT NULL CHECK (active IN (0, 1)),
      reset_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS mobile_timeline_projection_active_idx
      ON mobile_timeline_projection_epochs (session_ref, host_session_id, generation)
      WHERE active = 1;

    CREATE TABLE IF NOT EXISTS mobile_timeline_atoms (
      projection_epoch TEXT NOT NULL,
      atom_id TEXT NOT NULL,
      timeline_ordinal INTEGER NOT NULL,
      logical_frame_id TEXT NOT NULL,
      operation TEXT NOT NULL CHECK (operation IN ('append', 'replace')),
      source_kind TEXT NOT NULL CHECK (source_kind IN ('hrc', 'wrkq')),
      source_seq INTEGER NOT NULL,
      source_ts TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      prefix_state TEXT NOT NULL CHECK (prefix_state IN ('unknown', 'complete')),
      PRIMARY KEY (projection_epoch, atom_id),
      UNIQUE (projection_epoch, timeline_ordinal),
      FOREIGN KEY (projection_epoch) REFERENCES mobile_timeline_projection_epochs(projection_epoch)
    );

    CREATE INDEX IF NOT EXISTS mobile_timeline_atoms_ordinal_idx
      ON mobile_timeline_atoms (projection_epoch, timeline_ordinal);

    CREATE INDEX IF NOT EXISTS mobile_timeline_atoms_tool_age_idx
      ON mobile_timeline_atoms (source_ts) WHERE ${TOOL_ROWS_SQL};

    CREATE TABLE IF NOT EXISTS mobile_timeline_page_receipts (
      projection_epoch TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      requested_limit INTEGER NOT NULL,
      response_contract_version INTEGER NOT NULL,
      boundary_timeline_ordinal INTEGER NOT NULL,
      atom_ids_json TEXT NOT NULL,
      timeline_ordinals_json TEXT NOT NULL,
      older_cursor TEXT,
      has_more_before INTEGER NOT NULL CHECK (has_more_before IN (0, 1)),
      high_water_hrc_seq INTEGER NOT NULL,
      high_water_message_seq INTEGER NOT NULL,
      reset_reason TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (projection_epoch, request_digest, requested_limit, response_contract_version),
      FOREIGN KEY (projection_epoch) REFERENCES mobile_timeline_projection_epochs(projection_epoch)
    );

    CREATE TABLE IF NOT EXISTS mobile_widgets (
      widget_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      fit TEXT NOT NULL DEFAULT 'auto',
      revision INTEGER NOT NULL DEFAULT 0,
      html TEXT NOT NULL DEFAULT '',
      state_revision INTEGER NOT NULL DEFAULT 0,
      state_json TEXT NOT NULL DEFAULT '{}',
      target_json TEXT,
      seat_scope_ref TEXT,
      thread_id TEXT,
      archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_mobile_widgets_active_updated
      ON mobile_widgets(archived, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_mobile_widgets_seat
      ON mobile_widgets(seat_scope_ref, archived, updated_at DESC);

    CREATE TABLE IF NOT EXISTS mobile_widget_versions (
      widget_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      html TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (widget_id, version),
      FOREIGN KEY (widget_id) REFERENCES mobile_widgets(widget_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS mobile_widget_errors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      widget_id TEXT NOT NULL,
      page_revision INTEGER NOT NULL,
      device TEXT NOT NULL,
      kind TEXT NOT NULL,
      message TEXT NOT NULL,
      line INTEGER,
      column_num INTEGER,
      stack TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (widget_id) REFERENCES mobile_widgets(widget_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_mobile_widget_errors_widget
      ON mobile_widget_errors(widget_id, id DESC);

    CREATE TABLE IF NOT EXISTS mobile_widget_sends (
      idempotency_key TEXT PRIMARY KEY,
      widget_id TEXT NOT NULL,
      page_revision INTEGER NOT NULL,
      payload_hash TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      envelope_text TEXT NOT NULL,
      target_session_ref TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'resolved', 'failed', 'unknown')),
      receipt_json TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (widget_id) REFERENCES mobile_widgets(widget_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_mobile_widget_sends_widget
      ON mobile_widget_sends(widget_id, updated_at DESC);
  `)
}
