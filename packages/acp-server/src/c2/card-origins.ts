import { type AnnotationRow, rowsOf, sessionRefOf } from '@praesidium/c2-core'
import { formatSessionRef, normalizeSessionRef, parseSessionRef } from 'agent-scope'

export function canonicalCardOrigin(ref: string): string {
  try {
    return formatSessionRef(parseSessionRef(ref.replace('/lane:lane:', '/lane:')))
  } catch {
    return ref
  }
}

export function splitSessionRef(sessionRef: string): { scopeRef: string; laneRef: string } {
  const match = /^(.*)\/lane:([^/]*)$/.exec(canonicalCardOrigin(sessionRef))
  return match
    ? { scopeRef: match[1] ?? sessionRef, laneRef: match[2] || 'main' }
    : { scopeRef: sessionRef, laneRef: 'main' }
}

export function cardOrigin(scopeRef: string, laneRef: string): string {
  return formatSessionRef(normalizeSessionRef({ scopeRef, laneRef }))
}

export function canonicalCardAnnotation(row: AnnotationRow): AnnotationRow {
  return { ...row, sessionRef: canonicalCardOrigin(sessionRefOf(row)) }
}

export function isAskRecord(row: AnnotationRow): boolean {
  return row.subject === 'seat' && row.ns === 'hrc' && row.kind === 'asks' && row.id === 'open'
}

export const READY_ROW_ID = 'ready-to-complete'

/** The completion sheet and Cards agree on the exact working main origin and current row. */
export function recognizedReadyRow(
  threadId: string,
  workingScope: string | null,
  record: AnnotationRow | null | undefined
) {
  if (
    !workingScope ||
    !record ||
    !isAskRecord(record) ||
    canonicalCardOrigin(sessionRefOf(record)) !== cardOrigin(workingScope, 'main')
  )
    return undefined
  return rowsOf(record.body).find(
    (row) => row.id === READY_ROW_ID && row.task === threadId && !row.sent && Boolean(row.problem)
  )
}
