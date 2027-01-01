/** Creating a thread: what ACP checks and attaches around the kernel's own create. */
import { createHash } from 'node:crypto'
import type { MobileImageInputStore } from '../mobile-image-input-store.js'
import { localProjects, threadAgents } from './thread-composer.js'
import type { ThreadContext } from './thread-context.js'
import { attachNoteImages } from './thread-note-images.js'
import { ThreadRequestError } from './thread-records.js'
import { type Created, openThread, threadRequest } from './thread-requests.js'

type Fixture = { purpose: string }

const sha32 = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32)

const create = (args: { requestId: string } & Record<string, unknown>, deadline: number) =>
  threadRequest<Created>('create', args, deadline)

/** Mobile create: a C2 Vesta seat owns the thread, and its photos are attached before she starts. */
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
    fixture?: Fixture
    uploadIds?: string[]
    imageStore?: MobileImageInputStore | undefined
  },
  deadline: number
): Promise<Created> {
  const form = { requestId, form: 'mobile', title, note, routedProject, selectors, fixture }
  if (!uploadIds.length) return create(form, deadline)

  const key = sha32(`mobile-thread-create:${requestId}`)
  const fingerprint = sha32(
    JSON.stringify([
      key,
      title,
      note,
      selectors?.project,
      selectors?.agent,
      fixture?.purpose,
      uploadIds,
    ])
  )
  const made = await attachNoteImages(
    await ctx.client(),
    imageStore,
    { requestId, key, fingerprint, uploadIds },
    () => create({ ...form, uploadIds, startSeat: false }, deadline)
  )
  // Each part is safe to repeat, so a request that stopped halfway goes on from here.
  const { session: _, ...opened } = await openThread(
    made.threadId,
    `${requestId}:open`,
    deadline
  ).catch((): Created & { session?: never } => ({
    ok: false,
    outcome: 'unknown_outcome',
    reason: 'initial_admission_unconfirmed',
  }))
  const running = opened.outcome === 'already_running' || opened.outcome === 'resumed'
  if (running) return { ...made, started: true }
  // Closed again before its seat started.
  if (opened.reason === 'thread_closed') return made
  return { ...made, ...opened }
}

/** Desktop create: an own seat from a prompt, a bookmark on a standing seat, or neither. */
export async function createThread(
  ctx: ThreadContext,
  {
    requestId,
    project,
    agent,
    prompt,
    title,
    seat,
    fixture,
  }: {
    requestId: string
    project?: string
    agent?: string
    prompt?: string
    title?: string
    seat?: string | null
    fixture?: Fixture
  },
  deadline: number
): Promise<Created> {
  const home = seat ? seat.split(':')[3] : project
  if (!home) throw new ThreadRequestError('project_required')
  if (!seat && !(await localProjects(ctx)).some((p) => p.projectId === home))
    throw new ThreadRequestError('project_not_local')
  if (
    prompt !== undefined &&
    (!agent || !(await threadAgents(ctx, home)).roster.some((a) => a.agentId === agent))
  )
    throw new ThreadRequestError('agent_required')
  return create(
    { requestId, form: 'desktop', project, agent, prompt, title, seat: seat || undefined, fixture },
    deadline
  )
}
