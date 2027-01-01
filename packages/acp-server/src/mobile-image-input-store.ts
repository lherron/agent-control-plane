import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { writeLogLine } from 'acp-core'
import {
  DEFAULT_INTERFACE_MEDIA_STATE_DIR,
  attachmentSpoolRoot,
  ensureAttachmentExtension,
} from './attachments.js'

const IMAGE_TYPES = ['image/png', 'image/jpeg'] as const
const IMAGE_TTL_SECONDS = 7 * 24 * 60 * 60
const POST_SEND_RETENTION_MS = 60 * 60 * 1000
const SWEEP_INTERVAL_MS = 60 * 60 * 1000
const DISK_CEILING = 512 * 1024 * 1024

export const MOBILE_IMAGE_INPUT = {
  v: 1,
  maxBytes: 10 * 1024 * 1024,
  maxImagesPerInput: 4,
  types: IMAGE_TYPES,
  ttlSeconds: IMAGE_TTL_SECONDS,
} as const

export type MobileImageType = (typeof IMAGE_TYPES)[number]
export const THOUGHT_UPLOAD_SCOPE_PREFIX = 'thought-thread:'
export type ThoughtImagePlan = {
  contentType: MobileImageType
  sizeBytes: number
  width: number
  height: number
  checksum: string
}
export type PinnedThreadImage = ThoughtImagePlan & { bytes: Buffer }
type ThreadImagePin = { fingerprint: string; images: PinnedThreadImage[] }
type ThoughtUploadRequest = {
  fingerprint: string
  images: ThoughtImagePlan[]
}
export type MobileImage = {
  uploadId: string
  contentType: MobileImageType
  sizeBytes: number
}
type Upload = MobileImage & { expiresAt: string }
type UploadReplay = { kind: 'replay'; upload: Upload } | { kind: 'conflict' }
type UploadRow = {
  upload_id: string
  content_type: MobileImageType
  size_bytes: number
  expires_at: number
  digest: string
}
export type MobileInputFailure = { status: number; code: string; message: string; reason?: string }
export type MobileInputOutcome = {
  clientInputId: string
  state:
    | 'recording'
    | 'delivering'
    | 'queued'
    | 'accepted'
    | 'refused'
    | 'uncertain'
    | 'not_admitted'
  text: string | null
  attachments: MobileImage[]
  deliveredText: string | null
  acceptedAt: string | null
  queuedAt?: string
  final?: boolean
  recheckAfter?: string
  generation: number | null
  inputApplicationId?: string
  timelineIdentity?: { runId: string; hrcSeq: number }
  code?: string
  message?: string
  reason?: string
}
type InputRow = {
  id: number
  request_json: string
  outcome_json: string
  status: number | null
  owner_run_id: string | null
}
export type StoredMobileInput = {
  id: number
  outcome: MobileInputOutcome
  status: number | null
  ownerRunId: string | null
  encoded: string
  queue?: { processId?: string; attemptEndedAt?: number }
  remote?: RemoteInputAttempts
  /** The session this message started. */
  startedSessionRef?: string
}
/** `unsettled`: an earlier attempt may have reached the seat and has no answer yet. */
export type RemoteInputAttempts = { firstAttemptAt: number; unsettled: boolean }

export const INPUT_UNCERTAIN: MobileInputFailure = {
  status: 409,
  code: 'input_uncertain',
  message: 'Delivery could not be confirmed. Check the timeline before sending this again.',
}

const MARK_PENDING_UNCERTAIN = `
  UPDATE mobile_inputs
  SET outcome_json = json_set(outcome_json, '$.state', 'uncertain', '$.code', ?, '$.message', ?),
      status = ?
  WHERE status IS NULL
`

function uploadMetadata(row: UploadRow): Upload {
  return {
    uploadId: row.upload_id,
    contentType: row.content_type,
    sizeBytes: row.size_bytes,
    expiresAt: new Date(row.expires_at).toISOString(),
  }
}

