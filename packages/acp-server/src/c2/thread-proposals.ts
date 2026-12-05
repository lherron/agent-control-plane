import { createHash } from 'node:crypto'
import type { WorkClient } from '@wrkq/client'

import { loadWrkqProjectRegistry } from '../handlers/agent-inspection.js'
import { threadArtifactExists } from './thread-artifacts.js'
import {
  EXCHANGE_ID,
  type ExchangeLedger,
  type LedgerNote,
  PROPOSAL_ID,
  boundedString,
  exchangeKey,
  loadExchangeLedger,
  object,
  readNote,
  writeNote,
} from './thread-exchange-ledger.js'
import { type Proposal, proposalReceipts, readExchanges } from './thread-exchanges.js'
import { type Thread, ThreadRequestError, missingThreadRecord, reason } from './thread-records.js'
import { openWorkspaceSource } from './thread-workspace-sources.js'
import type { createThreads } from './threads.js'

type ProposalInput = {
  exchangeId: string
  proposalId: string
  requestId: string
  edits: Record<string, string>
}
type Decision = Extract<LedgerNote, { kind: 'accept' }>
type TaskDisplay = { id: string; title: string; state: string; project: string | null }

export function parseProposalAction(raw: Record<string, unknown>, decline: boolean): ProposalInput {
  const { exchangeId, proposalId, requestId, edits } = raw
  if (
    typeof exchangeId !== 'string' ||
    !EXCHANGE_ID.test(exchangeId) ||
    typeof proposalId !== 'string' ||
    !PROPOSAL_ID.test(proposalId) ||
    requestId !== `${exchangeId}/${proposalId}${decline ? '/decline' : ''}`
  )
    throw new ThreadRequestError('invalid_proposal_request')
  if (
    edits !== undefined &&
    (decline || edits === null || typeof edits !== 'object' || Array.isArray(edits))
  )
    throw new ThreadRequestError('invalid_proposal_edits')
  const result: Record<string, string> = {}
  const limits: Record<string, number> = { title: 200, scope: 4000, acceptance: 4000, text: 8000 }
  for (const [key, value] of Object.entries(object(edits)).sort(([a], [b]) => a.localeCompare(b))) {
    const limit = limits[key]
    const content = typeof limit === 'number' ? boundedString(value, limit) : undefined
    if (!content) throw new ThreadRequestError('invalid_proposal_edits')
    result[key] = content
  }
  return { exchangeId, proposalId, requestId, edits: result }
}

function withEdits(proposal: Proposal, input: ProposalInput) {
  for (const field of Object.keys(input.edits)) {
    if (!Object.hasOwn(proposal, field)) throw new ThreadRequestError('invalid_proposal_edits')
  }
  return { ...proposal, ...input.edits } as Proposal
}

function refuse(reason: string, status: number): never {
  throw new ThreadRequestError(reason, status)
}

function unconfirmed(requestId: string, status = 503) {
  return { status, body: { ok: false, outcome: 'unconfirmed', requestId } }
}

function recordedRefusal(reason: string, status: number) {
  return { status, body: { ok: false, outcome: 'refused', reason } }
}

function accepted(result: Record<string, unknown>) {
  return { status: 200, body: { ok: true, outcome: 'accepted', result } }
}

function declined(input: ProposalInput) {
  return {
    status: 200,
    body: {
      ok: true,
      outcome: 'declined',
      exchangeId: input.exchangeId,
      proposalId: input.proposalId,
    },
  }
}

function partial(task: Record<string, unknown>, reason: string) {
  return {
    status: 200,
    body: {
      ok: false,
      outcome: 'partial_link',
      task: { id: task['id'] },
      link: { ok: false, reason },
    },
  }
}

async function exactTask(work: WorkClient, id: string) {
  const task = await work.wrkq.task.show({ task: id })
  if (task.id !== id || task.kind === 'workstream' || task.state === 'deleted')
    return refuse('task_not_found', 404)
  return task
}

