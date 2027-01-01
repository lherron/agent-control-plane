import { createHash } from 'node:crypto'
import { WorkRpcError } from '@wrkq/client'
import { writeLogLine } from 'acp-core'
import type { RouteHandler } from '../routing/route-context.js'
import { callThreadTarget } from '../seat-restart-client.js'
import { handleMobileThreadOpen } from './mobile-thread-routes.js'
import { ThreadRequestError } from './thread-records.js'

class DesignUnavailable extends Error {}

function refuse(reason: string): never {
  if (reason === 'no_open_design_thread') throw new ThreadRequestError(reason, 404)
  throw new DesignUnavailable(reason)
}

/** The open thread for an app's design, as the kernel's c2 module names it. */
async function designThread(slug: string) {
  const target = await callThreadTarget(slug, 'design')
  return target.refusal === undefined ? target : refuse(target.refusal)
}

/** Where its comments go. `target` changes when the thread or its comments task does. */
export async function designTarget(slug: string) {
  const { threadUuid, title, commentsTask, commentsTaskUuid, commentsRefusal } =
    await designThread(slug)
  if (!commentsTask || !commentsTaskUuid) return refuse(commentsRefusal ?? 'design_unavailable')
  const target = createHash('sha256')
    .update(JSON.stringify([threadUuid, commentsTaskUuid]))
    .digest('base64url')
  return { target, threadTitle: title, owner: commentsTask }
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
      : error instanceof DesignUnavailable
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
    const { threadId } = await designThread(project)
    return handleMobileThreadOpen({ ...context, params: { id: threadId } })
  } catch (error) {
    return designFailure(error, project, 'POST open')
  }
}
