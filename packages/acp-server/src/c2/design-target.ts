import { createHash } from 'node:crypto'
import { type WorkClient, WorkRpcError } from '@wrkq/client'
import { writeLogLine } from 'acp-core'
import { parseScopeRef } from 'agent-scope'
import type { RouteHandler } from '../routing/route-context.js'
import { handleMobileThreadOpen } from './mobile-thread-routes.js'
import { seatRecord } from './thread-bindings.js'
import { threadContext } from './thread-context.js'
import { TERMINAL, ThreadRequestError, coveredTaskIds, unlessMissing } from './thread-records.js'

function closed() {
  return new ThreadRequestError('no_open_design_thread', 404)
}

export async function designThread(work: WorkClient, slug: string) {
  const project = await work.wrkq.container.show({ project: slug })
  if (project.kind !== 'project' || project.path !== slug) throw new Error('invalid_project')
  const registration = await unlessMissing(
    work.wrkq.ext.show({
      subject: { container: project.id },
      ns: 'acp',
      kind: 'app',
      id: 'design-thread',
    })
  )
  if (!registration) throw closed()
  const { v, workstreamId, commentsTask } = registration.ext.body
  if (v !== 1 || typeof workstreamId !== 'string' || !/^W-\d{5,}$/.test(workstreamId))
    throw new Error('invalid_registration')
  const thread = await work.wrkq.task.show({ task: workstreamId })
  if (thread.kind !== 'workstream') throw new Error('invalid_workstream')
  if (thread.state !== 'open') throw closed()
  const seat = await seatRecord(work, thread.id)
  if (!seat || parseScopeRef(seat).projectId !== slug) throw new Error('invalid_design_binding')
  return { project, thread, commentsTask }
}

export async function designTarget(work: WorkClient, slug: string) {
  const { project, thread, commentsTask } = await designThread(work, slug)
  if (typeof commentsTask !== 'string' || !/^T-\d{5,}$/.test(commentsTask))
    throw new Error('invalid_registration')
  const task = await work.wrkq.task.show({ task: commentsTask })
  if (task.projectUuid !== project.uuid || !coveredTaskIds(thread).includes(task.id))
    throw new Error('invalid_design_binding')
  if (TERMINAL.has(task.state)) throw closed()
  const target = createHash('sha256')
    .update(JSON.stringify([thread.uuid, task.uuid]))
    .digest('base64url')
  return { target, threadTitle: thread.title, owner: task.id }
}
export function reply(body: object, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
}

export function designFailure(error: unknown, project: string, operation: string) {
  if (error instanceof ThreadRequestError)
    return reply({ ok: false, code: error.message }, error.status)
  // Owner error messages can include input. Only emit known codes.
  const reason =
    error instanceof WorkRpcError
      ? (error.domainCode ?? 'wrkq_unavailable')
      : error instanceof Error &&
          [
            'invalid_project',
            'invalid_registration',
            'invalid_workstream',
            'invalid_design_binding',
            'human_work_client_unavailable',
          ].includes(error.message)
        ? error.message
        : 'owner_unavailable'
  writeLogLine({
    level: 'error',
    component: 'app-design',
    event: 'design.unavailable',
    data: {
      project,
      operation,
      outcome: 'design_unavailable',
      reason,
    },
  })
  return reply({ ok: false, code: 'design_unavailable' }, 503)
}

export const handleDesignOpen: RouteHandler = async (context) => {
  const project = context.params['project'] ?? ''
  try {
    const { thread } = await designThread(await threadContext(context.deps).client(), project)
    return handleMobileThreadOpen({ ...context, params: { id: thread.id } })
  } catch (error) {
    return designFailure(error, project, 'POST open')
  }
}
