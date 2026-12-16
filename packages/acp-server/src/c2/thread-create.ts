/** Creating a thread: the desktop composer's own-seat or bookmark create and the mobile Vesta create. */
import { createHash } from 'node:crypto'
import { type WorkClient, WorkRpcError } from '@wrkq/client'
import type { MobileImageInputStore } from '../mobile-image-input-store.js'
import { confirmFixture, fixtureMarkFor, readSeatRecord } from './thread-bindings.js'
import { bindBookmark, preflightSeat } from './thread-bookmarks.js'
import { localProjects, threadAgents } from './thread-composer.js'
import type { ThreadContext } from './thread-context.js'
import { THREAD_FIXTURE_LABEL, workspaceExtension } from './thread-extensions.js'
import { createImageWorkstream } from './thread-note-images.js'
import {
  LANCE,
  type Thread,
  ThreadRequestError,
  missingThreadRecord,
  readThread,
  reason,
} from './thread-records.js'
import { startThreadSeat } from './thread-seat-start.js'
import { sequenceThread } from './thread-sequence.js'

function createPath(title: string, submitSlug: string) {
  const prefix = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40)
  return `c2/threads/${prefix || 'thread'}-${submitSlug}`
}
function mobileCreateMismatch(error: unknown, key: string): boolean {
  return (
    error instanceof WorkRpcError &&
    error.method === 'wrkq.task.create' &&
    error.domainCode === 'WRKQ_CONFLICT' &&
    error.data?.['idempotencyKey'] === key
  )
}

/** Mark a freshly created fixture; a non-null result is the create's final answer. */
async function prepareCreatedFixture(work: WorkClient, thread: Thread, purpose: string) {
  try {
    if (!thread.labels.includes(THREAD_FIXTURE_LABEL)) throw new Error('fixture_label_unconfirmed')
    await confirmFixture(work, thread, purpose)
    return (await readThread(work, thread.id)).state === 'open'
      ? null
      : { ok: true, created: true, outcome: 'created', threadId: thread.id }
  } catch (error) {
    return {
      ok: false,
      created: true,
      threadId: thread.id,
      outcome: 'fixture_mark_refused',
      reason: reason(error),
    }
  }
}
/** A legacy replay never writes the mark; it only confirms the one already there. */
async function verifyLegacyFixture(work: WorkClient, thread: Thread, purpose: string) {
  const mark = await workspaceExtension(work, thread.id, 'fixture')
  if (!mark)
    return {
      ok: false,
      created: true,
      threadId: thread.id,
      outcome: 'fixture_mark_refused',
      reason: 'fixture_mark_unconfirmed',
    }
  if (!fixtureMarkFor(mark, purpose)) throw new ThreadRequestError('fixture_mark_conflict', 409)
  return null
}

/** Record the thread's own seat, then start it unless the thread already closed. */
async function finishOwnedCreate(
  ctx: ThreadContext,
  work: WorkClient,
  thread: Thread,
  scope: string,
  requestKey: string,
  { mobileInitial = false, coverageFromOwner = false, fixture = false } = {}
) {
  const matchesBinding = async () => {
    const saved = await readSeatRecord(work, thread.id)
    return (
      saved?.scope === scope &&
      (!mobileInitial || (saved.mobileInitial && saved.coverageFromOwner === coverageFromOwner))
    )
  }
  try {
    if (!(await matchesBinding()))
      await work.wrkq.ext.put({
        subject: { task: thread.id },
        ns: 'acp',
        kind: 'thread',
        id: 'seat',
        body: {
          scopeRef: scope,
          ...(mobileInitial ? { mobileInitial: true } : {}),
          ...(coverageFromOwner ? { coverageFromOwner: true } : {}),
        },
        ifMatch: 0,
        principalRef: LANCE,
      })
  } catch (error) {
    if (!mobileInitial || !(await matchesBinding().catch(() => false))) {
      return {
        ok: false,
        created: true,
        threadId: thread.id,
        outcome: 'seat_record_refused',
        reason: reason(error),
      }
    }
  }
  if (!mobileInitial && !fixture) return startThreadSeat(ctx, thread, scope, requestKey)

  try {
    const current = await readThread(work, thread.id)
    if (current.state === 'open')
      return startThreadSeat(ctx, thread, scope, requestKey, {
        mobileInitial: true,
        coverageFromOwner,
      })
    return {
      ok: true,
      created: true,
      outcome: 'created',
      threadId: thread.id,
      seatScopeRef: scope,
    }
  } catch (error) {
    return {
      ok: false,
      created: true,
      threadId: thread.id,
      seatScopeRef: scope,
      outcome: 'unknown_outcome',
      reason: reason(error),
    }
  }
}

