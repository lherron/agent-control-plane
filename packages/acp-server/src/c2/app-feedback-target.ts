import type { WorkClient } from '@wrkq/client'
import { ThreadRequestError, missingThreadRecord, readThread } from './thread-records.js'

export class NoOpenFeedbackThread extends ThreadRequestError {
  constructor(readonly projectTitle: string) {
    super('no_open_feedback_thread', 404)
  }
}

export async function readAppFeedbackTarget(work: WorkClient, slug: string) {
  let projectTitle = slug === 'hrc-ios' ? 'HRC Mobile' : slug
  try {
    const project = await work.wrkq.container.show({ project: slug })
    if (project.kind !== 'project' || project.path !== slug)
      throw new NoOpenFeedbackThread(projectTitle)
    if (slug !== 'hrc-ios') projectTitle = project.title
    const { ext } = await work.wrkq.ext.show({
      subject: { container: project.id },
      ns: 'acp',
      kind: 'app',
      id: 'feedback-thread',
    })
    const { v, workstreamId } = ext.body
    if (v !== 1 || typeof workstreamId !== 'string' || !/^W-\d{5,}$/.test(workstreamId))
      throw new ThreadRequestError('feedback_target_unavailable', 503)
    const thread = await readThread(work, workstreamId)
    if (thread.state !== 'open') throw new NoOpenFeedbackThread(projectTitle)
    return { thread, projectId: project.id, projectTitle }
  } catch (error) {
    if (error instanceof NoOpenFeedbackThread) throw error
    if (missingThreadRecord(error)) throw new NoOpenFeedbackThread(projectTitle)
    throw new ThreadRequestError('feedback_target_unavailable', 503)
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
