import type { WorkClient } from '@wrkq/client'
import type { AcpHrcClient } from '../deps.js'
import { parseThoughtImageUploads } from './thread-thought-images.js'

import { seatRecord } from './thread-bindings.js'
import {
  EXCHANGE_ID,
  type Envelope,
  type ExchangeLedger,
  LANCE,
  PACKET_LINE,
  PROPOSAL_ID,
  boundedString,
  exchangeKey,
  loadExchangeLedger,
  object,
  readNote,
  seatHandle,
  writeNote,
  writeReceipt,
} from './thread-exchange-ledger.js'
import { type Thread, ThreadRequestError } from './thread-records.js'
import { encodeWorkspaceCursor, workspaceCursor } from './thread-workspace-cursor.js'
import {
  type WorkspaceSource,
  openWorkspaceSource,
  parseWorkspaceSource,
} from './thread-workspace-sources.js'

type CreateProposal = {
  id: string
  kind: 'create_task'
  project: string
  title: string
  scope: string
  acceptance: string
  fromThought?: string
  sources: WorkspaceSource[]
}
export type Proposal =
  | CreateProposal
  | { id: string; kind: 'link_task'; task: string }
  | { id: string; kind: 'steer_thread_seat'; text: string }
  | { id: string; kind: 'close'; outcome: string }

const VESTA_DEFAULT = 'agent:vesta:project:c2:task:primary'
const ASK_HEADER = /^c2-ask\/1 exchange=(\S+) attempt=([1-9][0-9]*) prior=(\S+) thread=(\S+)$/
const ANSWER_HEADER = /^c2-answer\/1 exchange=(\S+) thread=(\S+)$/
const PROPOSAL_BLOCK = /(?:^|\n)```c2-proposals\/1\s*\n([\s\S]*?)\n```(?:\n|$)/
const PACKET_LIMIT = 24 * 1024

export function vestaScope(config?: { vestaSeat: string }) {
  return config?.vestaSeat ?? VESTA_DEFAULT
}

export async function observeVestaBusy(hrc: AcpHrcClient | undefined, scope: string) {
  if (!hrc) return false
  try {
    return (await hrc.listRuntimes({ scope, omitState: true })).some(
      (runtime) => runtime.scopeRef === scope && runtime.status === 'busy'
    )
  } catch {
    // The busy hint is observational; durable exchange receipts remain readable.
    return false
  }
}

function splitHeader(body: string) {
  const first = body.indexOf('\n')
  return first < 0
    ? ([body, ''] as const)
    : ([body.slice(0, first).trimEnd(), body.slice(first + 1)] as const)
}

function proposalOf(raw: unknown): Proposal | undefined {
  const value = object(raw)
  const id = boundedString(value['id'], 64)
  if (!id || !PROPOSAL_ID.test(id)) return undefined
  switch (value['kind']) {
    case 'close': {
      const outcome = boundedString(value['outcome'], 4000)
      return outcome ? { id, kind: 'close', outcome } : undefined
    }
    case 'steer_thread_seat': {
      const text = boundedString(value['text'], 8000)
      return text ? { id, kind: 'steer_thread_seat', text } : undefined
    }
    case 'link_task': {
      const task = boundedString(value['task'], 32)
      return task && /^T-\d{5,}$/.test(task) ? { id, kind: 'link_task', task } : undefined
    }
    case 'create_task': {
      const project = boundedString(value['project'], 100)
      const title = boundedString(value['title'], 200)
      const scope = boundedString(value['scope'], 4000)
      const acceptance = boundedString(value['acceptance'], 4000)
      const fromThought = boundedString(value['fromThought'], 32)
      const refs: unknown[] = Array.isArray(value['sources']) ? value['sources'] : []
      const sources = refs.map(parseWorkspaceSource)
      if (
        !project ||
        !title ||
        !scope ||
        !acceptance ||
        refs.length > 20 ||
        sources.some((source) => source === null) ||
        (value['fromThought'] !== undefined && (!fromThought || !/^C-\d+$/.test(fromThought)))
      )
        return undefined
      return {
        id,
        kind: 'create_task',
        project,
        title,
        scope,
        acceptance,
        ...(fromThought ? { fromThought } : {}),
        sources: sources.filter((source) => source !== null),
      }
    }
  }
}

