/**
 * Spoken summaries of finished answers. The kernel's `read-aloud` module writes and keeps them;
 * ACP finds the answer and the chat before it in its timeline cache, which also holds what HRC
 * has pruned and what a machine that is off can't answer for.
 */
import { formatScopeHandle, parseScopeRef } from 'agent-scope'
import { splitSessionRef } from 'hrc-core'

import type { AcpStateStore } from 'acp-state-store'
import type { ResolvedAcpServerDeps } from '../deps.js'
import { badRequest, json } from '../http.js'
import { kernelCall } from '../kernel-client.js'
import { isRecord, parseJsonBody, readNonBlankStringField, requireRecord } from '../parsers/body.js'
import type { RouteContext, RouteHandler } from '../routing/route-context.js'
import { SeatRestartRefusal } from '../seat-restart-client.js'
import { generation, identifier, lookupFence } from './mobile-session-revival.js'

type Source = { hostSessionId: string; generation: number; hrcSeq: number }
type ContextRow = { role: 'prompt' | 'agent'; text: string }
type Store = AcpStateStore['mobileTimeline']
type Atom = NonNullable<ReturnType<Store['findHrcAtom']>>

const CALL_MS = 5_000
const PROBE_MS = 1_000
const STATES = new Set(['writing', 'ready', 'failed', 'refused', 'none'])

/** What the module accepts as context. */
const CONTEXT = { rows: 12, chars: 12_000, rowChars: 2_000 }
/** How far back to look for those rows; most messages of a long turn are notes in between. */
const CONTEXT_SCAN = 200

function hrcSeq(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    badRequest('hrcSeq must be a positive integer', { field: 'hrcSeq' })
  return value
}

/** A chat row's text, and the sender when it is room mail. */
function message(atom: Atom) {
  const frame = atom.payload['frame']
  if (!isRecord(frame)) return undefined
  const { frameKind, blocks } = frame
  if (frameKind !== 'user_prompt' && frameKind !== 'assistant_message') return undefined
  const all = Array.isArray(blocks) ? blocks.filter(isRecord) : []
  const text = all
    .map((block) => block['text'])
    .filter((part) => typeof part === 'string')
    .join('\n\n')
  const payload = isRecord(all[0]?.['payload']) ? all[0]['payload'] : {}
  return {
    frameKind,
    text,
    sender: isRecord(payload['sender']) ? payload['sender'] : undefined,
    between: payload['final'] === false,
  }
}

function contextRow(atom: Atom, member: string): ContextRow | undefined {
  const row = message(atom)
  if (row === undefined || row.between || !row.text.trim()) return undefined
  const byAgent = row.sender
    ? row.sender['scopeRef'] === member
    : row.frameKind === 'assistant_message'
  return { role: byAgent ? 'agent' : 'prompt', text: row.text.slice(0, CONTEXT.rowChars) }
}

/** The newest rows that fit, oldest first. */
function contextBefore(store: Store, answer: Atom, member: string): ContextRow[] {
  const rows: ContextRow[] = []
  let chars = 0
  const before = store.listBeforeWithoutTools(
    answer.projectionEpoch,
    answer.timelineOrdinal,
    CONTEXT_SCAN
  )
  for (const atom of before.reverse()) {
    const row = contextRow(atom, member)
    if (row === undefined) continue
    chars += row.text.length
    if (rows.length === CONTEXT.rows || chars > CONTEXT.chars) break
    rows.unshift(row)
  }
  return rows
}

function refused(code: string, message: string): Response {
  return json({ state: 'refused', code, message })
}

/** The module's state as it is. Without one the answer is `failed`, so that a tap can try again. */
async function ask(
  op: 'read-aloud.start' | 'read-aloud.get',
  args: Record<string, unknown>,
  logFields: RouteContext['logFields']
): Promise<Response> {
  try {
    const result = await kernelCall(op, args, CALL_MS)
    const state = isRecord(result) ? readNonBlankStringField(result, 'state') : undefined
    if (!isRecord(result) || !state || !STATES.has(state)) throw new Error(`invalid ${op} result`)
    const code = readNonBlankStringField(result, 'code')
    logFields?.({ readAloud: state, ...(code ? { code } : {}) })
    return json(result)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logFields?.({ readAloud: 'failed', code: 'unavailable', error: message })
    return json({ state: 'failed', code: 'unavailable', message })
  }
}

function timelineStore(deps: ResolvedAcpServerDeps): Store | undefined {
  return deps.stateStore?.mobileTimeline
}

/** A tap: starts the summary, or answers the one there is. */
export const handleReadAloudStart: RouteHandler = async ({ request, params, deps, logFields }) => {
  const body = requireRecord(await parseJsonBody(request))
  const sessionRef = identifier(readNonBlankStringField(body, 'sessionRef'), 'sessionRef')
  const source: Source = {
    hostSessionId: identifier(params['hostSessionId'], 'hostSessionId'),
    generation: generation(body['generation']),
    hrcSeq: hrcSeq(body['hrcSeq']),
  }
  const store = timelineStore(deps)
  const atom = store?.findHrcAtom({ sessionRef, ...source }, source.hrcSeq)
  if (store === undefined || atom === undefined)
    return refused('answer_not_found', 'This gateway has no such message.')
  const row = message(atom)
  if (row?.frameKind !== 'assistant_message' || row.sender !== undefined)
    return refused('not_an_answer', "This is not one of the agent's own messages.")
  const member = formatScopeHandle(parseScopeRef(splitSessionRef(sessionRef).scopeRef))
  const context = contextBefore(store, atom, member)
  return ask('read-aloud.start', { source, answer: row.text, context }, logFields)
}

/** How a summary is going. It never starts one. */
export const handleReadAloudGet: RouteHandler = async (context) => {
  const { hostSessionId, expectedGeneration } = lookupFence(context)
  const seq = context.url.searchParams.get('hrcSeq')
  const source: Source = {
    hostSessionId,
    generation: expectedGeneration,
    hrcSeq: hrcSeq(seq !== null && /^\d+$/.test(seq) ? Number(seq) : undefined),
  }
  return ask('read-aloud.get', { source }, context.logFields)
}

let installed = false

/**
 * Whether the kernel has the module, running or not. Only `unknown_operation` says that it
 * hasn't. When the kernel can't be asked, the last answer stands.
 */
export async function readAloudInstalled(): Promise<boolean> {
  try {
    const nothing: Source = { hostSessionId: 'installed', generation: 1, hrcSeq: 1 }
    await kernelCall('read-aloud.get', { source: nothing }, PROBE_MS)
    installed = true
  } catch (error) {
    if (error instanceof SeatRestartRefusal) installed = error.code !== 'unknown_operation'
  }
  return installed
}
