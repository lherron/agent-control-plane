import {
  type ModuleItem,
  type ModuleThread,
  type ModuleView,
  type WireEntry,
  type WireItem,
  outgoingEntry,
  outgoingItem,
} from './card-wire.js'
import { encodeWorkspaceCursor, workspaceCursor } from './thread-workspace-cursor.js'

type MemberCardsBatch = {
  wire: 2
  status: 'ready' | 'partial' | 'unavailable'
  revision: string
  entries: WireEntry[]
  feed: WireItem[]
}
type MemberRead = { view: ModuleView; threads: Record<string, ModuleThread> }

const READY_ROW_ID = 'ready-to-complete'

/** The thread whose Ready to complete row this member item may be. */
const readyThread = (item: ModuleItem) =>
  item.member && item.rowId === READY_ROW_ID && /^W-\d+$/.test(item.task ?? '')
    ? item.task
    : undefined

/** The threads a member batch needs besides the view. */
export function memberThreadIds(view: ModuleView): string[] {
  return [
    ...new Set(
      view.feed.flatMap((item) => item.ordinaryThreadAsk?.threadId ?? readyThread(item) ?? [])
    ),
  ]
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
/** The feed's order (card contract §13), oldest first; item ids repeat only across seats. */
const compareItems = (a: WireItem, b: WireItem) =>
  compare(a.firstSeenAt, b.firstSeenAt) ||
  compare(a.itemId, b.itemId) ||
  a.seat.sessionRef.localeCompare(b.seat.sessionRef)

function memberCardsBatch({ view, threads }: MemberRead): MemberCardsBatch {
  const entries = new Map(
    view.entries
      .filter((entry) => entry.member)
      .map((entry) => [entry.key.sessionRef, outgoingEntry(entry)])
  )
  const feed: WireItem[] = []
  for (const item of view.feed) {
    const { sessionRef } = item.seat
    const ready = readyThread(item)
    if (ready && threads[ready]?.ready?.sessionRef === sessionRef) continue
    const asked = item.ordinaryThreadAsk?.threadId
    const entry =
      asked &&
      threads[asked]?.entries.find(
        (candidate) =>
          candidate.key.sessionRef === sessionRef &&
          candidate.expectUpdatedAt === item.recordUpdatedAt &&
          candidate.rows.some((row) => row.id === item.rowId)
      )
    if (!item.member && !entry) continue
    feed.push(outgoingItem(item))
    if (entry && !entries.has(sessionRef)) entries.set(sessionRef, outgoingEntry(entry))
  }
  const body = {
    wire: 2 as const,
    status: view.complete
      ? ('ready' as const)
      : entries.size || feed.length
        ? ('partial' as const)
        : ('unavailable' as const),
    entries: [...entries.values()].filter((entry) => entry.rows.length),
    feed: feed.sort(compareItems),
  }
  return { ...body, revision: Bun.hash(JSON.stringify(body)).toString(36) }
}

export function createMemberCardsPager(read: () => Promise<MemberRead>) {
  const revisions = new Map<string, { batch: MemberCardsBatch; expires: number }>()
  const originLimit = 50
  return async (cursor: string | null) => {
    const now = Date.now()
    for (const [revision, data] of revisions) if (data.expires <= now) revisions.delete(revision)
    let batch: MemberCardsBatch
    let offset = 0
    if (cursor) {
      let position: { revision: string; offset: number } | null
      try {
        position = workspaceCursor('member-cards', 'loopback', cursor, (data) => {
          if (!data || typeof data !== 'object' || !('revision' in data) || !('offset' in data))
            return null
          const { revision, offset } = data
          return typeof revision === 'string' &&
            typeof offset === 'number' &&
            Number.isSafeInteger(offset) &&
            offset >= originLimit &&
            offset % originLimit === 0
            ? { revision, offset }
            : null
        })
      } catch {
        return { status: 400, body: { ok: false, code: 'invalid_cursor' } }
      }
      if (!position) return { status: 400, body: { ok: false, code: 'invalid_cursor' } }
      const retained = revisions.get(position.revision)
      if (!retained) return { status: 409, body: { ok: false, code: 'revision_expired' } }
      batch = retained.batch
      offset = position.offset
    } else {
      try {
        batch = memberCardsBatch(await read())
      } catch {
        batch = { wire: 2, status: 'unavailable', revision: 'unavailable', entries: [], feed: [] }
      }
    }
    const refs = [
      ...new Set([
        ...batch.entries.map((entry) => entry.key.sessionRef),
        ...batch.feed.map((item) => item.seat.sessionRef),
      ]),
    ].sort()
    if (offset && offset >= refs.length)
      return { status: 400, body: { ok: false, code: 'invalid_cursor' } }
    const page = new Set(refs.slice(offset, offset + originLimit))
    const nextCursor =
      refs.length > offset + originLimit
        ? encodeWorkspaceCursor('member-cards', 'loopback', {
            revision: batch.revision,
            offset: offset + originLimit,
          })
        : null
    if (nextCursor && !cursor) {
      revisions.delete(batch.revision)
      if (revisions.size >= 8) {
        const oldest = revisions.keys().next().value
        if (oldest !== undefined) revisions.delete(oldest)
      }
      revisions.set(batch.revision, { batch, expires: now + 60_000 })
    }
    return {
      status: 200,
      body: {
        ...batch,
        entries: batch.entries.filter((entry) => page.has(entry.key.sessionRef)),
        feed: batch.feed.filter((item) => page.has(item.seat.sessionRef)),
        nextCursor,
      },
    }
  }
}