function proposalsIn(body: string) {
  const block = PROPOSAL_BLOCK.exec(body)
  const text = block ? body.replace(PROPOSAL_BLOCK, '\n').trim() : body.trim()
  const seen = new Set<string>()
  let proposals: Proposal[] = []
  if (block?.[1] && Buffer.byteLength(block[1]) <= 32 * 1024) {
    try {
      const array = object(JSON.parse(block[1]))['proposals']
      if (Array.isArray(array)) {
        proposals = array.slice(0, 30).flatMap((raw) => {
          const item = proposalOf(raw)
          if (!item || seen.has(item.id)) return []
          seen.add(item.id)
          return [item]
        })
      }
    } catch {
      // The readable answer survives a malformed optional proposal block.
    }
  }
  return { text, proposals }
}

type Attempt = {
  imageUploadIds?: string[]
  attempt: number
  text: string
  prior: string | null
  at: string
  seq: number
  envelope?: Envelope
}
type DeliveryState = 'queued' | 'answered' | 'failed' | 'unknown'
type ExchangeState = 'queued' | 'answered' | 'delivery_unconfirmed'

function matchAsk(row: Envelope, thread: Thread, target: string) {
  if (
    row.from.principalRef !== LANCE ||
    row.to?.scopeRef !== target ||
    row.obligation !== 'reply_required'
  )
    return undefined
  const [head, body] = splitHeader(row.body)
  const match = ASK_HEADER.exec(head)
  if (!match?.[1] || !EXCHANGE_ID.test(match[1]) || match[4] !== thread.id) return undefined
  const attempt = Number(match[2])
  if (
    !Number.isSafeInteger(attempt) ||
    row.idempotencyKey !== exchangeKey(thread, 'ask', `${match[1]}/${attempt}`)
  )
    return undefined
  const packet = body.lastIndexOf(PACKET_LINE)
  return {
    id: match[1],
    entry: {
      attempt,
      text: packet < 0 ? body : body.slice(0, packet),
      prior: match[3] === 'none' ? null : (match[3] ?? null),
      at: row.createdAt,
      seq: row.messageSeq,
      envelope: row,
    } satisfies Attempt,
  }
}

function delivery(attempt: Attempt, answer?: Envelope): DeliveryState {
  if (answer && attempt.envelope?.dischargedBy === answer.id) return 'answered'
  switch (attempt.envelope?.state) {
    case 'failed':
      return 'failed'
    case 'pending':
    case 'presented':
      return 'queued'
    default:
      return 'unknown'
  }
}

export function proposalReceipts(entries: ExchangeLedger, exchangeId: string, proposalId: string) {
  const notes = entries.flatMap((row) => {
    const parsed = readNote(row)
    return parsed &&
      parsed.kind !== 'ask' &&
      parsed.exchangeId === exchangeId &&
      parsed.proposalId === proposalId
      ? [parsed]
      : []
  })
  const decision = notes.find((node) => node.kind === 'accept' || node.kind === 'decline')
  const result = notes.find((node) => node.kind === 'result')
  const refusal = notes.find((node) => node.kind === 'refusal')
  const partial = notes.find((node) => node.kind === 'partial')
  const declined = notes.some((node) => node.kind === 'decline')
  return { decision, result, refusal, partial, declined }
}

function answerRecord(
  entries: ExchangeLedger,
  thread: Thread,
  target: string,
  id: string,
  attempts: Attempt[]
) {
  const discharges = new Set(
    attempts.map((attempt) => attempt.envelope?.dischargedBy).filter(Boolean)
  )
  const row = entries.find((entry) => {
    if (
      !discharges.has(entry.id) ||
      entry.from.scopeRef !== target ||
      entry.from.principalRef !== `agent:${target.split('@')[0]}` ||
      entry.to?.principalRef !== LANCE
    )
      return false
    const match = ANSWER_HEADER.exec(splitHeader(entry.body)[0])
    return match?.[1] === id && match[2] === thread.id
  })
  return row
}

