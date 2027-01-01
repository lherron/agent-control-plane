import { writeLogLine } from 'acp-core'

import type { ResolvedAcpServerDeps } from '../deps.js'
import { resolveMobileSessionForRead } from './mobile-session-access.js'

export type StartedFirstMessage = {
  sessionRef: string
  hostSessionId: string
  runId: string
  generation?: number | undefined
}

/**
 * Record the photos of a session's first message as an accepted input, so the
 * phone's inputs list names them as it does for a sent message. The session has
 * already started, so a failure here is only logged.
 */
export async function recordStartPhotos(
  deps: ResolvedAcpServerDeps,
  start: StartedFirstMessage & {
    requestId: string
    uploadIds: string[]
    text: string | undefined
  }
): Promise<void> {
  const { requestId, hostSessionId, sessionRef } = start
  try {
    if (deps.hrcClient === undefined || deps.mobileImageInputStore === undefined) {
      throw new Error('mobile input storage is unavailable')
    }
    // A summon answer has no generation, and the phone ignores an input without one.
    const generation =
      start.generation ??
      (await resolveMobileSessionForRead(deps.hrcClient, { hostSessionId, sessionRef })).record
        .generation
    deps.mobileImageInputStore.recordStart(hostSessionId, {
      clientInputId: `start:${requestId}`,
      uploadIds: start.uploadIds,
      text: start.text ?? null,
      generation,
      runId: start.runId,
      sessionRef,
    })
  } catch (err) {
    writeLogLine({
      level: 'warn',
      component: 'mobile',
      event: 'mobile.session.start_photos_not_recorded',
      data: { requestId, hostSessionId },
      err,
    })
  }
}