function inputRecord(row: InputRow): StoredMobileInput {
  const { _queue, _remote, _startedSessionRef, ...outcome } = JSON.parse(
    row.outcome_json
  ) as MobileInputOutcome & {
    _queue?: NonNullable<StoredMobileInput['queue']>
    _remote?: RemoteInputAttempts
    _startedSessionRef?: string
  }
  return {
    id: row.id,
    outcome,
    status: row.status,
    ownerRunId: row.owner_run_id,
    encoded: row.outcome_json,
    ...(_queue === undefined ? {} : { queue: _queue }),
    ...(_remote === undefined ? {} : { remote: _remote }),
    ...(_startedSessionRef === undefined ? {} : { startedSessionRef: _startedSessionRef }),
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

export class MobileImageInputStore {
  readonly processId = randomUUID()
  private readonly db: Database
  private readonly uploadDirectory: string
  private readonly sweepTimer: ReturnType<typeof setInterval>

  constructor(mediaStateDir = DEFAULT_INTERFACE_MEDIA_STATE_DIR) {
    const ledgerDirectory = resolve(mediaStateDir, 'mobile-image-input')
    // The generic Discord media route only serves files exactly two segments below its root.
    this.uploadDirectory = resolve(attachmentSpoolRoot(mediaStateDir), 'mobile', 'uploads')
    mkdirSync(ledgerDirectory, { recursive: true, mode: 0o700 })
    mkdirSync(this.uploadDirectory, { recursive: true, mode: 0o700 })
    this.db = new Database(join(ledgerDirectory, 'ledger.sqlite'), { strict: true })
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 2000;

      CREATE TABLE IF NOT EXISTS route_picks (
        ref TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, pick TEXT NOT NULL, expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS route_pick_expiry ON route_picks(expires);
      CREATE TABLE IF NOT EXISTS route_sends (
        request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, decision TEXT NOT NULL,
        target TEXT, receipt TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS mobile_uploads (
        upload_id TEXT PRIMARY KEY,
        host_session_id TEXT NOT NULL,
        upload_key TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        digest TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        retain_until INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS mobile_upload_key
        ON mobile_uploads (host_session_id, upload_key, expires_at DESC);
      CREATE INDEX IF NOT EXISTS mobile_upload_expiry ON mobile_uploads (expires_at);

      CREATE TABLE IF NOT EXISTS mobile_thought_requests (
        owner_key TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        images_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mobile_thread_image_pins (
        owner_key TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        images_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mobile_inputs (
        id INTEGER PRIMARY KEY,
        host_session_id TEXT NOT NULL,
        client_input_id TEXT NOT NULL,
        has_attachments INTEGER NOT NULL,
        request_json TEXT NOT NULL,
        outcome_json TEXT NOT NULL,
        status INTEGER,
        owner_run_id TEXT,
        UNIQUE(host_session_id, client_input_id)
      );
      CREATE INDEX IF NOT EXISTS mobile_input_session ON mobile_inputs (host_session_id, id);
      CREATE INDEX IF NOT EXISTS mobile_input_client_id ON mobile_inputs (client_input_id);
      CREATE INDEX IF NOT EXISTS mobile_input_attachments
        ON mobile_inputs (host_session_id, id) WHERE has_attachments = 1;
    `)
    // A server instance owns this ledger. Work uncommitted by a dead instance cannot run again.
    this.db
      .query(MARK_PENDING_UNCERTAIN)
      .run(INPUT_UNCERTAIN.code, INPUT_UNCERTAIN.message, INPUT_UNCERTAIN.status)
    this.sweep()
    this.sweepTimer = setInterval(() => {
      try {
        this.sweep()
      } catch (err) {
        writeLogLine({
          level: 'warn',
          component: 'mobile-image-input',
          event: 'upload_sweep_failed',
          err,
        })
      }
    }, SWEEP_INTERVAL_MS)
    this.sweepTimer.unref()
  }

  close(): void {
    clearInterval(this.sweepTimer)
    this.db.close()
  }

  private filename(image: { uploadId: string; contentType: MobileImageType }): string {
    return ensureAttachmentExtension(image.uploadId, image.contentType)
  }

  path(image: MobileImage): string {
    return join(this.uploadDirectory, this.filename(image))
  }

  private sweep(): void {
    this.db
      .transaction(() => {
        this.removeExpired(Date.now())
        const rows = this.db.query<UploadRow, []>('SELECT * FROM mobile_uploads').all()
        const liveFiles = new Set(rows.map((row) => this.filename(uploadMetadata(row))))
        for (const filename of readdirSync(this.uploadDirectory)) {
          if (!liveFiles.has(filename)) this.removeFile(join(this.uploadDirectory, filename))
        }
      })
      .immediate()
  }

  private removeFile(path: string): boolean {
    try {
      unlinkSync(path)
      return true
    } catch (error) {
      return isMissing(error)
    }
  }

  private removeExpired(now: number): void {
    const rows = this.db
      .query<UploadRow, [number, number]>(`
      SELECT * FROM mobile_uploads WHERE expires_at <= ? AND retain_until <= ?
    `)
      .all(now, now)
    const remove = this.db.query('DELETE FROM mobile_uploads WHERE upload_id = ?')
    for (const row of rows) {
      if (this.removeFile(this.path(uploadMetadata(row)))) remove.run(row.upload_id)
    }
  }

  replayUpload(
    host: string,
    key: string,
    contentType: MobileImageType,
    digest: string
  ): UploadReplay | undefined {
    const existing = this.db
      .query<UploadRow, [string, string, number]>(`
      SELECT * FROM mobile_uploads WHERE host_session_id = ? AND upload_key = ? AND expires_at > ?
      ORDER BY expires_at DESC LIMIT 1
    `)
      .get(host, key, Date.now())
    if (existing === null) return undefined
    if (existing.digest !== digest || existing.content_type !== contentType)
      return { kind: 'conflict' }
    return { kind: 'replay', upload: uploadMetadata(existing) }
  }

  upload(
    host: string,
    key: string,
    contentType: MobileImageType,
    digest: string,
    bytes: Uint8Array
  ): { kind: 'created'; upload: Upload } | { kind: 'full' } | UploadReplay {
    let writtenPath: string | undefined
    try {
      return this.db
        .transaction(() => {
          const now = Date.now()
          this.removeExpired(now)
          const replay = this.replayUpload(host, key, contentType, digest)
          if (replay !== undefined) return replay

          // Count actual files so a failed unlink or interrupted write cannot bypass the ceiling.
          let usedBytes = 0
          for (const filename of readdirSync(this.uploadDirectory)) {
            usedBytes += statSync(join(this.uploadDirectory, filename)).size
          }
          if (usedBytes + bytes.byteLength > DISK_CEILING) return { kind: 'full' } as const

          const uploadId = randomUUID()
          const path = this.path({ uploadId, contentType, sizeBytes: bytes.byteLength })
          const fd = openSync(path, 'wx', 0o600)
          writtenPath = path
          try {
            writeFileSync(fd, bytes)
            fsyncSync(fd)
          } finally {
            closeSync(fd)
          }

          const expires = now + IMAGE_TTL_SECONDS * 1000
          this.db
            .query(`
          INSERT INTO mobile_uploads (upload_id, host_session_id, upload_key, content_type, size_bytes, digest, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
            .run(uploadId, host, key, contentType, bytes.byteLength, digest, expires)
          return {
            kind: 'created',
            upload: {
              uploadId,
              contentType,
              sizeBytes: bytes.byteLength,
              expiresAt: new Date(expires).toISOString(),
            },
          } as const
        })
        .immediate()
    } catch (error) {
      if (writtenPath !== undefined) this.removeFile(writtenPath)
      throw error
    }
  }

  private findUpload(host: string, uploadId: string, now: number): UploadRow | null {
    return this.db
      .query<UploadRow, [string, string, number]>(`
      SELECT * FROM mobile_uploads WHERE host_session_id = ? AND upload_id = ? AND expires_at > ?
    `)
      .get(host, uploadId, now)
  }

  /** A start's photos are uploaded before their session exists; its input names them. */
  private findStartUpload(host: string, uploadId: string, now: number): UploadRow | null {
    return this.db
      .query<UploadRow, [string, number, string]>(`
      SELECT * FROM mobile_uploads WHERE upload_id = ? AND expires_at > ? AND EXISTS (
        SELECT 1 FROM mobile_inputs, json_each(outcome_json, '$.attachments')
        WHERE host_session_id = ? AND has_attachments = 1
          AND json_extract(value, '$.uploadId') = upload_id
      )
    `)
      .get(uploadId, now, host)
  }

  saveRoutePick(fingerprint: string, pick: object) {
    const ref = randomUUID()
    this.db.run('DELETE FROM route_picks WHERE expires < ?', [Date.now()])
    this.db.run('INSERT INTO route_picks VALUES(?,?,?,?)', [
      ref,
      fingerprint,
      JSON.stringify(pick),
      Date.now() + IMAGE_TTL_SECONDS * 1000,
    ])
    return ref
  }

  routePick(ref: string, fingerprint: string) {
    const row = this.db
      .query<{ pick: string }, [string, string]>(
        'SELECT pick FROM route_picks WHERE ref=? AND fingerprint=?'
      )
      .get(ref, fingerprint)
    return row ? (JSON.parse(row.pick) as object) : undefined
  }

  routeSend(id: string) {
    return this.db
      .query<{ fingerprint: string; decision: string; receipt: string | null }, [string]>(
        'SELECT fingerprint,decision,receipt FROM route_sends WHERE request_id=?'
      )
      .get(id)
  }

  reserveRoute(id: string, fingerprint: string, decision: object) {
    this.db.run(
      'INSERT OR IGNORE INTO route_sends(request_id,fingerprint,decision) VALUES(?,?,?)',
      [id, fingerprint, JSON.stringify(decision)]
    )
    return this.routeSend(id)
  }

  /** Forget a request that was refused before anything was sent for it. */
  releaseRoute(id: string) {
    this.db.run('DELETE FROM route_sends WHERE request_id=? AND receipt IS NULL', [id])
  }

  finishRoute(id: string, receipt: object) {
    this.db.run('UPDATE route_sends SET receipt=? WHERE request_id=? AND receipt IS NULL', [
      JSON.stringify(receipt),
      id,
    ])
  }

  routeImagePath(scope: string, id: string) {
    const row = this.findUpload(scope, id, Date.now())
    if (!row) return undefined
    try {
      if (!statSync(this.path(uploadMetadata(row))).isFile()) return undefined
    } catch (error) {
      if (isMissing(error)) return undefined
      throw error
    }
    this.db.run('UPDATE mobile_uploads SET retain_until=max(retain_until,?) WHERE upload_id=?', [
      Date.now() + POST_SEND_RETENTION_MS,
      id,
    ])
    return this.path(uploadMetadata(row))
  }

  /** Remove a staged upload once its thought or thread has been saved. */
  deleteUpload(host: string, uploadId: string): void {
    const row = this.db
      .query<UploadRow, [string, string]>(
        'SELECT * FROM mobile_uploads WHERE host_session_id = ? AND upload_id = ?'
      )
      .get(host, uploadId)
    if (row === null) return
    if (this.removeFile(this.path(uploadMetadata(row))))
      this.db.query('DELETE FROM mobile_uploads WHERE upload_id = ?').run(uploadId)
  }

  readUpload(
    host: string,
    uploadId: string
  ): { contentType: MobileImageType; bytes: Buffer } | undefined {
    return this.db
      .transaction(() => {
        const now = Date.now()
        const row =
          this.findUpload(host, uploadId, now) ?? this.findStartUpload(host, uploadId, now)
        if (row === null) return undefined
        try {
          return {
            contentType: row.content_type,
            bytes: readFileSync(this.path(uploadMetadata(row))),
          }
        } catch (error) {
          if (!isMissing(error)) throw error
          return undefined
        }
      })
      .immediate()
  }

  readThoughtRequest(key: string): ThoughtUploadRequest | undefined {
    const row = this.db
      .query<{ fingerprint: string; images_json: string }, [string]>(`
        SELECT fingerprint, images_json FROM mobile_thought_requests WHERE owner_key = ?
      `)
      .get(key)
    if (row === null) return undefined
    return {
      fingerprint: row.fingerprint,
      images: JSON.parse(row.images_json) as ThoughtImagePlan[],
    }
  }

  readThreadImagePin(key: string): ThreadImagePin | undefined {
    const row = this.db
      .query<{ fingerprint: string; images_json: string }, [string]>(
        'SELECT fingerprint, images_json FROM mobile_thread_image_pins WHERE owner_key = ?'
      )
      .get(key)
    if (!row) return undefined
    const images = JSON.parse(row.images_json) as (ThoughtImagePlan & { base64: string })[]
    return {
      fingerprint: row.fingerprint,
      images: images.map(({ base64, ...plan }) => ({
        ...plan,
        bytes: Buffer.from(base64, 'base64'),
      })),
    }
  }

  pinThreadImages(key: string, pin: ThreadImagePin): ThreadImagePin | undefined {
    return this.db
      .transaction(() => {
        const existing = this.readThreadImagePin(key)
        if (existing) return existing
        const json = JSON.stringify(
          pin.images.map(({ bytes, ...plan }) => ({ ...plan, base64: bytes.toString('base64') }))
        )
        const used =
          this.db
            .query<{ bytes: number }, []>(
              'SELECT COALESCE(SUM(length(images_json)), 0) AS bytes FROM mobile_thread_image_pins'
            )
            .get()?.bytes ?? 0
        if (used + json.length > DISK_CEILING) return undefined
        this.db
          .query('INSERT INTO mobile_thread_image_pins VALUES (?, ?, ?)')
          .run(key, pin.fingerprint, json)
        return pin
      })
      .immediate()
  }

  releaseThreadImagePin(key: string, fingerprint: string): void {
    this.db
      .query('DELETE FROM mobile_thread_image_pins WHERE owner_key = ? AND fingerprint = ?')
      .run(key, fingerprint)
  }

  reserveThoughtRequest(key: string, request: ThoughtUploadRequest): ThoughtUploadRequest {
    this.db
      .query(`
        INSERT INTO mobile_thought_requests (owner_key, fingerprint, images_json) VALUES (?, ?, ?)
        ON CONFLICT(owner_key) DO NOTHING
      `)
      .run(key, request.fingerprint, JSON.stringify(request.images))
    const reserved = this.readThoughtRequest(key)
    if (reserved === undefined) throw new Error('Thought image reservation could not be read')
    return reserved
  }

  reserve(
    host: string,
    key: string,
    requestJson: string,
    text: string | null,
    hasAttachments: boolean
  ): { kind: 'new' | 'replay'; record: StoredMobileInput } | { kind: 'conflict' } {
    return this.db
      .transaction(() => {
        if (this.hasOtherInputHost(host, key, true)) return { kind: 'conflict' } as const
        const row = this.inputRow(host, key)
        if (row !== null) {
          return row.request_json === requestJson
            ? ({ kind: 'replay', record: inputRecord(row) } as const)
            : ({ kind: 'conflict' } as const)
        }
        const outcome: MobileInputOutcome = {
          clientInputId: key,
          state: 'recording',
          text,
          attachments: [],
          deliveredText: null,
          acceptedAt: null,
          generation: null,
        }
        const encoded = JSON.stringify(outcome)
        const result = this.db
          .query(`
        INSERT INTO mobile_inputs (host_session_id, client_input_id, has_attachments, request_json, outcome_json)
        VALUES (?, ?, ?, ?, ?)
      `)
          .run(host, key, Number(hasAttachments), requestJson, encoded)
        return {
          kind: 'new',
          record: {
            id: Number(result.lastInsertRowid),
            outcome,
            status: null,
            ownerRunId: null,
            encoded,
          },
        } as const
      })
      .immediate()
  }

  /** Record a first message that a start has delivered. Its key is recorded once. */
  recordStart(
    host: string,
    start: {
      clientInputId: string
      uploadIds: string[]
      text: string | null
      generation: number
      runId: string
      sessionRef: string
    }
  ): void {
    const { clientInputId, uploadIds, text, generation, runId, sessionRef } = start
    const attachments = uploadIds.map((uploadId): MobileImage => {
      const row = this.db
        .query<UploadRow, [string]>('SELECT * FROM mobile_uploads WHERE upload_id = ?')
        .get(uploadId)
      if (row === null) throw new Error(`upload not found: ${uploadId}`)
      return { uploadId, contentType: row.content_type, sizeBytes: row.size_bytes }
    })
    const outcome: MobileInputOutcome = {
      clientInputId,
      state: 'accepted',
      text,
      attachments,
      deliveredText: null,
      acceptedAt: new Date().toISOString(),
      generation,
    }
    this.db
      .query(`
      INSERT OR IGNORE INTO mobile_inputs
        (host_session_id, client_input_id, has_attachments, request_json, outcome_json, status, owner_run_id)
      VALUES (?, ?, 1, '{}', ?, 200, ?)
    `)
      .run(
        host,
        clientInputId,
        JSON.stringify({ ...outcome, _startedSessionRef: sessionRef }),
        runId
      )
  }

  private hasOtherInputHost(host: string, key: string, queueOnly: boolean): boolean {
    return (
      this.db
        .query(`
      SELECT 1 FROM mobile_inputs WHERE client_input_id = ? AND host_session_id <> ?
      AND (? = 0 OR json_type(outcome_json, '$._queue') = 'object') LIMIT 1
    `)
        .get(key, host, Number(queueOnly)) !== null
    )
  }

  bindQueue(host: string, record: StoredMobileInput): StoredMobileInput | undefined {
    return this.db
      .transaction(() => {
        if (this.hasOtherInputHost(host, record.outcome.clientInputId, false)) return undefined
        return this.storeQueueOutcome(record, record.outcome, null, {})
      })
      .immediate()
  }

  claimQueueRetry(record: StoredMobileInput): StoredMobileInput | undefined {
    return this.db
      .transaction(() => {
        const current = this.readInputById(record.id)
        if (current.encoded !== record.encoded || current.outcome.state !== 'not_admitted') {
          return undefined
        }
        const { code, message, final, recheckAfter, ...outcome } = current.outcome
        return this.storeQueueOutcome(current, { ...outcome, state: 'recording' }, null, {})
      })
      .immediate()
  }

  startDelivery(
    host: string,
    record: StoredMobileInput,
    uploadIds: string[],
    generation: number,
    render: (attachments: MobileImage[]) => string
  ): MobileInputOutcome | undefined {
    return this.db
      .transaction(() => {
        const now = Date.now()
        const attachments: MobileImage[] = []
        for (const uploadId of uploadIds) {
          const row = this.findUpload(host, uploadId, now)
          if (row === null) return undefined
          const image = { uploadId, contentType: row.content_type, sizeBytes: row.size_bytes }
          try {
            if (!statSync(this.path(image)).isFile()) return undefined
          } catch (error) {
            if (!isMissing(error)) throw error
            return undefined
          }
          attachments.push(image)
        }
        for (const { uploadId } of attachments) {
          this.db
            .query(`
          UPDATE mobile_uploads SET retain_until = MAX(retain_until, ?) WHERE upload_id = ?
        `)
            .run(now + POST_SEND_RETENTION_MS, uploadId)
        }
        const outcome: MobileInputOutcome = {
          ...record.outcome,
          state: 'delivering',
          attachments,
          deliveredText: render(attachments),
          generation,
        }
        const encoded = JSON.stringify(
          record.queue === undefined
            ? outcome
            : { ...outcome, _queue: { processId: this.processId } }
        )
        this.db
          .query('UPDATE mobile_inputs SET outcome_json = ? WHERE id = ?')
          .run(encoded, record.id)
        return outcome
      })
      .immediate()
  }

  storeOutcome(id: number, outcome: MobileInputOutcome, status: number, runId?: string): void {
    this.db
      .query('UPDATE mobile_inputs SET outcome_json = ?, status = ?, owner_run_id = ? WHERE id = ?')
      .run(JSON.stringify(outcome), status, runId ?? null, id)
  }

  storeQueueOutcome(
    record: StoredMobileInput,
    outcome: MobileInputOutcome,
    status: number | null,
    queue = record.queue,
    runId = record.ownerRunId
  ): StoredMobileInput {
    return (
      this.replaceInput(record, { ...outcome, _queue: queue }, status, runId) ??
      this.readInputById(record.id)
    )
  }

  /** Begin one attempt to a remote seat; undefined when another request holds the input. */
  claimRemoteAttempt(record: StoredMobileInput, generation: number): StoredMobileInput | undefined {
    const { code, message, reason, final, ...outcome } = record.outcome
    const remote: RemoteInputAttempts = {
      firstAttemptAt: record.remote?.firstAttemptAt ?? Date.now(),
      unsettled: record.remote?.unsettled === true || outcome.state === 'uncertain',
    }
    return this.replaceInput(
      record,
      {
        ...outcome,
        state: 'delivering',
        deliveredText: outcome.text,
        generation,
        _remote: remote,
      },
      null,
      null
    )
  }

  storeRemoteOutcome(
    record: StoredMobileInput,
    outcome: MobileInputOutcome,
    status: number,
    runId?: string
  ): StoredMobileInput {
    const remote = {
      ...record.remote,
      unsettled: outcome.state === 'uncertain',
    }
    return (
      this.replaceInput(record, { ...outcome, _remote: remote }, status, runId ?? null) ??
      this.readInputById(record.id)
    )
  }

  /** Write only if nobody changed the input since `record` was read. */
  private replaceInput(
    record: StoredMobileInput,
    outcome: object,
    status: number | null,
    runId: string | null
  ): StoredMobileInput | undefined {
    const row = this.db
      .query<
        InputRow,
        [string, number | null, string | null, number, string, number | null, string | null]
      >(`
      UPDATE mobile_inputs SET outcome_json = ?, status = ?, owner_run_id = ?
      WHERE id = ? AND outcome_json = ? AND status IS ? AND owner_run_id IS ? RETURNING *
    `)
      .get(
        JSON.stringify(outcome),
        status,
        runId,
        record.id,
        record.encoded,
        record.status,
        record.ownerRunId
      )
    return row === null ? undefined : inputRecord(row)
  }

  private readInputById(id: number): StoredMobileInput {
    const row = this.db
      .query<InputRow, [number]>('SELECT * FROM mobile_inputs WHERE id = ?')
      .get(id)
    if (row === null) throw new Error('Mobile input reservation is missing.')
    return inputRecord(row)
  }

  abandonPending(id: number): void {
    this.db
      .query(`${MARK_PENDING_UNCERTAIN} AND id = ?`)
      .run(INPUT_UNCERTAIN.code, INPUT_UNCERTAIN.message, INPUT_UNCERTAIN.status, id)
  }

  saveTimelineIdentity(
    id: number,
    identity: NonNullable<MobileInputOutcome['timelineIdentity']>
  ): void {
    this.db
      .query(`
      UPDATE mobile_inputs SET outcome_json = json_set(outcome_json, '$.timelineIdentity', json(?))
      WHERE id = ?
    `)
      .run(JSON.stringify(identity), id)
  }

  private inputRow(host: string, key: string): InputRow | null {
    return this.db
      .query<InputRow, [string, string]>(`
      SELECT * FROM mobile_inputs WHERE host_session_id = ? AND client_input_id = ?
    `)
      .get(host, key)
  }

  lookup(host: string, key: string): StoredMobileInput | undefined {
    const row = this.inputRow(host, key)
    if (row !== null) return inputRecord(row)
  }

  list(host: string, before: number, limit: number, imagesOnly: boolean): StoredMobileInput[] {
    const rows = this.db
      .query<InputRow, [string, number, number]>(`
      SELECT * FROM mobile_inputs WHERE host_session_id = ? AND id < ?
      ${imagesOnly ? 'AND has_attachments = 1' : ''} ORDER BY id DESC LIMIT ?
    `)
      .all(host, before, limit)
    return rows.map(inputRecord)
  }
}
