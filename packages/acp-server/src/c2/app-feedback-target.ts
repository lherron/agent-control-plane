import type { WorkClient } from '@wrkq/client'
import { callThreadTarget } from '../seat-restart-client.js'
import { ThreadRequestError, readThread } from './thread-records.js'

export class NoOpenFeedbackThread extends ThreadRequestError {
  constructor(readonly projectTitle: string) {
    super('no_open_feedback_thread', 404)
  }
}

const unavailable = () => new ThreadRequestError('feedback_target_unavailable', 503)

/** The open thread that takes an app's feedback, as the kernel's c2 module names it. */
export async function appFeedbackTarget(slug: string) {
  const target = await callThreadTarget(slug, 'feedback').catch(() => {
    throw unavailable()
  })
  const projectTitle = slug === 'hrc-ios' ? 'HRC Mobile' : target.projectTitle
  if (target.refusal === 'no_open_feedback_thread') throw new NoOpenFeedbackThread(projectTitle)
  if (target.refusal !== undefined) throw unavailable()
  return { threadId: target.threadId, title: target.title, projectTitle }
}

/** That thread's record and the project whose id keys the saved thought. */
export async function readAppFeedbackThread(work: WorkClient, slug: string) {
  const { threadId, projectTitle } = await appFeedbackTarget(slug)
  try {
    const [thread, project] = await Promise.all([
      readThread(work, threadId),
      work.wrkq.container.show({ project: slug }),
    ])
    return { thread, projectId: project.id, projectTitle }
  } catch {
    throw unavailable()
  }
}

export function contextField(raw: Record<string, unknown>, field: string): string {
  const value = raw[field]
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed && trimmed.length <= 120 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)) return trimmed
  }
  throw new ThreadRequestError(`invalid_${field}`)
}

const contextLine = /(?:^|\n\n)(— [^\n]+ · [^\n]+ · [^\n]+ \([^\n]+\))$/

/** Lance's words and the context line ACP appended to a feedback thought, if it has one. */
export function splitFeedbackContext(body: string): { words: string; context?: string } {
  const match = contextLine.exec(body)
  return match?.[1] ? { words: body.slice(0, match.index), context: match[1] } : { words: body }
}

export function withFeedbackContext(words: string, context: string): string {
  return words.trim() ? `${words.trimEnd()}\n\n${context}` : context
}

export function formatAppFeedbackBody(
  raw: Record<string, unknown>,
  body: string,
  projectTitle: string
): string {
  const screen = contextField(raw, 'screen')
  const version = contextField(raw, 'appVersion')
  const build = contextField(raw, 'build')
  const context = `— ${projectTitle} · ${screen} · ${version} (${build})`
  return withFeedbackContext(body, context)
}
