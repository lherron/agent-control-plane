import { createHash } from 'node:crypto'
import { type WorkClient, WorkRpcError } from '@wrkq/client'
import { writeLogLine } from 'acp-core'
import type { RouteHandler } from '../routing/route-context.js'
import { contextField, withFeedbackContext } from './app-feedback-target.js'
import { designTarget } from './design-target.js'
import { threadContext } from './thread-context.js'
import {
  LANCE,
  TERMINAL,
  type Thread,
  ThreadRequestError,
  ownerConflict,
  record,
  unlessMissing,
} from './thread-records.js'

type Body = Record<string, unknown>
const extension = { ns: 'acp', kind: 'app', id: 'design-comment' }
function key(task: string) {
  return { ...extension, subject: { task } }
}

export function parseDesignComment(raw: Body) {
  const requestId = contextField(raw, 'requestId')
  const target = contextField(raw, 'target')
  const text = raw['text']
  if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 16384)
    throw new ThreadRequestError('invalid_text')
  const optional = (field: string) =>
    raw[field] === undefined ? undefined : contextField(raw, field)
  const quote = raw['quote']
  if (quote !== undefined && (typeof quote !== 'string' || [...quote].length > 2000))
    throw new ThreadRequestError('invalid_quote')
  const context = {
    page: contextField(raw, 'page'),
    pageTitle: optional('pageTitle'),
    section: optional('section'),
    heading: optional('heading'),
    quote,
    appVersion: contextField(raw, 'appVersion'),
    build: contextField(raw, 'build'),
  }
  const location = [context.pageTitle ?? context.page, context.heading ?? context.section]
    .filter(Boolean)
    .join(' › ')
  const chars = quote && [...quote.replace(/[\r\n\p{Zl}\p{Zp}]+/gu, ' ')]
  const excerpt =
    chars && (chars.length > 120 ? `${chars.slice(0, 119).join('')}…` : chars.join(''))
  const description = withFeedbackContext(
    text,
    `— Vox · ${location}${excerpt ? ` · "${excerpt}"` : ''}`
  )
  const slug = `vox-${createHash('sha256').update(requestId).digest('hex').slice(0, 32)}`
  const signature = createHash('sha256')
    .update(JSON.stringify([target, text, context]))
    .digest('hex')
  return { target, context, description, slug, signature }
}

function comment(task: Thread, context: Body) {
  const { page, pageTitle, section, heading, quote, appVersion, build } = context
  const split = task.description.lastIndexOf('\n\n— Vox · ')
  return {
    id: task.id,
    etag: task.etag,
    state: TERMINAL.has(task.state) ? 'done' : 'open',
    at: task.createdAt,
    text: split < 0 ? task.description : task.description.slice(0, split),
    page,
    pageTitle,
    section,
    heading,
    quote,
    appVersion,
    build,
  }
}

async function listComments(work: WorkClient, owner: string, page: string) {
  const tasks = new Map<string, Thread>()
  let cursor: string | undefined
  do {
    const batch = await work.wrkq.task.list({
      subtaskOwner: owner,
      subtasks: true,
      limit: 200,
      ...(cursor ? { cursor } : {}),
    })
    for (const row of batch.items) if (row.subtaskOwner === owner) tasks.set(row.id, row)
    cursor = batch.nextCursor
  } while (cursor)
  const contexts = new Map<string, Body>()
  do {
    const batch = await work.wrkq.ext.listView({
      ns: extension.ns,
      kind: extension.kind,
      limit: 500,
      ...(cursor ? { cursor } : {}),
    })
    for (const row of batch.items)
      if (row.id === extension.id && row.subject.type === 'task' && tasks.has(row.subject.id))
        contexts.set(row.subject.id, row.body)
    cursor = batch.nextCursor
  } while (cursor)
  const openCounts = new Map<string, number>()
  const comments = []
  for (const task of tasks.values()) {
    const context = contexts.get(task.id)
    if (!context || typeof context['page'] !== 'string') continue
    const item = comment(task, context)
    const name = context['page']
    openCounts.set(name, (openCounts.get(name) ?? 0) + (item.state === 'open' ? 1 : 0))
    if (name === page) comments.push(item)
  }
  return { comments, openCounts: Object.fromEntries(openCounts) }
}

