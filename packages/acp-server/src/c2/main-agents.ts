import type { WorkClient } from '@wrkq/client'
import { ThreadRequestError, unlessMissing } from './thread-records.js'

/** Any project that Lance's record doesn't name. */
export const DEFAULT_MAIN_AGENT = 'mable'

/** Lance's choice of main agent for each project: the record `route policy main` in wrkq. */
export async function readMainAgents(work: WorkClient): Promise<Map<string, string>> {
  const policy = await unlessMissing(
    work.wrkq.ext.show({
      subject: { container: 'P-00918' },
      ns: 'route',
      kind: 'policy',
      id: 'main',
    })
  )
  const agents = new Map<string, string>()
  for (const [slug, agent] of Object.entries(policy?.ext.body ?? {})) {
    if (typeof agent !== 'string' || !/^[\w.-]+$/.test(agent))
      throw new ThreadRequestError('invalid_main_agent', 503)
    agents.set(slug, agent)
  }
  return agents
}
