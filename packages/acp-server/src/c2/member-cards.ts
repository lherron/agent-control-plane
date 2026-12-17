import {
  type ThreadCards,
  compareItems,
  project,
  projectMemberCards,
  projectThreadCards,
  sessionRefOf,
  type toWire,
  wireEntry,
  wireItem,
} from '@praesidium/c2-core'

import { mintArtifactId } from './artifacts.js'
import { READY_ROW_ID, isAskRecord } from './card-origins.js'
import { type ThreadCardsInput, readyOriginKey } from './thread-card-owners.js'
import { encodeWorkspaceCursor, workspaceCursor } from './thread-workspace-cursor.js'

type MemberCardsBatch = {
  wire: 2
  status: ThreadCards['status']
  revision: string
  entries: ReturnType<typeof wireEntry>[]
  feed: MarkedFeedItem[]
}
// The marker only tells the client which thread to open. It grants nothing: the answer is checked again on send.
type MarkedFeedItem = ReturnType<typeof wireItem> & { ordinaryThreadAsk?: { threadId: string } }

type WireSnapshot = Pick<ReturnType<typeof toWire>, 'entries' | 'feed'>

/**
 * Card contract §4 (rev 5.17): every question takes Other, except a thread's Ready to complete row.
 * A row with that id keeps Other only when the origin proofs show it is an ordinary question.
 */
export function withoutReadyOther<T extends WireSnapshot>(body: T, input?: ThreadCardsInput): T {
  const isQuestion = (ref: string, rowId: string | undefined) =>
    rowId !== READY_ROW_ID ||
    Boolean(input?.originRows?.some((proof) => proof.sessionRef === ref && proof.rowId === rowId))
  return {
    ...body,
    entries: body.entries.map((entry) => ({
      ...entry,
      rows: entry.rows.map((row) =>
        isQuestion(entry.key.sessionRef, row.id) ? row : { ...row, other: undefined }
      ),
    })),
    feed: body.feed.map((item) =>
      isQuestion(item.seat.sessionRef, item.rowId) ? item : { ...item, other: undefined }
    ),
  }
}

export function projectOrdinaryFeedItem(
  item: ReturnType<typeof wireItem>,
  input: ThreadCardsInput
): MarkedFeedItem {
  if (item.rowId !== READY_ROW_ID || item.kind !== 'row') return item
  const ref = item.seat.sessionRef
  if (item.task && input.readyOrigins.has(readyOriginKey(ref, item.task))) return item
  const { actions: _actions, ...row } = item
  const proof = input.originRows?.find(
    (entry) => entry.sessionRef === ref && entry.rowId === item.rowId
  )
  const record = input.annotations.find(
    (annotation) => isAskRecord(annotation) && sessionRefOf(annotation) === ref
  )
  const threadId =
    proof?.threadIds.find((id) => id === item.task) ?? proof?.threadIds.slice().sort()[0]
  const marker =
    item.answerable && proof?.deliverable && record?.updatedAt === item.recordUpdatedAt && threadId
      ? { ordinaryThreadAsk: { threadId } }
      : {}
  return { ...row, answerable: false, waiting: row.waiting && Boolean(proof), ...marker }
}

function memberCardsBatch(input: ThreadCardsInput): MemberCardsBatch {
  const now = new Date().toISOString()
  const ordinary = project(input, now)
  const members = projectMemberCards(input, now)
  const protectedReady = (ref: string, rowId: string | undefined, task: string | undefined) =>
    rowId === READY_ROW_ID &&
    task !== undefined &&
    input.readyOrigins.has(readyOriginKey(ref, task))
  const entries = new Map(
    members.entries.map((entry) => [
      entry.key.sessionRef,
      wireEntry(
        {
          ...entry,
          rows: entry.rows.filter((row) => !protectedReady(entry.key.sessionRef, row.id, row.task)),
        },
        mintArtifactId
      ),
    ])
  )
  const feed = new Map<string, MarkedFeedItem>()
  const key = (item: MarkedFeedItem) => JSON.stringify([item.seat.sessionRef, item.itemId])
  for (const raw of members.feed) {
    if (!protectedReady(raw.seat.sessionRef, raw.rowId, raw.task)) {
      const item = projectOrdinaryFeedItem(wireItem(raw, mintArtifactId), input)
      feed.set(key(item), item)
    }
  }
  const scoped = new Map<string, ThreadCards>()
  for (const raw of ordinary.feed) {
    const item = projectOrdinaryFeedItem(wireItem(raw, mintArtifactId), input)
    const id = item.ordinaryThreadAsk?.threadId
    if (!id) continue
    let cards = scoped.get(id)
    if (!cards) {
      cards = projectThreadCards(input, id, now)
      scoped.set(id, cards)
    }
    const entry = cards.entries.find(
      (entry) =>
        entry.key.sessionRef === item.seat.sessionRef &&
        entry.expectUpdatedAt === item.recordUpdatedAt &&
        entry.rows.some((row) => row.id === item.rowId)
    )
    if (!entry) continue
    feed.set(key(item), item)
    if (!entries.has(entry.key.sessionRef))
      entries.set(entry.key.sessionRef, wireEntry(entry, mintArtifactId))
  }
  const body = {
    wire: 2 as const,
    status: input.ownerReadComplete
      ? ('ready' as const)
      : entries.size || feed.size
        ? ('partial' as const)
        : ('unavailable' as const),
    entries: [...entries.values()].filter((entry) => entry.rows.length),
    feed: [...feed.values()].sort(
      (a, b) => compareItems(a, b) || a.seat.sessionRef.localeCompare(b.seat.sessionRef)
    ),
  }
  return { ...body, revision: Bun.hash(JSON.stringify(body)).toString(36) }
}

export function createMemberCardsPager(input: () => Promise<ThreadCardsInput>) {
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
        batch = memberCardsBatch(await input())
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
