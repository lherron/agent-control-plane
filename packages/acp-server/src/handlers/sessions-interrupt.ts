import { badRequest, json, notFound } from '../http.js'
import { parseJsonBody, requireRecord } from '../parsers/body.js'
import { interruptSeatRuntime } from '../seat-home.js'
import { parseSessionRefField } from './shared.js'

import type { RouteHandler } from '../routing/route-context.js'

export const handleInterruptSession: RouteHandler = async ({ request, params, deps }) => {
  const sessionId = params['sessionId']
  if (sessionId === undefined || sessionId.length === 0) {
    badRequest('sessionId route param is required', { field: 'sessionId' })
  }

  const hrcClient = deps.hrcClient
  if (hrcClient === undefined) {
    badRequest('hrcClient not configured')
  }

  // Only a named seat can be found on another node; a bare session id is this node's.
  const seat =
    (await request.clone().text()).trim() === ''
      ? undefined
      : parseSessionRefField(requireRecord(await parseJsonBody(request)), 'sessionRef')
  const runtimes = await hrcClient.listRuntimes({
    ...(seat !== undefined ? { scopeRef: seat.scopeRef } : {}),
    hostSessionId: sessionId,
  })
  if (runtimes.length === 0) {
    notFound(`no runtime found for session: ${sessionId}`, { sessionId })
  }

  const latest = runtimes.at(-1)
  if (latest === undefined) {
    notFound(`no runtime found for session: ${sessionId}`, { sessionId })
  }
  const result =
    seat === undefined
      ? await hrcClient.interrupt(latest.runtimeId)
      : await interruptSeatRuntime(hrcClient, seat, latest.runtimeId)

  return json({ ok: result.ok, runtimeId: latest.runtimeId })
}