function groupAttempts(entries: ExchangeLedger, thread: Thread, target: string) {
  const groups = new Map<string, Map<number, Attempt>>()
  for (const row of entries) {
    const ask = matchAsk(row, thread, target)
    const note = readNote(row)
    const reservation = note?.kind === 'ask' ? note : undefined
    const id = ask?.id ?? reservation?.exchangeId
    const entry =
      ask?.entry ??
      (reservation && {
        attempt: reservation.attempt,
        prior: reservation.prior,
        text: reservation.text,
        ...(reservation.imageUploadIds ? { imageUploadIds: reservation.imageUploadIds } : {}),
        at: row.createdAt,
        seq: row.messageSeq,
      })
    if (!id || !entry) continue
    const attempts = groups.get(id) ?? new Map<number, Attempt>()
    const previous = attempts.get(entry.attempt)
    attempts.set(
      entry.attempt,
      previous
        ? {
            ...entry,
            seq: previous.seq,
            // Preserve the original caption from the reservation. Only the delivered envelope has paths.
            ...(previous.imageUploadIds
              ? { text: previous.text, imageUploadIds: previous.imageUploadIds }
              : {}),
          }
        : entry
    )
    groups.set(id, attempts)
  }
  return groups
}

export function projectExchanges(
  entries: ExchangeLedger,
  thread: Thread,
  target: string,
  hasOwnSeat: boolean
) {
  return [...groupAttempts(entries, thread, target)]
    .flatMap(([exchangeId, grouped]) => {
      const attempts = [...grouped.values()].sort((a, b) => a.attempt - b.attempt)
      const first = attempts[0]
      if (!first) return []
      const answer = answerRecord(entries, thread, target, exchangeId, attempts)
      const readable = answer ? proposalsIn(splitHeader(answer.body)[1]) : null
      const latest = attempts.at(-1) ?? first
      const state: ExchangeState = answer
        ? 'answered'
        : delivery(latest) === 'queued'
          ? 'queued'
          : 'delivery_unconfirmed'
      return [
        {
          seq: first.seq,
          exchangeId,
          prior: first.prior,
          state,
          ask: {
            text: first.text,
            ...(first.imageUploadIds ? { imageUploadIds: first.imageUploadIds } : {}),
            at: first.at,
            envelope: first.envelope?.id ?? null,
          },
          attempts: attempts.map((attempt) => ({
            requestId: `${exchangeId}/${attempt.attempt}`,
            envelope: attempt.envelope?.id ?? null,
            deliveryState: delivery(attempt, answer),
            failureReason:
              delivery(attempt, answer) === 'failed'
                ? (attempt.envelope?.failureReason ?? attempt.envelope?.reason ?? null)
                : null,
          })),
          answer:
            answer && readable
              ? {
                  text: readable.text,
                  at: answer.createdAt,
                  envelope: answer.id,
                  sources: [] as WorkspaceSource[],
                  proposals: readable.proposals.map((proposal) => {
                    const receipt = proposalReceipts(entries, exchangeId, proposal.id)
                    const status = receipt.result
                      ? ('accepted' as const)
                      : receipt.declined
                        ? ('declined' as const)
                        : receipt.decision?.kind === 'accept' && !receipt.refusal
                          ? ('unconfirmed' as const)
                          : ('open' as const)
                    return {
                      ...proposal,
                      status,
                      ...(receipt.result ? { result: receipt.result.result } : {}),
                      ...(receipt.refusal ? { refusal: { reason: receipt.refusal.reason } } : {}),
                      ...(proposal.kind === 'steer_thread_seat' && !hasOwnSeat
                        ? { disabledReason: 'bookmark_steer_unavailable' }
                        : {}),
                    }
                  }),
                }
              : null,
        },
      ]
    })
    .sort((a, b) => b.seq - a.seq)
}

export type ProjectedExchange = ReturnType<typeof projectExchanges>[number]

const exchangeWire = ({ seq: _seq, ...exchange }: ProjectedExchange) => exchange

async function resolveAnswerSources(work: WorkClient, thread: Thread, exchange: ProjectedExchange) {
  if (!exchange.answer) return exchangeWire(exchange)
  const sourceLine = /^Sources:\s*(.*)$/m.exec(exchange.answer.text)?.[1] ?? ''
  const refs = [...new Set(sourceLine.match(/\b(?:EN|C|T)-\d+\b/g) ?? [])].slice(0, 20)
  const sources = await Promise.all(
    refs.map(async (ref) => {
      const kind = ref.startsWith('EN-')
        ? 'envelope'
        : ref.startsWith('C-')
          ? 'comment'
          : 'task_report'
      try {
        return (await openWorkspaceSource(work, thread, kind, ref)).source
      } catch (error) {
        if (error instanceof ThreadRequestError && error.status === 404) return null
        throw error
      }
    })
  )
  return {
    ...exchangeWire(exchange),
    answer: { ...exchange.answer, sources: sources.filter((source) => source !== null) },
  }
}