/** Mobile create: a C2 Vesta seat owns the thread; legacy replays rebuild a covered create. */
export async function createMobileThread(
  ctx: ThreadContext,
  {
    requestId,
    title,
    note,
    routedProject,
    selectors,
    fixture,
    uploadIds = [],
    imageStore,
  }: {
    requestId: string
    title: string
    note: string
    routedProject?: string
    selectors?: { project: string; agent: string }
    fixture?: { purpose: string }
    uploadIds?: string[]
    imageStore?: MobileImageInputStore | undefined
  }
) {
  const work = await ctx.client()
  const key = createHash('sha256')
    .update(`mobile-thread-create:${requestId}`)
    .digest('hex')
    .slice(0, 32)
  // wrkq signs the create parameters. Include the form, selectors and fixture
  // purpose in the path so owner replay also covers fields outside task.create.
  const signature = createHash('sha256')
    .update(
      JSON.stringify([
        key,
        title,
        note,
        selectors?.project,
        selectors?.agent,
        fixture?.purpose,
        ...(uploadIds.length ? [uploadIds] : []),
      ])
    )
    .digest('hex')
    .slice(0, 32)
  const covered = routedProject
    ? (await work.wrkq.project.listView({ limit: 500 })).items.find((p) => p.slug === routedProject)
    : undefined
  if (routedProject && !covered) throw new ThreadRequestError('project_unknown')
  const input = {
    ...(covered ? { covers: { container: covered.id } } : {}),
    title,
    kind: 'workstream' as const,
    state: 'open' as const,
    assigneePrincipalRef: LANCE,
    ...(fixture ? { labels: [THREAD_FIXTURE_LABEL] } : {}),
    principalRef: LANCE,
    idempotencyKey: key,
  }
  let thread: Thread
  let project = routedProject ?? 'c2'
  let agent = 'vesta'
  let coverageFromOwner = true
  if (uploadIds.length) {
    thread = await createImageWorkstream(
      work,
      imageStore,
      { ...input, path: createPath(title, `mobile-${signature}`), description: note },
      { requestId, signature, uploadIds },
      async (row) => {
        if (fixture) await confirmFixture(work, row, fixture.purpose)
      }
    )
    return sequenceThread(ctx.hrc ?? work, thread.id, () =>
      finishOwnedCreate(
        ctx,
        work,
        thread,
        `agent:vesta:project:${project}:task:${thread.id}`,
        key,
        {
          mobileInitial: true,
          coverageFromOwner: true,
        }
      )
    )
  }
  try {
    thread = await work.wrkq.task.create({
      ...input,
      path: createPath(title, `mobile-${signature}`),
      description: note,
    })
  } catch (error) {
    if (!selectors || !mobileCreateMismatch(error, key)) throw error
    const registry = await work.wrkq.project.listView({ limit: 500 })
    const covered = registry.items.find((entry) => entry.slug === selectors.project)
    if (!covered) throw error
    // This key already has a receipt. Reconstruct the old owner input
    // independently of today's local placement and agent picker.
    const submitSlug = createHash('sha256')
      .update(JSON.stringify([key, selectors.agent]))
      .digest('hex')
      .slice(0, 32)
    thread = await work.wrkq.task.create({
      ...input,
      path: createPath(title, submitSlug),
      description: note || title,
      covers: { container: covered.id },
    })
    project = selectors.project
    agent = selectors.agent
    coverageFromOwner = false
  }
  return sequenceThread(ctx.hrc ?? work, thread.id, async () => {
    if (fixture) {
      const result = coverageFromOwner
        ? await prepareCreatedFixture(work, thread, fixture.purpose)
        : await verifyLegacyFixture(work, thread, fixture.purpose)
      if (result) return result
      if (!coverageFromOwner && (await readThread(work, thread.id)).state !== 'open')
        return { ok: true, created: true, outcome: 'created', threadId: thread.id }
    }
    const scope = `agent:${agent}:project:${project}:task:${thread.id}`
    return finishOwnedCreate(ctx, work, thread, scope, key, {
      mobileInitial: true,
      coverageFromOwner,
    })
  })
}

