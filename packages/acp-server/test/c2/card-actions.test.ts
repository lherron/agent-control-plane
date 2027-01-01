/**
 * What ACP adds to a card action: the order of its calls to the kernel's c2 module, and
 * what each error tells the phone (card contract §12 and §17.4).
 */
import { expect, test } from 'bun:test'

import { createCardActions } from '../../src/c2/card-actions.js'
import {
  ACTIONS,
  type ActionResponse,
  type C2Acp,
  SEAT,
  answerRequest,
  reconcilePath,
  seatSends,
  snapshotEntry,
  withC2Acp,
} from './c2-acp.js'

const OPENED = { hostSessionId: 'hsid-opened', generation: 7, runtimeId: 'rt-opened' }
const HOME_UNAVAILABLE = { status: 503, body: { ok: false, code: 'home_unavailable' } }
const ledger = { tailEvents: async () => ({ headHrcSeq: 0 }) } as never
const error = (code: string) => ({ error: { code, message: code } })

const finished = (phase: string, requestId: string, result: object) => ({
  result: {
    phase,
    requestId,
    status: 'finished',
    result: { ok: false, requestId, replayed: false, ...result },
  },
})
const openFirst = (requestId: string) =>
  finished('check', requestId, {
    ok: true,
    outcome: 'allowed',
    allowed: true,
    openSeatFirst: true,
    target: { sessionRef: 'private' },
  })
const ops = (acp: C2Acp) =>
  acp.kernel.calls.map(({ op, args }) => (op === 'c2.result' ? `${op} ${args.phase}` : op))

async function withRequest(
  run: (acp: C2Acp, request: ReturnType<typeof answerRequest>) => Promise<void>
) {
  await withC2Acp(async (acp) => {
    const { entry } = await snapshotEntry(acp)
    await run(acp, answerRequest(entry))
  })
}

test('a check that is not allowed is the answer, and nothing is opened or sent', async () => {
  await withRequest(async (acp, request) => {
    acp.kernel.reply(
      'c2.check',
      finished('check', request.requestId, { outcome: 'card_not_open', allowed: false })
    )
    const answer = await acp.postJson<ActionResponse>(ACTIONS, request)
    expect(answer).toEqual({
      status: 200,
      body: { ok: false, outcome: 'card_not_open', requestId: request.requestId, replayed: false },
    })
    expect(ops(acp)).toEqual(['c2.check'])
  })
})

test('a seat the module wants open is opened between the check and the act', async () => {
  await withRequest(async (acp, request) => {
    acp.kernel.reply('c2.check', openFirst(request.requestId))
    acp.kernel.reply(
      'c2.act',
      finished('act', request.requestId, { ok: true, outcome: 'sent', acted: 'for Vesta' })
    )
    const order: string[] = []
    const actions = createCardActions(ledger, async (scopeRef, key) => {
      order.push(...ops(acp), `open ${scopeRef}`)
      // HRC would take the answer, sent under the requestId, for a repeat of the open.
      expect(key).not.toBe(request.requestId)
      return OPENED
    })
    const aliased = {
      ...request,
      key: { ...request.key, sessionRef: request.key.sessionRef.replace('/lane:', '/lane:lane:') },
    }
    const answer = await actions.act(aliased)
    expect(order).toEqual(['c2.check', `open ${SEAT}`])
    const act = acp.kernel.calls.at(-1)
    expect(act?.op).toBe('c2.act')
    expect(act?.args.opened).toEqual(OPENED)
    expect(act?.args.request?.key).toEqual(request.key as never)
    expect(answer).toEqual({
      status: 200,
      body: { ok: true, outcome: 'sent', requestId: request.requestId, replayed: false },
    })
  })
})