export async function readExchanges(work: WorkClient, thread: Thread, vesta: string) {
  const [entries, ownSeat] = await Promise.all([
    loadExchangeLedger(work, thread),
    seatRecord(work, thread.id),
  ])
  return {
    entries,
    ownSeat,
    exchanges: projectExchanges(entries, thread, seatHandle(vesta), Boolean(ownSeat)),
  }
}

export async function exchangePage(
  work: WorkClient,
  thread: Thread,
  vesta: string,
  cursor: string | null
) {
  const before = workspaceCursor('exchanges', thread.id, cursor, (value) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
  )
  const { exchanges } = await readExchanges(work, thread, vesta)
  const page = exchanges.filter((exchange) => before === null || exchange.seq < before).slice(0, 21)
  return {
    exchanges: await Promise.all(
      page.slice(0, 20).map((exchange) => resolveAnswerSources(work, thread, exchange))
    ),
    nextCursor:
      page.length > 20 ? encodeWorkspaceCursor('exchanges', thread.id, page[19]?.seq) : null,
  }
}

type AskInput = {
  imageUploadIds?: string[]
  requestId: string
  exchangeId: string
  attempt: number
  prior: string | null
  text: string
}

export function parseAsk(raw: Record<string, unknown>): AskInput {
  const { requestId, exchangeId, priorExchangeId, text } = raw
  const prior = priorExchangeId ?? null
  if (
    typeof exchangeId !== 'string' ||
    !EXCHANGE_ID.test(exchangeId) ||
    (prior !== null && (typeof prior !== 'string' || !EXCHANGE_ID.test(prior))) ||
    typeof requestId !== 'string' ||
    typeof text !== 'string' ||
    !boundedString(text, 8000)
  )
    throw new ThreadRequestError('invalid_exchange')
  const [prefix, rawAttempt, extra] = requestId.split('/')
  const attempt = Number(rawAttempt)
  if (
    prefix !== exchangeId ||
    extra !== undefined ||
    !rawAttempt ||
    !/^[1-9][0-9]*$/.test(rawAttempt) ||
    !Number.isSafeInteger(attempt) ||
    prior === exchangeId
  )
    throw new ThreadRequestError('invalid_attempt')
  const ids = parseThoughtImageUploads(raw['imageUploadIds'])
  return {
    requestId,
    exchangeId,
    attempt,
    prior,
    text,
    ...(ids.length ? { imageUploadIds: ids } : {}),
  }
}

export function boundedPacket(workspace: Record<string, unknown>, prior?: ProjectedExchange) {
  const omitted = object(workspace['truncated'])
  const omissions = ['tasks', 'outputs']
    .filter((key) => omitted[key] === true)
    .map((key) => `more ${key} in the workspace`)
  const thread = object(workspace['thread'])
  const thoughts = (Array.isArray(workspace['thoughts']) ? workspace['thoughts'] : []).slice(0, 10)
  let reports = (Array.isArray(workspace['outputs']) ? workspace['outputs'] : []).map((raw) => {
    const row = object(raw)
    const report = object(row['report'])
    const completion = object(report['completion'])
    return {
      task: row['task'],
      report: typeof completion['body'] === 'string' ? completion['body'].slice(0, 1500) : null,
      entries: row['entries'],
    }
  })
  const previous = prior ? { ask: prior.ask, answer: prior.answer?.text ?? null } : null
  const packet = {
    title: thread['title'],
    note: thread['note'],
    state: thread['state'],
    progress: workspace['progress'],
    thoughts,
    reports,
    pins: workspace['pins'],
    previous,
    omissions,
  }
  const fits = () => Buffer.byteLength(JSON.stringify(packet)) <= PACKET_LIMIT
  while (!fits() && thoughts.length) {
    if (!omissions.includes('older thoughts')) omissions.push('older thoughts')
    thoughts.pop()
  }
  if (!fits()) {
    omissions.push('report excerpts shortened')
    for (const report of reports) if (report.report) report.report = report.report.slice(0, 300)
  }
  if (!fits()) {
    omissions.push('evidence details, pins and prior exchange shortened')
    reports = reports.map(({ task, report }) => ({ task, report, entries: undefined }))
    packet.reports = reports
    packet.pins = undefined
    packet.previous = null
  }
  if (!fits()) {
    omissions.push('note and progress shortened')
    packet.note = typeof packet.note === 'string' ? packet.note.slice(0, 500) : null
    packet.progress = undefined
  }
  if (!fits()) {
    const title = typeof packet.title === 'string' ? packet.title.slice(0, 200) : null
    return JSON.stringify({
      title,
      state: packet.state,
      omissions: [...omissions, 'remaining task details'],
    })
  }
  return JSON.stringify(packet)
}

