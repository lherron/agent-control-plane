import Ajv2020 from 'ajv/dist/2020.js'
import type { RouteHandler } from '../routing/route-context.js'

const headers = { 'cache-control': 'no-store' }
const text = { type: 'string' }
const optionalText = { type: ['string', 'null'] }
const count = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
const list = (items: object) => ({ type: 'array', items })
const record = (properties: Record<string, object>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
})
const origin = { enum: ['declared', 'discovered'] }
const provenance = {
  id: text,
  origin,
  source: record({
    path: optionalText,
    line: { type: ['integer', 'null'], minimum: 0, maximum: 0xffffffff },
    symbol: optionalText,
    extractor: text,
    verified: { type: ['boolean', 'null'] },
  }),
}

// Each direct read owns a fresh JSON object. Strip unknown fields at every depth
// before any part of that object crosses the mobile boundary.
const validate = new Ajv2020({ removeAdditional: true }).compile(
  record({
    schema_version: { const: 1 },
    project: text,
    seen_head: { ...optionalText, pattern: '^[a-fA-F0-9]{40}$' },
    observed_at: {
      ...optionalText,
      pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|\\+00:00)$',
    },
    coverage: record({
      status: { enum: ['observed', 'partial', 'unavailable'] },
      enabled_observers: list(text),
      discovered_observers: list(text),
      extractors: list(
        record({
          name: text,
          origin,
          status: { enum: ['ok', 'error'] },
          error: optionalText,
          counts: record({
            entities: count,
            edges: count,
            states: count,
            transitions: count,
            facts: count,
          }),
        })
      ),
    }),
    entities: list(
      record({
        ...provenance,
        kind: text,
        name: text,
        value: optionalText,
        edges: list(record({ relation: text, target_id: text, target_label: text })),
      })
    ),
    states: list(record({ ...provenance, machine: text, name: text, summary: optionalText })),
    transitions: list(
      record({
        ...provenance,
        machine: text,
        trigger: text,
        from: text,
        to: text,
        guard: optionalText,
        effect: optionalText,
      })
    ),
    facts: list(
      record({ ...provenance, group: text, label: text, value: text, unit: optionalText })
    ),
  })
)

function unavailable(project: string) {
  return {
    schema_version: 1,
    project,
    seen_head: null,
    observed_at: null,
    coverage: {
      status: 'unavailable',
      enabled_observers: [],
      discovered_observers: [],
      extractors: [],
    },
    entities: [],
    states: [],
    transitions: [],
    facts: [],
  }
}

export const handleMobileFoundryObservations: RouteHandler = async ({ deps, url, request }) => {
  const service = deps.fitkit
  const residents = await service?.enrolledResidents().catch(() => undefined)
  if (!service || !residents)
    return Response.json(
      { ok: false, code: 'observations_unavailable', message: 'Cannot read Foundry residents.' },
      { status: 503, headers }
    )
  const project = url.searchParams.get('project')
  const selected = project === null ? residents : residents.filter((r) => r.project === project)
  if (project !== null && !selected.length)
    return Response.json(
      { ok: false, code: 'unknown_project', message: 'Unknown Foundry project.' },
      { status: 404, headers }
    )

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(20_000)])
  const projects = await Promise.all(
    selected.map(async (resident) => {
      const snapshot = await service.readObservation(resident, signal).catch(() => undefined)
      if (!snapshot || snapshot['project'] !== resident.project || !validate(snapshot))
        return unavailable(resident.project)
      return snapshot
    })
  )
  return Response.json({ version: 1, generatedAt: new Date().toISOString(), projects }, { headers })
}

/** The same route from one `foundry direct` call (T-18478). */
export const handleFoundryObservations: RouteHandler = async ({ deps, url }) => {
  const answer = await deps.foundry
    ?.read<{ projects: Array<{ project: string; snapshot?: Record<string, unknown> }> }>(
      'observer.snapshot',
      { all_projects: true }
    )
    .catch(() => undefined)
  if (!answer)
    return Response.json(
      { ok: false, code: 'observations_unavailable', message: 'Cannot read Foundry residents.' },
      { status: 503, headers }
    )
  const project = url.searchParams.get('project')
  const rows = answer.result.projects.filter((row) => project === null || row.project === project)
  if (project !== null && rows.length === 0)
    return Response.json(
      { ok: false, code: 'unknown_project', message: 'Unknown Foundry project.' },
      { status: 404, headers }
    )
  const projects = rows.map(({ project, snapshot }) =>
    snapshot?.['project'] === project && validate(snapshot) ? snapshot : unavailable(project)
  )
  return Response.json(
    {
      version: 1,
      generatedAt: new Date(answer.at).toISOString(),
      ...(answer.stale ? { stale: true } : {}),
      projects,
    },
    { headers }
  )
}