test('a refused open proves nothing was sent; an uncertain one does not; neither acts', async () => {
  await withRequest(async (acp, request) => {
    acp.kernel.reply('c2.check', openFirst(request.requestId))
    const refused = createCardActions(ledger, async () => ({ refused: 'thread_closed' }))
    expect(await refused.act(request)).toEqual({
      status: 503,
      body: {
        ok: false,
        outcome: 'not_submitted',
        requestId: request.requestId,
        replayed: false,
        reason: 'start_failed',
      },
    })
    const uncertain = createCardActions(ledger, async () => {
      throw new Error('thread_start_unconfirmed')
    })
    expect(await uncertain.act(request)).toMatchObject({
      status: 200,
      body: { outcome: 'unknown_outcome' },
    })
    expect(ops(acp)).not.toContain('c2.act')
  })
})

test('a request ACP still holds reads as running, never as receipt_missing', async () => {
  await withRequest(async (acp, request) => {
    acp.kernel.reply('c2.check', openFirst(request.requestId))
    const opening = Promise.withResolvers<{ refused: string }>()
    const started = Promise.withResolvers<void>()
    const actions = createCardActions(ledger, () => {
      started.resolve()
      return opening.promise
    })
    const pending = actions.act(request)
    await started.promise
    const read = () => actions.reconcile(request.requestId, request.key.sessionRef)
    expect(await read()).toEqual({
      status: 200,
      body: { ok: false, outcome: 'unknown_outcome', requestId: request.requestId, replayed: true },
    })
    opening.resolve({ refused: 'thread_closed' })
    await pending
    expect((await read()).body).toMatchObject({ reason: 'receipt_missing', replayed: false })
  })
})

test('only an unserved call is home_unavailable; every other failure is unknown_outcome', async () => {
  await withRequest(async (acp, request) => {
    const act = () => acp.postJson(ACTIONS, request)
    const unknown = {
      status: 200,
      body: {
        ok: false,
        outcome: 'unknown_outcome',
        requestId: request.requestId,
        replayed: false,
      },
    }
    for (const op of ['c2.check', 'c2.act']) {
      acp.kernel.reply(op, error('unknown_operation'))
      expect(await act()).toEqual(HOME_UNAVAILABLE)
      for (const code of [
        'program_unavailable',
        'module_unavailable',
        'call_timeout',
        'forbidden',
      ]) {
        acp.kernel.reply(op, error(code))
        expect(await act()).toEqual(unknown)
      }
      acp.kernel.reply(op, { drop: true })
      expect(await act()).toEqual(unknown)
      acp.kernel.reply(op, { result: { status: 'unknown' } })
      expect(await act()).toEqual(unknown)
      acp.kernel.reply(op, undefined)
    }
    expect(seatSends(acp)).toHaveLength(0)
    acp.kernel.stop()
    expect(await act()).toEqual(HOME_UNAVAILABLE)
    expect(await acp.getJson(reconcilePath(request.requestId, request.key.sessionRef))).toEqual(
      HOME_UNAVAILABLE
    )
  })
})

test('the receipt GET trusts a finished act, and reads the receipt for an unknown one', async () => {
  await withRequest(async (acp, { requestId, key }) => {
    const read = async () =>
      (await acp.getJson<ActionResponse>(reconcilePath(requestId, key.sessionRef))).body
    const result = (answer: object) => {
      const reply = finished('act', requestId, answer)
      acp.kernel.reply('c2.result', reply)
    }
    result({ outcome: 'not_submitted', reason: 'busy' })
    expect(await read()).toMatchObject({ outcome: 'not_submitted', reason: 'busy' })
    acp.kernel.reply('c2.result', { result: { status: 'running' } })
    expect(await read()).toEqual({
      ok: false,
      outcome: 'unknown_outcome',
      requestId,
      replayed: true,
    })
    expect(ops(acp)).not.toContain('c2.receipt')
    for (const reason of ['receipt_missing', 'owner_unavailable']) {
      result({ outcome: 'unknown_outcome', reason: 'steer_uncertain' })
      acp.kernel.reply(
        'c2.receipt',
        finished('receipt', requestId, { outcome: 'unknown_outcome', reason })
      )
      expect(await read()).toMatchObject({ outcome: 'unknown_outcome', reason, replayed: false })
    }
  })
})