async function taskDisplay(work: WorkClient, id: string): Promise<TaskDisplay> {
  const [task, projects] = await Promise.all([exactTask(work, id), loadWrkqProjectRegistry(work)])
  const project =
    projects
      .filter((row) => task.path.startsWith(`${row.path}/`))
      .sort((a, b) => b.path.length - a.path.length)[0]?.slug ?? null
  return { id: task.id, state: task.state, title: task.title, project }
}

async function validateSources(
  work: WorkClient,
  thread: Thread,
  proposal: Extract<Proposal, { kind: 'create_task' }>
) {
  for (const source of proposal.sources) {
    if (source.kind === 'url') continue
    if (source.kind === 'artifact') {
      if (!(await threadArtifactExists(work, thread, source.ref))) refuse('source_unavailable', 404)
      continue
    }
    await openWorkspaceSource(work, thread, source.kind, source.ref)
  }
  if (proposal.fromThought) {
    const comment = await work.wrkq.comment.show({ id: proposal.fromThought })
    if (
      comment.id !== proposal.fromThought ||
      comment.task !== thread.id ||
      comment.createdByPrincipalRef !== 'agent:lance' ||
      comment.deletedAt
    )
      refuse('thought_not_found', 404)
  }
}

async function captureIntent(
  work: WorkClient,
  thread: Thread,
  proposal: Proposal,
  ownSeat: string | null
) {
  switch (proposal.kind) {
    case 'steer_thread_seat':
      if (!ownSeat) return refuse('bookmark_steer_unavailable', 409)
      return { kind: proposal.kind, text: proposal.text, scope: ownSeat }
    case 'link_task':
      return { kind: proposal.kind, task: await taskDisplay(work, proposal.task) }
    case 'create_task': {
      const project = (await loadWrkqProjectRegistry(work)).find(
        (row) => row.slug === proposal.project
      )
      if (!project) return refuse('project_not_found', 404)
      await validateSources(work, thread, proposal)
      const specification = [
        proposal.acceptance,
        ...(proposal.fromThought ? [`Original thought: ${proposal.fromThought}`] : []),
        ...proposal.sources.map((source) => `${source.label}: ${source.ref}`),
      ].join('\n')
      return {
        kind: proposal.kind,
        project: project.slug,
        inbox: `${project.path}/inbox`,
        title: proposal.title,
        description: proposal.scope,
        specification,
      }
    }
    case 'close':
      return { kind: proposal.kind, outcome: proposal.outcome }
  }
}

function domainRefusal(error: unknown) {
  const code = reason(error)
  // A known domain refusal is distinct from a missing transport result or an
  // internal owner error, either of which can follow a committed effect.
  if (missingThreadRecord(error)) return { status: 404, reason: 'task_not_found' }
  if (code === 'WRKQ_WRONG_STATE' || code === 'WRKQ_WORKSTREAM_CLOSED')
    return { status: 409, reason: 'thread_closed' }
  if (code === 'WRKQ_CONFLICT' || code === 'WRKQ_IDEMPOTENCY_CONFLICT')
    return { status: 409, reason: code.toLowerCase() }
  if (code === 'WRKQ_VALIDATION' || code === 'WRKQ_FORBIDDEN')
    return { status: 400, reason: code.toLowerCase() }
  return undefined
}

async function publishResolution(
  work: WorkClient,
  thread: Thread,
  entries: ExchangeLedger,
  input: ProposalInput,
  note: Extract<LedgerNote, { kind: 'result' | 'refusal' | 'partial' }>,
  uncertainStatus = 503
) {
  const key = exchangeKey(thread, note.kind, input.requestId)
  const saved = await writeNote(work, thread, entries, key, note)
  const observed = saved.row && readNote(saved.row)
  if (!observed || observed.kind !== note.kind) return unconfirmed(input.requestId, uncertainStatus)
  if (observed.kind === 'result') return accepted(observed.result)
  if (observed.kind === 'partial') return partial(observed.task, observed.reason)
  if (observed.kind === 'refusal') return recordedRefusal(observed.reason, observed.status)
  return unconfirmed(input.requestId, uncertainStatus)
}

