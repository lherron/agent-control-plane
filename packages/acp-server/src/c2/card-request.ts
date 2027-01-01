/** One card action as the phone and the Mac send it (card contract §12.4), and what ACP refuses of it. */
import type { ActionKind, EntryKey } from './card-wire.js'

export type ActionRequest = {
  requestId: string
  threadId?: string
  key: EntryKey
  expectUpdatedAt: string
  actionId: string
  kind: ActionKind
  text?: string
  answers?: { id: string; option?: string; other?: string; later?: true }[]
  rowId?: string
  minutes?: number
  recommended: boolean
  edited: boolean
}

const KINDS: Record<ActionKind, true> = {
  answer: true,
  compose: true,
  jump: true,
  delegate: true,
  rotate: true,
  elucidate: true,
  release: true,
  delete: true,
  snooze: true,
}
/** HRC's limit for a record id. The module keeps its row claims under ids that start with `answer:`. */
const REQUEST_ID_BYTES = 200
const CLAIM_PREFIX = 'answer:'

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === 'string' && value !== ''
const named = (key: Record<string, unknown>, ns: string, kind: string, id: string) =>
  key['ns'] === ns && key['kind'] === kind && key['id'] === id

/** What is wrong with a request, in the words the clients get with a 400, or null when it may go to the module. */
export function requestFault(raw: unknown): string | null {
  if (!isObject(raw)) return 'request must be an object'
  const { requestId, key, kind, actionId, threadId } = raw
  if (typeof requestId !== 'string' || !requestId.trim())
    return 'requestId must be a nonempty string'
  if (requestId.startsWith(CLAIM_PREFIX) || Buffer.byteLength(requestId) > REQUEST_ID_BYTES)
    return 'requestId is reserved or too long'
  const record = isObject(key) && named(key, 'hrc', 'asks', 'open')
  if (
    !isObject(key) ||
    !isText(key['sessionRef']) ||
    key['subject'] !== 'seat' ||
    !(record || named(key, 'c2', 'ping', 'asks'))
  )
    return 'key must be an asks record or asks ping key'
  if (!isText(raw['expectUpdatedAt'])) return 'expectUpdatedAt must be a string'
  if (!isText(actionId)) return 'actionId must be a nonempty string'
  if (typeof kind !== 'string' || !Object.hasOwn(KINDS, kind))
    return 'kind must be a declared action kind'
  if (
    threadId !== undefined &&
    !(
      typeof threadId === 'string' &&
      /^W-[0-9]+$/.test(threadId) &&
      kind === 'answer' &&
      actionId === 'answers' &&
      record
    )
  )
    return 'threadId requires a scoped answers action'
  if (raw['text'] !== undefined && typeof raw['text'] !== 'string') return 'text must be a string'
  if (raw['rowId'] !== undefined && typeof raw['rowId'] !== 'string')
    return 'rowId must be a string'
  if (typeof raw['recommended'] !== 'boolean' || typeof raw['edited'] !== 'boolean')
    return 'recommended and edited must be booleans'
  if (raw['minutes'] !== undefined && typeof raw['minutes'] !== 'number')
    return 'minutes must be a number'
  if (raw['answers'] !== undefined && !Array.isArray(raw['answers']))
    return 'answers must be an array'
  return null
}
