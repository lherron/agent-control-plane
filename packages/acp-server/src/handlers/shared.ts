import { type SessionRef, formatScopeHandle, normalizeSessionRef, parseScopeRef } from 'agent-scope'
import type { SessionIdentity } from 'hrc-core'

import {
  readOptionalTrimmedStringField,
  requireRecord,
  requireTrimmedStringField,
} from '../parsers/body.js'

export function parseSessionRefField(input: Record<string, unknown>, field: string): SessionRef {
  const raw = requireRecord(input[field], field)
  const laneRef = readOptionalTrimmedStringField(raw, 'laneRef')

  return normalizeSessionRef({
    scopeRef: requireTrimmedStringField(raw, 'scopeRef'),
    ...(laneRef !== undefined ? { laneRef } : {}),
  })
}

export function taskIdFromSessionRef(sessionRef: SessionRef): string | undefined {
  const parsed = parseScopeRef(sessionRef.scopeRef)
  return parsed.taskId
}

/** Format stored identity; historical rows keep their opaque scope. */
export function formatSessionIdentityHandle(
  scopeRef: string,
  identity: SessionIdentity | undefined
): string {
  if (identity === undefined || identity.kind === 'unparsed') return scopeRef
  return formatScopeHandle({
    kind: identity.kind,
    agentId: identity.agentId,
    scopeRef,
    ...(identity.projectId === undefined ? {} : { projectId: identity.projectId }),
    ...(identity.taskId === undefined ? {} : { taskId: identity.taskId }),
    ...(identity.roleName === undefined ? {} : { roleName: identity.roleName }),
  })
}
