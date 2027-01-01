import { admitsFitkitDesktop, fitkitDesktopDenied } from '../fitkit/desktop-admission.js'
import type { Fleet, Row, Section } from '../fitkit/fleet.js'
import { type Foundry, refusalCode } from '../fitkit/foundry.js'
import {
  MEASUREMENT_SECTIONS,
  OVERVIEW_SECTIONS,
  measurementsView,
  overviewView,
  standupsView,
} from '../fitkit/taskboard.js'
import type { RouteHandler } from '../routing/route-context.js'

const STALE_HEADER = 'X-Fitkit-Stale'
const LEDGER_PAGE = 500

const problem = (status: number, message: string, code: string) =>
  Response.json({ message, details: { code } }, { status })

const unavailable = () =>
  problem(503, 'Fitkit data is unavailable; retry shortly', 'fitkit_owner_unavailable')

// Taskboard knows a retained answer by this header's one value.
const answer = (body: unknown, stale: boolean) =>
  Response.json(body, { headers: stale ? { [STALE_HEADER]: 'registry' } : {} })

type Context = Parameters<RouteHandler>[0]

function desktop(read: (foundry: Foundry, context: Context) => Promise<Response>): RouteHandler {
  return async (context) => {
    const { deps, peer, listenerHost } = context
    if (!admitsFitkitDesktop(listenerHost, peer)) return fitkitDesktopDenied()
    try {
      return deps.foundry ? await read(deps.foundry, context) : unavailable()
    } catch {
      return unavailable()
    }
  }
}

const fleetRead = (include: Section[], view: (fleet: Fleet) => unknown) =>
  desktop(async (foundry) => {
    const { fleet, stale } = await foundry.fleet({ include })
    return answer(view(fleet), stale)
  })

export const handleFitkitOverview = fleetRead(OVERVIEW_SECTIONS, overviewView)
export const handleFitkitMeasurements = fleetRead(MEASUREMENT_SECTIONS, measurementsView)
export const handleFitkitStandups = fleetRead([], standupsView)
export const handleFitkitPlays = fleetRead(['definitions'], (fleet) =>
  fleet.definitions?.filter(({ kind }) => kind === 'play')
)

export const handleFitkitHistory = desktop(async (foundry, { params }) => {
  const play = params['play'] ?? ''
  const events: Row[] = []
  let before: number | null | undefined
  let stale = false
  try {
    do {
      const page = await foundry.read<{ events: Row[]; next_before_seq?: number | null }>(
        'fitkit.ledger',
        {
          all_projects: true,
          check: play,
          subject: `play:${play}`,
          events: ['play.called', 'play.settled'],
          limit: LEDGER_PAGE,
          before_seq: before ?? undefined,
        }
      )
      events.push(...page.result.events)
      stale ||= page.stale
      before = page.result.next_before_seq
    } while (before)
  } catch (error) {
    if (refusalCode(error) !== 'fitkit_check_unknown') throw error
    return Response.json({ message: `play ${play} not found` }, { status: 404 })
  }
  return answer(
    events.map(({ check, ...event }) => ({ ...event, definition: check })),
    stale
  )
})

export const handleFitkitRevisions = desktop(async (foundry, { params, url }) => {
  const { scope = '', slug = '' } = params
  const raw = url.searchParams.get('rev')
  const rev = raw === null ? undefined : Number(raw)
  const revs = [...url.searchParams.keys()].filter((key) => /^rev(\[|$)/.test(key))
  if (
    revs.length > 1 ||
    (revs.length === 1 && (!/^\d+$/.test(raw ?? '') || !Number.isSafeInteger(rev) || rev === 0))
  ) {
    return problem(400, 'rev must be a positive integer', 'fitkit_standard_rev_invalid')
  }
  try {
    const { result, stale } = await foundry.read<{ revisions?: Row[]; revision?: Row }>(
      'fitkit.standards',
      { scope, slug, rev }
    )
    if (!result.revision) return answer(result.revisions, stale)
    // Clauses name their own enforcers; the older lists repeat them.
    const { enforcers: _enforcers, entries: _entries, ...revision } = result.revision
    return answer(revision['clauses'] ? revision : result.revision, stale)
  } catch (error) {
    if (!refusalCode(error).startsWith('fitkit_standard_')) throw error
    return problem(
      404,
      rev === undefined
        ? `no standard ${scope}/${slug}`
        : `no revision ${rev} of standard ${scope}/${slug}`,
      'fitkit_standard_not_found'
    )
  }
})
