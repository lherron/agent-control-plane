/**
 * The kernel's c2 module answers cards with private explanation paths and fields of its
 * own. Everything that leaves ACP is built here from named fields, so a field the module
 * adds later stays inside until it is named.
 */
import { mintArtifactId } from './artifacts.js'

export type ActionKind =
  | 'answer'
  | 'compose'
  | 'jump'
  | 'delegate'
  | 'rotate'
  | 'elucidate'
  | 'release'
  | 'delete'
  | 'snooze'
type Action = { id: string; kind: ActionKind; label: string; text?: string }
/** A seat's record of questions, or for a card with no question, the note that the seat was asked for one. */
export type EntryKey = { sessionRef: string; subject: 'seat' } & (
  | { ns: 'hrc'; kind: 'asks'; id: 'open' }
  | { ns: 'c2'; kind: 'ping'; id: 'asks' }
)
type Option = { label: string; text: string }
type Review = {
  by: string
  verdict: 'agree' | 'disagree'
  why: string
  recommend?: string
  at: string
}
type RowState = 'open' | 'sent' | 'in_flight' | 'uncertain' | 'waits'
type WireDetail = { status: 'none' | 'pending' | 'ready'; artifact?: string }
/** What a row and a feed item both say about the question. */
type Question = {
  recommended?: string
  problem?: string
  why?: string
  task?: string
  other?: true
  dependsOn?: string
  review?: Review
}
type WireRow = Question & {
  id: string
  ask: string
  options: Option[]
  sent?: { by: string; runId?: string; at: string; text: string }
  displayId: string
  state: RowState
  unavailable?: true
  preselect: string | null
  reviewAlternative: string | null
  waitsOn?: string
  detail: WireDetail
  actions: Action[]
}
type WireSeat = {
  scopeRef: string
  sessionRef: string
  agent: string
  project: string
  seat: string
  online: boolean
}
export type WireEntry = {
  id: string
  seat: WireSeat & { node: string; generation: number | null }
  key: EntryKey
  expectUpdatedAt: string
  record: { updatedAt: string; updatedBy: string; createdAt: string } | null
  attention: {
    state: string
    kind: string
    at: string
    excerpt?: string | null
    text?: string | null
    source: string
  } | null
  rows: WireRow[]
  basicCard: { title: string; body: string; attentionAt: string; snoozedUntil?: string } | null
  actions: Action[]
}
type ItemClose = {
  cause:
    | 'answered'
    | 'stale'
    | 'duplicate'
    | 'withdrawn'
    | 'deleted'
    | 'carded'
    | 'moved_on'
    | 'decided'
  at: string
  by?: string
  why?: string
  observedLate?: true
  prior?: ItemClose
}
export type WireItem = Question & {
  v: 1
  kind: 'row' | 'basic' | 'decided'
  firstSeenAt: string
  observedLate?: true
  state: 'open' | 'closed'
  close?: ItemClose
  prior?: ItemClose
  rowId?: string
  ask?: string
  options?: Option[]
  revisedAt?: string
  answer?: {
    text: string
    option?: string
    other?: string
    later?: true
    by: string
    at: string
    recommended: boolean
    edited: boolean
    runId?: string
  }
  rowGoneAt?: string
  text?: string
  excerpt?: string
  attentionKind?: string
  attentionAt?: string
  generation?: number
  decision?: string
  itemId: string
  /** The seat the item is stored on; `target` is the seat a `decided` item names. */
  seat: WireSeat & { callSign: string; vesta: boolean }
  target?: string
  answerable: boolean
  waiting: boolean
  withVestaUntil?: string
  quietUntil?: string
  snoozedUntil?: string
  claim?: { outcome: 'delivered' | 'unknown' | 'pending' }
  key?: EntryKey
  recordUpdatedAt?: string
  recordIndex?: number
  rowState?: RowState
  unavailable?: true
  actions?: Action[]
  detail?: WireDetail
  /** Names the thread to open. It grants nothing: the answer is checked again on send. */
  ordinaryThreadAsk?: { threadId: string }
}
export type C2WireBody = {
  vesta: { online: boolean; sessionRef?: string; generation?: number }
  entries: WireEntry[]
  feed: WireItem[]
  counts: { openRows: number; openEntries: number; waiting: number }
}

type Private = { detailRef?: string }
export type ModuleEntry = Omit<WireEntry, 'rows'> & {
  rows: (WireRow & Private)[]
  member?: true
}
export type ModuleItem = WireItem & Private & { member?: true }
/** The answer of `c2.view` (praesidium-kernel modules/c2). */
export type ModuleView = Omit<C2WireBody, 'entries' | 'feed'> & {
  wire: 2
  asOf: string
  capabilities: { actions: string[] }
  entries: ModuleEntry[]
  feed: ModuleItem[]
  home: { node: string; state: string }
  complete: boolean
  revision: number
  nextChangeAt: string | null
}
export type CardsStatus = 'ready' | 'partial' | 'unavailable'
/** One thread in the answer of `c2.threads`. */
export type ModuleThread = {
  status: CardsStatus
  entries: ModuleEntry[]
  questions: number
  ready: { sessionRef: string } | null
}

/** Every field of T by name; a field added to the type fails the typecheck until it is listed. */
type Shape<T> = T extends readonly (infer Item)[]
  ? Shape<Item>
  : T extends object
    ? { [K in keyof Required<T>]: Shape<NonNullable<T[K]>> }
    : true