async function performSteer(
  work: WorkClient,
  thread: Thread,
  entries: ExchangeLedger,
  input: ProposalInput,
  intent: Decision['intent'],
  steer: ReturnType<typeof createThreads>['steerProposal'],
  firstDelivery: boolean
) {
  if (!firstDelivery) return unconfirmed(input.requestId, 200)
  const scope = intent['scope']
  const text = intent['text']
  if (typeof scope !== 'string' || typeof text !== 'string')
    return unconfirmed(input.requestId, 200)
  try {
    const receipt = await steer(
      thread.id,
      scope,
      exchangeKey(thread, 'steer', input.requestId),
      text
    )
    if ('code' in receipt) {
      if (receipt.code !== 'not_submitted') return unconfirmed(input.requestId, 200)
      const detail = object(receipt.detail)
      return publishResolution(
        work,
        thread,
        entries,
        input,
        {
          kind: 'refusal',
          exchangeId: input.exchangeId,
          proposalId: input.proposalId,
          status: 409,
          reason: typeof detail['reason'] === 'string' ? detail['reason'] : receipt.code,
        },
        200
      )
    }
    return publishResolution(
      work,
      thread,
      entries,
      input,
      {
        kind: 'result',
        exchangeId: input.exchangeId,
        proposalId: input.proposalId,
        result: { kind: 'steer_thread_seat', receipt },
      },
      200
    )
  } catch {
    return unconfirmed(input.requestId, 200)
  }
}

async function performTask(
  work: WorkClient,
  thread: Thread,
  entries: ExchangeLedger,
  input: ProposalInput,
  intent: Decision['intent'],
  partialTask?: Record<string, unknown>
) {
  const { exchangeId, proposalId, requestId } = input
  const idempotencyKey = exchangeKey(thread, 'task-effect', requestId)
  let result: Record<string, unknown>
  try {
    if (intent['kind'] === 'link_task' || partialTask) {
      const task = partialTask ?? object(intent['task'])
      if (typeof task['id'] !== 'string') return unconfirmed(requestId)
      const linked = await work.wrkq.workstream.linkTask({
        taskId: task['id'],
        workstreamId: thread.id,
        idempotencyKey: partialTask
          ? exchangeKey(thread, 'link-repair', requestId)
          : idempotencyKey,
      })
      result = { kind: intent['kind'], task, ...linked }
    } else {
      const { inbox, title, description, specification, project } = intent
      if (
        typeof inbox !== 'string' ||
        typeof title !== 'string' ||
        typeof description !== 'string' ||
        typeof specification !== 'string'
      )
        return unconfirmed(requestId)
      const suffix = createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 24)
      const slug =
        title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 40) || 'thread-task'
      const { task, workstream } = await work.wrkq.task.createLinked({
        path: `${inbox}/${slug}-${suffix}`,
        title,
        description,
        specification,
        workstreamId: thread.id,
        idempotencyKey,
      })
      const display = { ...task, project }
      if (!workstream?.covers?.tasks?.includes(task.id))
        return publishResolution(work, thread, entries, input, {
          kind: 'partial',
          exchangeId,
          proposalId,
          task: display,
          reason: 'link_unconfirmed',
        })
      result = { kind: 'create_task', task: display, workstream }
    }
  } catch (error) {
    const refusal = domainRefusal(error)
    if (partialTask) return partial(partialTask, refusal?.reason ?? 'link_unconfirmed')
    if (!refusal) return unconfirmed(requestId)
    return publishResolution(work, thread, entries, input, {
      kind: 'refusal',
      exchangeId,
      proposalId,
      ...refusal,
    })
  }
  return publishResolution(work, thread, entries, input, {
    kind: 'result',
    exchangeId,
    proposalId,
    result,
  })
}

function assertIntentMatches(decision: Decision, input: ProposalInput) {
  if (
    decision.requestId !== input.requestId ||
    JSON.stringify(decision.edits) !== JSON.stringify(input.edits)
  )
    return refuse('proposal_request_conflict', 409)
}

