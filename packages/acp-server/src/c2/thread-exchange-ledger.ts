import type { WorkClient } from '@wrkq/client'

import { type Thread, missingThreadRecord, reason } from './thread-records.js'

export type Envelope = Awaited<ReturnType<WorkClient['wrkq']['envelope']['show']>>
export const LANCE = 'agent:lance'
export const EXCHANGE_ID = /^XC-[0-7][0-9A-HJKMNP-TV-Z]{25}$/
export const PROPOSAL_ID = /^[A-Za-z0-9_-]{1,64}$/
export const PACKET_LINE = '\n\n--- packet (ACP, bounded) ---\n'
const NOTE = 'c2-exchange/1 '

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function boundedString(value: unknown, limit: number): string | undefined {
  return typeof value === 'string' && value.trim() && value.length <= limit ? value : undefined
}

export function seatHandle(scope: string): string {
  const match = /^agent:([^:]+):project:([^:]+):task:([^:]+)$/.exec(scope)
  return match ? `${match[1]}@${match[2]}:${match[3]}` : scope
}

export function exchangeKey(thread: Pick<Thread, 'id'>, action: string, id: string): string {
  return `c2:workstream:${thread.id}:${action}:${id}`
}

export type LedgerNote =
  | {
      kind: 'ask'
      exchangeId: string
      attempt: number
      prior: string | null
      text: string
      imageUploadIds?: string[]
    }
  | {
      kind: 'accept'
      exchangeId: string
      proposalId: string
      requestId: string
      edits: Record<string, string>
      intent: Record<string, unknown>
    }
  | { kind: 'decline'; exchangeId: string; proposalId: string }
  | { kind: 'result'; exchangeId: string; proposalId: string; result: Record<string, unknown> }
  | {
      kind: 'partial'
      exchangeId: string
      proposalId: string
      task: Record<string, unknown>
      reason: string
    }
  | { kind: 'refusal'; exchangeId: string; proposalId: string; reason: string; status: number }

export function activityNote(body: string): string | undefined {
  if (!body.startsWith(NOTE)) return undefined
  try {
    const data = object(JSON.parse(body.slice(NOTE.length)))
    switch (data['kind']) {
      case 'accept':
        return 'Proposal acceptance reserved'
      case 'decline':
        return 'Proposal declined'
      case 'result':
        return 'Proposal accepted'
      case 'partial':
        return 'Proposal task created; link pending'
      case 'refusal':
        return 'Proposal action refused'
      case 'ask':
        return 'Ask delivery reserved'
    }
  } catch {
    return undefined
  }
}

export function readNote(envelope: Envelope): LedgerNote | undefined {
  if (
    envelope.from.principalRef !== LANCE ||
    envelope.to?.principalRef !== LANCE ||
    envelope.obligation !== 'note' ||
    !envelope.body.startsWith(NOTE)
  )
    return undefined
  try {
    const data = object(JSON.parse(envelope.body.slice(NOTE.length)))
    const { kind, exchangeId, proposalId } = data
    if (typeof exchangeId !== 'string' || !EXCHANGE_ID.test(exchangeId) || !envelope.taskId)
      return undefined
    const thread = { id: envelope.taskId }
    if (kind === 'ask') {
      if (
        typeof data['text'] === 'string' &&
        Number.isSafeInteger(data['attempt']) &&
        Number(data['attempt']) > 0 &&
        (typeof data['prior'] === 'string' || data['prior'] === null) &&
        envelope.idempotencyKey ===
          exchangeKey(thread, 'ask-reservation', `${exchangeId}/${data['attempt']}`)
      )
        return data as LedgerNote
      return undefined
    }
    if (typeof proposalId !== 'string' || !PROPOSAL_ID.test(proposalId)) return undefined
    const requestId = `${exchangeId}/${proposalId}`
    const phase = kind === 'accept' || kind === 'decline' ? 'proposal-decision' : kind
    if (
      typeof phase !== 'string' ||
      (envelope.idempotencyKey !== exchangeKey(thread, phase, requestId) &&
        !(
          kind === 'decline' &&
          envelope.idempotencyKey === exchangeKey(thread, 'decline-after-refusal', requestId)
        ))
    )
      return undefined
    if (
      kind === 'decline' ||
      (kind === 'accept' && typeof data['requestId'] === 'string' && data['intent']) ||
      (kind === 'result' && data['result']) ||
      (kind === 'partial' && data['task'] && typeof data['reason'] === 'string') ||
      (kind === 'refusal' &&
        typeof data['reason'] === 'string' &&
        typeof data['status'] === 'number')
    )
      return data as LedgerNote
  } catch {
    return undefined
  }
  return undefined
}