function pick(value: unknown, shape: object | true): unknown {
  if (value === null) return null
  if (Array.isArray(value)) return value.map((item) => pick(item, shape))
  const nested = typeof value === 'object'
  if (shape === true) return nested ? undefined : value
  if (!nested) return undefined
  return Object.fromEntries(
    Object.entries(shape).flatMap(([key, inner]) => {
      const field = pick((value as Record<string, unknown>)[key], inner)
      return field === undefined ? [] : [[key, field]]
    })
  )
}

const ACTION: Shape<Action> = { id: true, kind: true, label: true, text: true }
const KEY: Shape<EntryKey> = { sessionRef: true, subject: true, ns: true, kind: true, id: true }
const OPTION: Shape<Option> = { label: true, text: true }
const REVIEW: Shape<Review> = { by: true, verdict: true, why: true, recommend: true, at: true }
const DETAIL: Shape<WireDetail> = { status: true, artifact: true }
const QUESTION = {
  ask: true,
  options: OPTION,
  recommended: true,
  problem: true,
  why: true,
  task: true,
  other: true,
  dependsOn: true,
  review: REVIEW,
} as const

const ENTRY: Shape<WireEntry> = {
  id: true,
  seat: {
    scopeRef: true,
    sessionRef: true,
    agent: true,
    project: true,
    seat: true,
    node: true,
    online: true,
    generation: true,
  },
  key: KEY,
  expectUpdatedAt: true,
  record: { updatedAt: true, updatedBy: true, createdAt: true },
  attention: { state: true, kind: true, at: true, excerpt: true, text: true, source: true },
  rows: {
    ...QUESTION,
    id: true,
    sent: { by: true, runId: true, at: true, text: true },
    displayId: true,
    state: true,
    unavailable: true,
    preselect: true,
    reviewAlternative: true,
    waitsOn: true,
    detail: DETAIL,
    actions: ACTION,
  },
  basicCard: { title: true, body: true, attentionAt: true, snoozedUntil: true },
  actions: ACTION,
}

const CLOSE = { cause: true, at: true, by: true, why: true, observedLate: true } as Shape<ItemClose>
CLOSE.prior = CLOSE

const ITEM: Shape<WireItem> = {
  ...QUESTION,
  v: true,
  kind: true,
  firstSeenAt: true,
  observedLate: true,
  state: true,
  close: CLOSE,
  prior: CLOSE,
  rowId: true,
  revisedAt: true,
  answer: {
    text: true,
    option: true,
    other: true,
    later: true,
    by: true,
    at: true,
    recommended: true,
    edited: true,
    runId: true,
  },
  rowGoneAt: true,
  text: true,
  excerpt: true,
  attentionKind: true,
  attentionAt: true,
  generation: true,
  decision: true,
  itemId: true,
  seat: {
    scopeRef: true,
    sessionRef: true,
    agent: true,
    project: true,
    seat: true,
    callSign: true,
    vesta: true,
    online: true,
  },
  target: true,
  answerable: true,
  waiting: true,
  withVestaUntil: true,
  quietUntil: true,
  snoozedUntil: true,
  claim: { outcome: true },
  key: KEY,
  recordUpdatedAt: true,
  recordIndex: true,
  rowState: true,
  unavailable: true,
  actions: ACTION,
  detail: DETAIL,
  ordinaryThreadAsk: { threadId: true },
}

const VESTA: Shape<C2WireBody['vesta']> = { online: true, sessionRef: true, generation: true }
const COUNTS: Shape<C2WireBody['counts']> = { openRows: true, openEntries: true, waiting: true }

function artifact(sessionRef: string, rowId: string | undefined, { detailRef }: Private) {
  return detailRef && rowId ? { artifact: mintArtifactId({ sessionRef, rowId }) } : {}
}

export function outgoingEntry(entry: ModuleEntry): WireEntry {
  const rows = entry.rows.map((row) => ({
    ...row,
    detail: { status: row.detail.status, ...artifact(entry.seat.sessionRef, row.id, row) },
  }))
  return pick({ ...entry, rows }, ENTRY) as WireEntry
}

export function outgoingItem(item: ModuleItem): WireItem {
  const detail = item.detail && {
    status: item.detail.status,
    ...artifact(item.seat.sessionRef, item.rowId, item),
  }
  return pick({ ...item, detail }, ITEM) as WireItem
}

export function outgoingBody(view: ModuleView): C2WireBody {
  return {
    vesta: pick(view.vesta, VESTA) as C2WireBody['vesta'],
    entries: view.entries.map(outgoingEntry),
    feed: view.feed.map(outgoingItem),
    counts: pick(view.counts, COUNTS) as C2WireBody['counts'],
  }
}

/** A row's explanation: its live row's path, or once collapsed, its newest item's copy. */
export function explanationPath(
  view: ModuleView,
  sessionRef: string,
  rowId: string
): string | undefined {
  return (
    view.entries
      .find((entry) => entry.seat.sessionRef === sessionRef)
      ?.rows.find((row) => row.id === rowId)?.detailRef ??
    view.feed
      .filter((item) => item.seat.sessionRef === sessionRef && item.rowId === rowId)
      .reverse()
      .find((item) => item.detailRef)?.detailRef
  )
}
