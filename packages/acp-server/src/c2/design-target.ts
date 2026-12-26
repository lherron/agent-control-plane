import { createHash } from 'node:crypto'
import type { WorkClient } from '@wrkq/client'
import { parseScopeRef } from 'agent-scope'
import { seatRecord } from './thread-bindings.js'
import { TERMINAL, ThreadRequestError, coveredTaskIds, unlessMissing } from './thread-records.js'

export async function designTarget(work: WorkClient, slug: string) {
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
  const closed = () => new ThreadRequestError('no_open_design_thread', 404)
  if (!registration) throw closed()
  const { v, workstreamId, commentsTask } = registration.ext.body
  if (
    v !== 1 ||
    typeof workstreamId !== 'string' ||
    !/^W-\d{5,}$/.test(workstreamId) ||
    typeof commentsTask !== 'string' ||
    !/^T-\d{5,}$/.test(commentsTask)
  )
    throw new Error('invalid_registration')
  const thread = await work.wrkq.task.show({ task: workstreamId })
  if (thread.kind !== 'workstream') throw new Error('invalid_workstream')
  if (thread.state !== 'open') throw closed()
  const [seat, task] = await Promise.all([
    seatRecord(work, thread.id),
    work.wrkq.task.show({ task: commentsTask }),
  ])
  if (
    !seat ||
    parseScopeRef(seat).projectId !== slug ||
    task.projectUuid !== project.uuid ||
    !coveredTaskIds(thread).includes(task.id)
  )
    throw new Error('invalid_design_binding')
  if (TERMINAL.has(task.state)) throw closed()
  const target = createHash('sha256')
    .update(JSON.stringify([thread.uuid, task.uuid]))
    .digest('base64url')
  return { target, threadTitle: thread.title, owner: task.id }
}