async function createComment(
  work: WorkClient,
  owner: string,
  input: ReturnType<typeof parseDesignComment>
) {
  const { slug, signature, description, context } = input
  const id = `${owner}.${slug}`
  const label = `vox-request-${signature.slice(0, 32)}`
  let task = await unlessMissing(work.wrkq.task.show({ task: id }))
  if (!task) {
    try {
      task = await work.wrkq.task.create({
        principalRef: LANCE,
        subtaskOwner: owner,
        slug,
        title: `Vox · ${context.pageTitle ?? context.page}`,
        description,
        labels: [label],
      })
    } catch (error) {
      if (!ownerConflict(error)) throw error
      task = await work.wrkq.task.show({ task: id })
    }
  }
  if (task.subtaskOwner !== owner || !task.labels.includes(label))
    throw new ThreadRequestError('request_id_conflict', 409)
  // The named task is durable even if the extension write never ran.
  const existing = await unlessMissing(work.wrkq.ext.show(key(id)))
  if (existing) return comment(task, existing.ext.body)
  try {
    await work.wrkq.ext.put({ ...key(id), body: context, principalRef: LANCE, ifMatch: 0 })
  } catch (error) {
    if (!ownerConflict(error)) throw error
    return comment(task, (await work.wrkq.ext.show(key(id))).ext.body)
  }
  return comment(task, context)
}

async function patchComment(work: WorkClient, owner: string, id: string, raw: Body) {
  const { state, expectEtag } = raw
  if (
    (state !== 'open' && state !== 'done') ||
    typeof expectEtag !== 'number' ||
    !Number.isSafeInteger(expectEtag) ||
    expectEtag < 1
  )
    throw new ThreadRequestError('invalid_patch')
  const missing = () => new ThreadRequestError('comment_not_found', 404)
  if (!id.startsWith(`${owner}.`) || !/^T-\d+\.[A-Za-z0-9_-]+$/.test(id)) throw missing()
  let task = await unlessMissing(work.wrkq.task.show({ task: id }))
  if (!task || task.subtaskOwner !== owner) throw missing()
  const context = (await unlessMissing(work.wrkq.ext.show(key(id))))?.ext.body
  if (!context || typeof context['page'] !== 'string') throw missing()
  if (task.etag === expectEtag && comment(task, context).state !== state) {
    try {
      task = await work.wrkq.task.update({
        actor: LANCE,
        task: id,
        expectEtag,
        patch: { state: state === 'done' ? 'completed' : 'open' },
      })
    } catch (error) {
      if (!ownerConflict(error)) throw error
      task = await work.wrkq.task.show({ task: id })
    }
  }
  const current = comment(task, context)
  return current.state === state
    ? reply({ ok: true, comment: current })
    : reply({ ok: false, code: 'etag_conflict', comment: current }, 409)
}

function reply(body: Body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
}

export const handleDesignComments: RouteHandler = async ({ request, url, deps, params }) => {
  try {
    const raw = request.method === 'GET' ? {} : record(await request.json().catch(() => null))
    const work = await threadContext(deps).client()
    const { owner, target, threadTitle } = await designTarget(work, params['project'] ?? '')
    if (request.method === 'GET') {
      const page = contextField({ page: url.searchParams.get('page') }, 'page')
      return reply({ ok: true, target, threadTitle, ...(await listComments(work, owner, page)) })
    }
    if (request.method === 'PATCH') return await patchComment(work, owner, params['id'] ?? '', raw)
    const input = parseDesignComment(raw)
    if (input.target !== target)
      return reply({ ok: false, code: 'design_thread_changed', threadTitle }, 409)
    return reply({ ok: true, comment: await createComment(work, owner, input) })
  } catch (error) {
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
        project: params['project'],
        operation: `${request.method} comments`,
        outcome: 'design_unavailable',
        reason,
      },
    })
    return reply({ ok: false, code: 'design_unavailable' }, 503)
  }
}