export async function loadExchangeLedger(work: WorkClient, thread: Thread) {
  const latest = await work.wrkq.room
    .logView({
      room: thread.roomLocator ?? thread.id,
      task: thread.id,
      limit: 100,
    })
    .catch((error: unknown) => {
      if (missingThreadRecord(error)) return undefined
      throw error
    })
  if (!latest) return []
  const matchesRoom = (item: Envelope) =>
    item.roomUuid === latest.room.uuid && item.taskId === thread.id
  const envelopes = new Map(latest.items.filter(matchesRoom).map((item) => [item.id, item]))
  // The bounded room read is complete unless it filled its limit. The owner
  // history cursor supplies older IDs, and envelope.listView hydrates their
  // current receipts, including discharges and terminal reasons.
  if (latest.items.length === 100) {
    let cursor: string | undefined
    for (let page = 0; page < 50; page++) {
      const history = await work.call<{
        items: { task_id?: string; event_type: string; resource_id?: string }[]
        next_cursor?: string
      }>('wrkq.history.listView', { target: thread.id, limit: 100, ...(cursor ? { cursor } : {}) })
      const ids = history.items.flatMap((entry) =>
        entry.event_type === 'envelope.created' &&
        entry.resource_id?.startsWith('EN-') &&
        (!entry.task_id || entry.task_id === thread.id) &&
        !envelopes.has(entry.resource_id)
          ? [entry.resource_id]
          : []
      )
      if (ids.length) {
        const { items } = await work.wrkq.envelope.listView({ ids, limit: ids.length })
        for (const item of items.filter(matchesRoom)) envelopes.set(item.id, item)
      }
      cursor = history.next_cursor
      if (!cursor) break
      if (page === 49) throw new Error('exchange_history_limit')
    }
  }
  return [...envelopes.values()].sort((a, b) => a.messageSeq - b.messageSeq)
}

export type ExchangeLedger = Awaited<ReturnType<typeof loadExchangeLedger>>

export async function writeReceipt(
  work: WorkClient,
  thread: Thread,
  entries: ExchangeLedger,
  key: string,
  body: string,
  to = LANCE,
  note = true
) {
  const find = (rows: ExchangeLedger) =>
    rows.find(
      (row) =>
        row.idempotencyKey === key &&
        row.from.principalRef === LANCE &&
        (note
          ? row.obligation === 'note' && row.to?.principalRef === LANCE
          : row.to?.scopeRef === to)
    )
  const existing = find(entries)
  if (existing) return { row: existing, created: false as const }
  try {
    const result = await work.wrkq.room.say({
      ref: thread.id,
      to: [to],
      body,
      idempotencyKey: key,
      ...(note ? { note: true } : {}),
    })
    const row = find(
      result.envelopes.filter(
        (entry) => entry.taskId === thread.id && entry.roomUuid === result.room.uuid
      )
    )
    if (!row) throw new Error('exchange_receipt_missing')
    return { row, created: true as const }
  } catch (error) {
    const row = find(await loadExchangeLedger(work, thread))
    if (row) return { row, created: false as const }
    return { error: reason(error), created: false as const }
  }
}

export function writeNote(
  work: WorkClient,
  thread: Thread,
  entries: ExchangeLedger,
  key: string,
  note: LedgerNote
) {
  return writeReceipt(work, thread, entries, key, NOTE + JSON.stringify(note))
}
