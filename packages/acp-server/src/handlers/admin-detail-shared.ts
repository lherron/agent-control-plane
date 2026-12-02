export type ProvenanceEntry = {
  source: string
  available: boolean
  note?: string | undefined
}

export function provenance(source: string, available: boolean, note?: string): ProvenanceEntry {
  return {
    source,
    available,
    ...(note !== undefined ? { note } : {}),
  }
}
