import type { WorkClient } from '@wrkq/client'
import { writeLogLine } from 'acp-core'
import { formatScopeHandle, formatScopeRef, parseScopeHandle, parseScopeRef } from 'agent-scope'
import { type HrcRuntimeSnapshot, isTerminalRuntimeStatus } from 'hrc-core'
import { loadWrkqProjectRegistry } from '../handlers/agent-inspection.js'
import { callWorkstreamSeats } from '../seat-restart-client.js'
import type { ThreadsDeps } from './thread-context.js'
import { loadThreadEvidence, outputText } from './thread-extensions.js'
import { readThreadSeatInventory } from './thread-projection.js'
import {
  type Thread,
  ThreadRequestError,
  coveredTaskIds,
  list,
  record,
  unlessMissing,
} from './thread-records.js'
import { taskRecord } from './thread-task-reports.js'
import { normalizeAt } from './thread-timeline.js'
import { parseWorkspaceSource } from './thread-workspace-sources.js'
import { taskProject } from './thread-workspace-timeline.js'

async function assignments(work: WorkClient, task: string) {
  const roles = new Map<string, string>()
  let cursor: string | undefined
  do {
    const page = await work.wrkq.ext.listView({
      subject: { task },
      ns: 'dispatch',
      kind: 'assignment',
      ...(cursor && { cursor }),
    })
    for (const row of page.items) {
      const handle = row.body['seat']
      if (typeof handle === 'string') roles.set(formatScopeRef(parseScopeHandle(handle)), row.id)
    }
    if (page.nextCursor && page.nextCursor === cursor) throw new Error('extension_cursor_repeated')
    cursor = page.nextCursor
  } while (cursor)
  return roles
}

function text(value: unknown) {
  return typeof value === 'string' && value ? value : null
}

/** One live runtime for each scope: the main lane's, then the newest generation. */
function liveRuntimes(rows: readonly HrcRuntimeSnapshot[]) {
  const runtimes = new Map<string, HrcRuntimeSnapshot>()
  for (const runtime of rows) {
    if (isTerminalRuntimeStatus(runtime.status)) continue
    const prior = runtimes.get(runtime.scopeRef)
    if (
      !prior ||
      (prior.laneRef !== 'main' && runtime.laneRef === 'main') ||
      (prior.laneRef === runtime.laneRef && prior.generation < runtime.generation)
    )
      runtimes.set(runtime.scopeRef, runtime)
  }
  return runtimes
}

/** The task's results stored under the thread, newest first, whether or not it is finished. */
async function taskResults(work: WorkClient, thread: Thread, id: string) {
  const { outputs } = await loadThreadEvidence(work, thread)
  return outputs
    .filter((output) => output.task === id)
    .sort((a, b) => b.reportedAt.localeCompare(a.reportedAt))
    .map(({ build: _build, ...output }) => ({
      ...output,
      sources: output.sources.flatMap((value) => {
        const source = parseWorkspaceSource(value)
        return source && source.kind !== 'revision'
          ? [{ ...source, label: outputText(source.label) }]
          : []
      }),
    }))
}