/** Desktop create: an own seat from a prompt, a bookmark on a standing seat, or neither. */
export async function createThread(
  ctx: ThreadContext,
  body: {
    requestId: string
    project?: string
    agent?: string
    prompt?: string
    title?: string
    seat?: string | null
    fixture?: { purpose: string }
  }
) {
  const work = await ctx.client()
  const own = body.prompt !== undefined
  const project = body.seat ? body.seat.split(':')[3] : body.project
  if (!project) throw new ThreadRequestError('project_required')
  if (!body.seat && !(await localProjects(ctx)).some((p) => p.projectId === project))
    throw new ThreadRequestError('project_not_local')
  if (
    own &&
    (!body.agent ||
      !(await threadAgents(ctx, project)).roster.some((a) => a.agentId === body.agent))
  )
    throw new ThreadRequestError('agent_required')
  const title = own
    ? body.prompt?.trim().split(/\s+/).slice(0, 10).join(' ').slice(0, 100)
    : body.title?.trim()
  if (!title) throw new ThreadRequestError('title_or_prompt_required')
  // Lossless base36 encoding keeps the complete submit identity inside wrkq's slug limit.
  const submitSlug = BigInt(`0x${Buffer.from(body.requestId).toString('hex')}`).toString(36)
  const path = createPath(title, submitSlug)
  if (own && body.seat) throw new ThreadRequestError('own_seat_and_bookmark_are_exclusive')
  let existingId: string | undefined
  if (body.seat) {
    try {
      existingId = (await work.wrkq.task.show({ task: path })).id
    } catch (error) {
      if (!missingThreadRecord(error)) throw error
    }
  }
  let newWorkEtag: number | undefined
  if (body.seat) {
    const check = await preflightSeat(ctx, body.seat, existingId)
    newWorkEtag = check.seat?.workEtag
    if (check.conflict)
      return {
        ok: false,
        outcome: 'seat_refused',
        reason: 'seat_on_open_thread',
        thread: check.conflict,
      }
  }
  const registryProjects = await work.wrkq.project.listView({ limit: 500 })
  const covered = registryProjects.items.find((p) => p.slug === project)
  if (!covered) throw new ThreadRequestError('project_unknown')
  const thread = await work.wrkq.task.create({
    path,
    title,
    description: body.prompt ?? '',
    kind: 'workstream',
    state: 'open',
    assigneePrincipalRef: LANCE,
    covers: { container: covered.id },
    ...(body.fixture ? { labels: [THREAD_FIXTURE_LABEL] } : {}),
    principalRef: LANCE,
    idempotencyKey: body.requestId,
  })
  if (body.fixture) {
    const result = await prepareCreatedFixture(work, thread, body.fixture.purpose)
    if (result) return result
  }
  if (own) {
    const scope = `agent:${body.agent}:project:${project}:task:${thread.id}`
    return finishOwnedCreate(ctx, work, thread, scope, body.requestId, {
      fixture: Boolean(body.fixture),
    })
  }
  if (body.seat) {
    try {
      await bindBookmark(
        ctx,
        work,
        thread.id,
        body.seat,
        newWorkEtag,
        `Lance put this seat on thread ${thread.id}: ${title}.`,
        `${body.requestId}:bind`
      )
    } catch (error) {
      return {
        ok: false,
        created: true,
        threadId: thread.id,
        outcome: 'seat_refused',
        reason: reason(error),
      }
    }
  }
  return { ok: true, created: true, outcome: 'created', threadId: thread.id }
}
