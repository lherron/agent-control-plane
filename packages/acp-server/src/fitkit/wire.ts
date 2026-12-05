import { type Definition, OwnerRefusal, type OwnerRow } from './owner.js'
import { type FitkitSnapshot, type FitkitSnapshotService, hasUsableRead } from './snapshot.js'
import { gridView, measurementsView, overviewView, projectView } from './views.js'

export const FITKIT_STALE_HEADER = 'X-Fitkit-Stale'

export type DesktopRead =
  | 'overview'
  | 'standups'
  | 'measurements'
  | 'definitions'
  | 'plays'
  | 'history'
  | 'revisions'
  | 'projects'
  | 'project'

function desktopDefinitions(definitions: readonly Definition[], kind: Definition['kind']) {
  return definitions
    .filter((definition) => definition.kind === kind)
    .map(({ display: _display, ...definition }) => definition)
}

function cohortJson(snapshot: FitkitSnapshot, body: unknown): Response {
  return Response.json(body, {
    headers: snapshot.registryStale ? { [FITKIT_STALE_HEADER]: 'registry' } : {},
  })
}

function unavailable(): Response {
  return Response.json(
    {
      message: 'Fitkit data is unavailable; retry shortly',
      details: { code: 'fitkit_owner_unavailable' },
    },
    { status: 503 }
  )
}

function missingStandard(scope: string, slug: string, rev: number | undefined): Response {
  return Response.json(
    {
      message:
        rev === undefined
          ? `no standard ${scope}/${slug}`
          : `no revision ${String(rev)} of standard ${scope}/${slug}`,
      details: { code: 'fitkit_standard_not_found' },
    },
    { status: 404 }
  )
}

export async function desktopRead(
  service: FitkitSnapshotService | undefined,
  view: DesktopRead,
  url: URL,
  params: Record<string, string>
): Promise<Response> {
  if (view === 'revisions') {
    const scope = params['scope'] ?? ''
    const slug = params['slug'] ?? ''
    const revs = url.searchParams.getAll('rev')
    const nestedRev = [...url.searchParams.keys()].some((key) => /^rev\[[^\]]*\]/.test(key))
    const rawRev = revs[0]
    const rev = rawRev !== undefined && /^\d+$/.test(rawRev) ? Number(rawRev) : undefined
    if (
      nestedRev ||
      revs.length > 1 ||
      (revs.length === 1 && (rev === undefined || !Number.isSafeInteger(rev) || rev < 1))
    ) {
      return Response.json(
        {
          message: 'rev must be a positive integer',
          details: { code: 'fitkit_standard_rev_invalid' },
        },
        { status: 400 }
      )
    }
    if (!service) return unavailable()
    try {
      const result = await service.revisions(scope, slug, rev)
      if (Array.isArray(result) || !Array.isArray(result['clauses'])) return Response.json(result)
      // Modern Taskboard revisions nest enforcers in clauses and omit the
      // duplicate legacy entries. Pre-clause revisions keep their entries.
      const { enforcers: _enforcers, entries: _entries, ...revision } = result
      return Response.json(revision)
    } catch (error) {
      if (
        error instanceof OwnerRefusal &&
        (error.code === 'fitkit_standard_unknown' ||
          error.code === 'fitkit_standard_revision_unknown')
      ) {
        return missingStandard(scope, slug, rev)
      }
      return unavailable()
    }
  }

  const snapshot = service?.read()
  if (!snapshot || !service) return unavailable()
  // An empty retained roster may itself be the last authoritative observation.
  const hasCohort = snapshot.residents.length === 0 || hasUsableRead(snapshot)
  switch (view) {
    case 'definitions':
    case 'plays':
      if (!snapshot.definitions) return unavailable()
      return Response.json(
        desktopDefinitions(snapshot.definitions, view === 'plays' ? 'play' : 'check')
      )
    case 'measurements':
      return hasCohort ? cohortJson(snapshot, measurementsView(snapshot)) : unavailable()
    case 'overview': {
      if (!hasCohort || !snapshot.definitions || !snapshot.standards) return unavailable()
      return cohortJson(
        snapshot,
        overviewView(
          snapshot,
          desktopDefinitions(snapshot.definitions, 'check'),
          snapshot.standards
        )
      )
    }
    case 'projects':
      return cohortJson(
        snapshot,
        snapshot.residents.map(({ project }) => project)
      )
    case 'project': {
      const name = params['name']
      const found = snapshot.residents.find(({ project }) => project === name)
      if (found) return cohortJson(snapshot, projectView(found))
      if (snapshot.registryStale) return unavailable()
      return Response.json(
        {
          message: `no fitkit config for project ${name ?? ''}`,
          details: { code: 'fitkit_project_not_found' },
        },
        { status: 404 }
      )
    }
    case 'standups':
      return snapshot.standups ? cohortJson(snapshot, snapshot.standups) : unavailable()
    case 'history': {
      if (!snapshot.definitions) return unavailable()
      const play = params['play'] ?? ''
      if (
        !snapshot.definitions.some(({ definition, kind }) => kind === 'play' && definition === play)
      ) {
        return Response.json({ message: `play ${play} not found` }, { status: 404 })
      }
      try {
        const history = await service.playHistory(play)
        return Response.json(
          history.map(({ check, ...event }: OwnerRow) => ({
            ...event,
            definition: check,
          }))
        )
      } catch {
        return unavailable()
      }
    }
  }
}

export function mobileGrid(service: FitkitSnapshotService | undefined): Response {
  const snapshot = service?.read()
  if (!snapshot || !hasUsableRead(snapshot) || !snapshot.definitions) {
    return Response.json({ ok: false, code: 'fitkit_snapshot_unavailable' }, { status: 503 })
  }
  return Response.json(gridView(snapshot, snapshot.definitions))
}
