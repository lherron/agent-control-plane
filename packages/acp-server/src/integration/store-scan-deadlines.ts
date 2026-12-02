// Both Bun and the store adapters expose this small read port.
type DatabaseReader = {
  prepare(sql: string): { all(...params: unknown[]): unknown[]; get(...params: unknown[]): unknown }
}
function boundedDeadline(now: number, deadlines: number[], cadenceMs: number): number {
  // A scan has already attempted overdue work. Keep its retry cadence instead
  // of spinning on a deadline that cannot yet be settled.
  return Math.max(
    1,
    Math.min(60_000, ...deadlines.map((deadline) => (deadline > now ? deadline - now : cadenceMs)))
  )
}

export function inputQueueDelayMs(
  db: DatabaseReader,
  input: {
    now: number
    cadenceMs: number
    leaseTimeoutMs: number
    ttlMs?: number | undefined
  }
): number {
  const rows = db
    .prepare(
      "SELECT status, not_before_at, leased_at, created_at FROM input_queue WHERE status IN ('queued', 'leased', 'dispatching', 'running')"
    )
    .all() as {
    status: string
    not_before_at: string | null
    leased_at: string | null
    created_at: string
  }[]
  const deadlines: number[] = []
  for (const row of rows) {
    if (
      row.status === 'queued' &&
      row.not_before_at !== null &&
      Date.parse(row.not_before_at) > input.now
    ) {
      deadlines.push(Date.parse(row.not_before_at))
    } else {
      deadlines.push(input.now + input.cadenceMs)
    }
    if (row.leased_at !== null && row.status === 'leased')
      deadlines.push(Date.parse(row.leased_at) + input.leaseTimeoutMs)
    if (input.ttlMs !== undefined) deadlines.push(Date.parse(row.created_at) + input.ttlMs)
  }
  // Application outcomes have no automatic two-second HRC ledger consumer.
  // Their commits wake the dispatcher; orphan inspection uses the minute backstop.
  return boundedDeadline(input.now, deadlines, input.cadenceMs)
}
