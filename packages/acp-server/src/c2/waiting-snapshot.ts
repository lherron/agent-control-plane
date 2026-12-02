import type { toWire } from '@praesidium/c2-core'

export type C2WireBody = ReturnType<typeof toWire>
type FeedItem = C2WireBody['feed'][number]
type Entry = C2WireBody['entries'][number]

function hasEntryFence(item: FeedItem, entry: Entry): boolean {
  return (
    item.key?.sessionRef === entry.key.sessionRef &&
    item.key.subject === entry.key.subject &&
    item.key.ns === entry.key.ns &&
    item.key.kind === entry.key.kind &&
    item.key.id === entry.key.id &&
    item.recordUpdatedAt === entry.expectUpdatedAt
  )
}

function rowKey(sessionRef: string, rowId: string): string {
  return JSON.stringify([sessionRef, rowId])
}

/** Select whole feed items from one observation. Live entries stay intact for action submission. */
export function waitingFeed(body: C2WireBody, retained: ReadonlySet<string>): FeedItem[] {
  const entries = new Map(body.entries.map((entry) => [entry.seat.sessionRef, entry]))
  const liveRows = new Map<string, { item: FeedItem; row: Entry['rows'][number] }>()
  const selected = new Set<FeedItem>()
  for (const item of body.feed) {
    const { sessionRef } = item.seat
    // Every open answerable sibling in a batch is already selected by its own flag.
    if (item.waiting || item.answerable || retained.has(`${sessionRef}#${item.itemId}`)) {
      selected.add(item)
    }

    const entry = entries.get(sessionRef)
    if (
      item.kind !== 'row' ||
      item.rowId === undefined ||
      entry === undefined ||
      (item.state !== 'open' && !item.answerable)
    )
      continue
    // History can reuse the same row ID. Only the current item carries the live row state.
    const row = entry.rows.find((row) => row.id === item.rowId)
    if (row !== undefined && item.rowState === row.state) {
      liveRows.set(rowKey(sessionRef, row.id), { item, row })
    }
  }

  // A bare row ID is relative to its entry's session. A qualified dependency
  // names the parent's scope or full session. ACP observes the main lane.
  const neighbors = new Map<FeedItem, FeedItem[]>()
  for (const { item, row } of liveRows.values()) {
    if (row.dependsOn === undefined) continue
    const separator = row.dependsOn.lastIndexOf('#')
    const owner = separator < 0 ? item.seat.sessionRef : row.dependsOn.slice(0, separator)
    const sessionRef = entries.has(owner) ? owner : `${owner}/lane:main`
    const parent = liveRows.get(rowKey(sessionRef, row.dependsOn.slice(separator + 1)))?.item
    if (parent === undefined) continue
    const children = neighbors.get(parent) ?? []
    children.push(item)
    neighbors.set(parent, children)
    const related = neighbors.get(item) ?? []
    related.push(parent)
    neighbors.set(item, related)
  }
  // Set iteration visits newly added members, so chains and cycles use the same traversal.
  for (const item of selected) {
    for (const related of neighbors.get(item) ?? []) selected.add(related)
  }
  return body.feed.filter((item) => selected.has(item))
}

export function snapshotFenceCounts(
  feed: readonly FeedItem[],
  entries: readonly Entry[],
  asksReadTimes: ReadonlyMap<string, number>,
  now: number
): Record<string, number> {
  const bySession = new Map(entries.map((entry) => [entry.seat.sessionRef, entry]))
  let answerableCount = 0
  let actionableCount = 0
  let fullyFencedAnswerableCount = 0
  let fullyFencedActionableCount = 0
  let unobservedFenceCount = 0
  let oldestOwnerReadAgeMs: number | undefined
  let newestOwnerReadAgeMs: number | undefined
  for (const item of feed) {
    if (item.answerable) answerableCount += 1
    if (!item.answerable && !item.actions?.length) continue
    actionableCount += 1
    const entry = bySession.get(item.seat.sessionRef)
    if (
      entry === undefined ||
      !hasEntryFence(item, entry) ||
      (item.answerable &&
        (item.rowId === undefined ||
          item.recordIndex === undefined ||
          entry.rows[item.recordIndex]?.id !== item.rowId ||
          !item.actions?.some((action) => action.kind === 'answer')))
    ) {
      unobservedFenceCount += 1
      continue
    }
    fullyFencedActionableCount += 1
    if (item.answerable) fullyFencedAnswerableCount += 1
    const readAt = entry.key.ns === 'hrc' ? asksReadTimes.get(entry.seat.sessionRef) : undefined
    if (readAt === undefined) {
      unobservedFenceCount += 1
      continue
    }
    const age = Math.max(0, now - readAt)
    oldestOwnerReadAgeMs = Math.max(oldestOwnerReadAgeMs ?? age, age)
    newestOwnerReadAgeMs = Math.min(newestOwnerReadAgeMs ?? age, age)
  }
  return {
    answerableCount,
    actionableCount,
    fullyFencedAnswerableCount,
    fullyFencedActionableCount,
    unobservedFenceCount,
    ...(oldestOwnerReadAgeMs === undefined ? {} : { oldestOwnerReadAgeMs }),
    ...(newestOwnerReadAgeMs === undefined ? {} : { newestOwnerReadAgeMs }),
  }
}