export async function actOnProposal(
  work: WorkClient,
  thread: Thread,
  vesta: string,
  input: ProposalInput,
  decline: boolean,
  steer: ReturnType<typeof createThreads>['steerProposal']
) {
  const { exchangeId, proposalId, requestId } = input
  const view = await readExchanges(work, thread, vesta)
  const proposal = view.exchanges
    .find((item) => item.exchangeId === exchangeId)
    ?.answer?.proposals.find((item) => item.id === proposalId)
  if (!proposal) return refuse('proposal_not_found', 404)
  const publicKey = `${exchangeId}/${proposalId}`
  const key = exchangeKey(thread, 'proposal-decision', publicKey)
  const before = proposalReceipts(view.entries, exchangeId, proposalId)
  if (decline) {
    if (before.declined) return declined(input)
    if (before.result || (before.decision?.kind === 'accept' && !before.refusal))
      return refuse('proposal_acceptance_reserved', 409)
    const saved = await writeNote(
      work,
      thread,
      view.entries,
      before.refusal ? exchangeKey(thread, 'decline-after-refusal', publicKey) : key,
      { kind: 'decline', exchangeId, proposalId }
    )
    if (!saved.row) return unconfirmed(requestId)
    if (readNote(saved.row)?.kind !== 'decline') return refuse('proposal_acceptance_reserved', 409)
    return declined(input)
  }

  if (before.declined) return refuse('proposal_declined', 409)
  const existing = before.decision?.kind === 'accept' ? before.decision : undefined
  if (existing) assertIntentMatches(existing, input)
  if (before.result) return accepted(before.result.result)
  if (before.refusal) return recordedRefusal(before.refusal.reason, before.refusal.status)
  const edited = withEdits(proposal, input)
  if (edited.kind === 'close')
    return {
      status: 200,
      body: { ok: true, outcome: 'prefill', result: { kind: 'close', outcome: edited.outcome } },
    }
  let decision = existing
  let firstDelivery = false
  if (!decision) {
    if (thread.state !== 'open') return refuse('thread_closed', 409)
    const intent = await captureIntent(work, thread, edited, view.ownSeat)
    const saved = await writeNote(work, thread, view.entries, key, {
      kind: 'accept',
      exchangeId,
      proposalId,
      requestId,
      edits: input.edits,
      intent,
    })
    const observed = saved.row && readNote(saved.row)
    if (!observed) return unconfirmed(requestId)
    if (observed.kind === 'decline') return refuse('proposal_declined', 409)
    if (observed.kind !== 'accept') return unconfirmed(requestId)
    assertIntentMatches(observed, input)
    decision = observed
    firstDelivery = saved.created
  }
  // A losing contender can only reconcile. Refresh in case the winner already
  // wrote its resolution, especially for a steer which must never repeat.
  const entries = firstDelivery ? view.entries : await loadExchangeLedger(work, thread)
  const fresh = proposalReceipts(entries, exchangeId, proposalId)
  if (fresh.result) return accepted(fresh.result.result)
  if (fresh.refusal) return recordedRefusal(fresh.refusal.reason, fresh.refusal.status)
  return decision.intent['kind'] === 'steer_thread_seat'
    ? performSteer(work, thread, entries, input, decision.intent, steer, firstDelivery)
    : performTask(
        work,
        thread,
        entries,
        input,
        decision.intent,
        fresh.partial?.task ?? before.partial?.task
      )
}

export async function linkExistingTask(
  work: WorkClient,
  thread: Thread,
  taskId: string,
  requestId: string
) {
  // The owner replays its keyed receipt before checking for an open workstream,
  // so this is also safe when an earlier successful link is retried after close.
  const linked = await work.wrkq.workstream.linkTask({
    workstreamId: thread.id,
    taskId,
    idempotencyKey: exchangeKey(thread, 'link-existing', requestId),
  })
  return { ok: true, ...linked }
}
