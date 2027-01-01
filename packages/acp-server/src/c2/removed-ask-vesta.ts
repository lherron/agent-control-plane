import type { RouteHandler } from '../routing/route-context.js'

/**
 * Constant answers for the removed Ask Vesta screen. Phone builds 0.1.131 (137) to 0.1.235 (241)
 * and any later build that still has the screen call these routes. Delete this file and its four
 * routes when none of those builds is installed.
 *
 * The phone loads the history before it settles a write it saved earlier, and again when Lance
 * completes a thread, so the history must succeed. It settles a write only on 400, 404, 409, 422 or 503, and on `outcome: "refused"` it
 * shows the reason and puts the typed text back in the box.
 */
export const handleRemovedExchanges: RouteHandler = async () =>
  Response.json({ ok: true, exchanges: [], nextCursor: null, vestaBusy: false })

export const handleRemovedAsk: RouteHandler = async () =>
  Response.json(
    {
      ok: false,
      outcome: 'refused',
      reason: "Ask Vesta was removed. Save a thought, or open Vesta's session.",
    },
    { status: 422 }
  )