export async function askVesta(
  work: WorkClient,
  thread: Thread,
  vesta: string,
  ask: AskInput,
  workspace: () => Promise<Record<string, unknown>>,
  render: () => Promise<string>
) {
  const target = seatHandle(vesta)
  const view = await readExchanges(work, thread, vesta)
  const exchange = view.exchanges.find((row) => row.exchangeId === ask.exchangeId)
  const latest = exchange?.attempts.at(-1)
  const prior = view.exchanges.find((row) => row.exchangeId === ask.prior)
  if (ask.prior && !prior) throw new ThreadRequestError('prior_exchange_not_found', 404)
  if (
    exchange &&
    (exchange.ask.text !== ask.text ||
      JSON.stringify(exchange.ask.imageUploadIds) !== JSON.stringify(ask.imageUploadIds) ||
      exchange.prior !== ask.prior)
  )
    throw new ThreadRequestError('attempt_conflict', 409)
  if (exchange?.attempts.some((row) => row.requestId === ask.requestId)) {
    if (exchange.attempts.some((row) => row.requestId === ask.requestId && row.envelope))
      return { ok: true as const, exchange: await resolveAnswerSources(work, thread, exchange) }
    return { ok: false as const, outcome: 'unconfirmed', requestId: ask.requestId }
  }
  if (
    (!latest && ask.attempt !== 1) ||
    (latest &&
      (exchange?.state === 'answered' ||
        latest.deliveryState !== 'failed' ||
        ask.attempt !== Number(latest.requestId.split('/')[1]) + 1))
  )
    throw new ThreadRequestError('attempt_not_available', 409)

  const delivered = await render()
  const packet = boundedPacket(await workspace(), prior)
  const reserved = await writeNote(
    work,
    thread,
    view.entries,
    exchangeKey(thread, 'ask-reservation', ask.requestId),
    {
      kind: 'ask',
      exchangeId: ask.exchangeId,
      attempt: ask.attempt,
      prior: ask.prior,
      text: ask.text,
      ...(ask.imageUploadIds ? { imageUploadIds: ask.imageUploadIds } : {}),
    }
  )
  if (reserved.created) {
    await writeReceipt(
      work,
      thread,
      view.entries,
      exchangeKey(thread, 'ask', ask.requestId),
      `c2-ask/1 exchange=${ask.exchangeId} attempt=${ask.attempt} prior=${ask.prior ?? 'none'} thread=${thread.id}\n${delivered}${PACKET_LINE}${packet}`,
      target,
      false
    )
  }
  const fresh = (await readExchanges(work, thread, vesta)).exchanges.find(
    (row) => row.exchangeId === ask.exchangeId
  )
  if (
    fresh &&
    (fresh.ask.text !== ask.text ||
      JSON.stringify(fresh.ask.imageUploadIds) !== JSON.stringify(ask.imageUploadIds) ||
      fresh.prior !== ask.prior)
  )
    throw new ThreadRequestError('attempt_conflict', 409)
  return fresh?.attempts.some((row) => row.requestId === ask.requestId && row.envelope)
    ? { ok: true as const, exchange: await resolveAnswerSources(work, thread, fresh) }
    : { ok: false as const, outcome: 'unconfirmed', requestId: ask.requestId }
}

export function openExchangeProposals(exchanges: ProjectedExchange[]) {
  return exchanges.flatMap((exchange) =>
    (exchange.answer?.proposals ?? []).flatMap((proposal) => {
      if (proposal.status !== 'open') return []
      const title =
        proposal.kind === 'create_task'
          ? proposal.title
          : proposal.kind === 'link_task'
            ? `Link ${proposal.task}`
            : proposal.kind === 'close'
              ? 'Complete thread'
              : 'Send to working seat'
      return [{ exchangeId: exchange.exchangeId, proposalId: proposal.id, title }]
    })
  )
}