async function taskSeats(deps: ThreadsDeps, work: WorkClient, threadId: string, task: Thread) {
  const [roster, roles] = await Promise.all([
    (deps.workstreamSeats ?? callWorkstreamSeats)(threadId),
    assignments(work, task.id),
  ])
  if (roster.reason) throw new Error(roster.reason)
  const scopes = new Set(roles.keys())
  if (task.claimedScope) scopes.add(task.claimedScope)
  const seats = new Map<string, Record<string, unknown>>()
  for (const seat of roster.seats.map(record)) {
    const scope = text(seat['scopeRef'])
    if (!scope) continue
    seats.set(scope, seat)
    if (
      scope.endsWith(`:task:${task.id}`) ||
      list(seat['ties'])
        .map(record)
        .some(
          (tie) =>
            tie['subject'] === task.id && ['scope', 'work', 'claim'].includes(String(tie['via']))
        )
    )
      scopes.add(scope)
  }
  // Older kernels omit runtimeStatus. An explicit null is authoritative.
  const needsInventory = [...scopes].some(
    (scope) => seats.get(scope)?.['runtimeStatus'] === undefined
  )
  const inventory =
    needsInventory && deps.hrcClient ? await readThreadSeatInventory(deps.hrcClient) : undefined
  const runtimes = liveRuntimes(inventory?.runtimes ?? [])
  return [...scopes]
    .map((scopeRef) => {
      const seat = seats.get(scopeRef)
      const node =
        text(seat?.['node']) ?? (scopeRef === task.claimedScope ? task.claimedNode : null)
      const runtime = !node || node === inventory?.nodeId ? runtimes.get(scopeRef) : undefined
      return {
        scopeRef,
        handle: formatScopeHandle(parseScopeRef(scopeRef)),
        node: node ?? (runtime ? inventory?.nodeId : null) ?? null,
        role: roles.get(scopeRef) ?? null,
        runtimeStatus:
          seat?.['runtimeStatus'] === undefined
            ? (runtime?.status ?? null)
            : text(seat['runtimeStatus']),
        lastActivityAt: text(seat?.['lastActivityAt']) ?? runtime?.lastActivityAt ?? null,
      }
    })
    .sort(
      (a, b) =>
        Number(!!b.runtimeStatus) - Number(!!a.runtimeStatus) ||
        (Date.parse(b.lastActivityAt ?? '') || 0) - (Date.parse(a.lastActivityAt ?? '') || 0)
    )
}

type TaskView = {
  id: string
  resolution?: string
  comments?: { id: string; principal_ref?: string; created_at: string; body: string }[]
}

export async function workspaceTask(
  deps: ThreadsDeps,
  work: WorkClient,
  thread: Thread,
  id: string
) {
  const missing = new ThreadRequestError('task_not_found', 404)
  if (!id.startsWith('T-') || !coveredTaskIds(thread).includes(id)) throw missing
  const task = await taskRecord(work, id)
  if (!task || task.kind === 'workstream' || task.state === 'deleted') throw missing
  // The owner's cat view includes resolution and the full non-deleted comment count.
  const [view, projects, results, seats] = await Promise.all([
    unlessMissing(work.call<TaskView>('wrkq.task.catView', { task: id, includeComments: true })),
    loadWrkqProjectRegistry(work),
    taskResults(work, thread, id),
    taskSeats(deps, work, thread.id, task).catch((error: unknown) => {
      writeLogLine(
        {
          level: 'warn',
          component: 'acp-c2',
          event: 'thread.task.seats.unavailable',
          data: {
            threadId: thread.id,
            taskId: id,
            reason: error instanceof Error ? error.message : String(error),
          },
        },
        'stdout'
      )
      return null
    }),
  ])
  if (view?.id !== id) throw missing
  const comments = view.comments ?? []
  return {
    ok: true,
    task: {
      id,
      title: task.title,
      state: task.state,
      kind: task.kind,
      project: taskProject(task.path, projects),
      priority: task.priority,
      description: task.description || null,
      specification: task.specification || null,
      outcome: task.outcome || null,
      resolution: view.resolution || null,
      labels: task.labels ?? [],
      assignee: task.assigneePrincipalRef ?? null,
      requestedBy: task.requesterPrincipalRef ?? null,
      createdBy: task.createdByPrincipalRef ?? null,
      claimedBy: task.claimedScope ?? null,
      claimedAt: task.claimedAt || null,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      completedAt: task.completedAt || null,
      dueAt: task.dueAt || null,
      seats,
      results,
      comments: {
        total: comments.length,
        items: comments
          .slice(-20)
          .reverse()
          .map((c) => ({
            id: c.id,
            author: c.principal_ref ?? null,
            at: normalizeAt(c.created_at),
            body: c.body,
          })),
      },
    },
  }
}
