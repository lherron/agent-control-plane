/**
 * The mobile wire v2 on an ephemeral ACP (card contract §12), over what the kernel's c2
 * module answers, and the v1 card routes answering 410 so an old phone build fails closed.
 */
import { describe, expect, test } from 'bun:test'

import { createAcpListenerHandlers } from '../../src/acp-listener.js'
import { resolveAcpServerDeps } from '../../src/deps.js'
import { createMobileAuthStore } from '../../src/mobile-auth/store.js'

import {
  ACTIONS,
  type ActionResponse,
  SEAT,
  SEAT_REF,
  SNAPSHOT,
  type Snapshot,
  answerRequest,
  reask,
  reconcilePath,
  snapshotEntry,
  withC2Acp,
} from './c2-acp.js'
import { type RecordedAnswer, recorded } from './fake-kernel.js'

test('every v1 card route answers 410 wire_version_unsupported and asks the module nothing', async () => {
  await withC2Acp(async (acp) => {
    const gone = { status: 410, body: { ok: false, code: 'wire_version_unsupported', wire: 2 } }
    const { entry } = await snapshotEntry(acp)
    expect(await acp.getJson('/v1/mobile/c2/cards')).toEqual(gone)
    expect(await acp.postJson('/v1/mobile/c2/actions', answerRequest(entry))).toEqual(gone)
    expect(await acp.getJson('/v1/mobile/c2/actions/x?sessionRef=s&generation=1')).toEqual(gone)
    expect(await acp.getJson('/v1/mobile/c2/artifacts/x')).toEqual(gone)
    expect(acp.kernel.calls).toEqual([])
  })
})

describe('GET /v1/mobile/c2/v2/snapshot', () => {
  test("wire 2 with the module's cards, and nothing of its own", async () => {
    await withC2Acp(async (acp) => {
      acp.kernel.change((view) => {
        Object.assign(view.entries[0]!, { member: true, later: 'field' })
        Object.assign(view.feed.at(-1)!, { member: true, later: 'field' })
      })
      const { snapshot, entry } = await snapshotEntry(acp)
      expect(Object.keys(snapshot).sort()).toEqual(
        'asOf capabilities counts entries feed home ok revision vesta wire'.split(' ')
      )
      expect(snapshot).toMatchObject({
        wire: 2,
        home: { node: 'max3', reachable: true, stale: false },
        counts: { openRows: 1, openEntries: 1 },
        capabilities: { artifacts: true, longPoll: true },
      })
      expect(snapshot.capabilities.actions).toContain('answer')
      expect(entry).toMatchObject({
        seat: { scopeRef: SEAT, online: true, generation: 1 },
        key: { sessionRef: SEAT_REF, subject: 'seat', ns: 'hrc', kind: 'asks', id: 'open' },
        rows: [{ id: 'ship', displayId: `${SEAT}#ship`, state: 'open', preselect: 'Ship' }],
      })
      const item = snapshot.feed.at(-1)!
      expect(item).toMatchObject({ rowId: 'ship', state: 'open', answerable: true })
      expect(item.recordUpdatedAt).toBe(entry.expectUpdatedAt)
      for (const { detail } of [entry.rows[0]!, item])
        expect(detail).toEqual({ status: 'ready', artifact: expect.any(String) })
      const text = JSON.stringify(snapshot)
      for (const inside of [acp.htmlPath, 'detailRef', 'member', 'later'])
        expect(text).not.toContain(inside)
    })
  })

  test('a long poll answers unchanged at its deadline; a change wakes it early', async () => {
    await withC2Acp(async (acp) => {
      const { snapshot } = await snapshotEntry(acp)
      const poll = (waitMs: number) =>
        acp.getJson<Snapshot>(`${SNAPSHOT}?after=${snapshot.revision}&waitMs=${waitMs}`)
      expect((await poll(400)).body).toEqual({
        ok: true,
        unchanged: true,
        revision: snapshot.revision,
      } as never)
      const started = Date.now()
      const pending = poll(20_000)
      await Bun.sleep(200)
      reask(acp.kernel, 'Ship it now?')
      const { body } = await pending
      expect(Date.now() - started).toBeLessThan(10_000)
      expect(body.revision).not.toBe(snapshot.revision)
      expect(body.entries[0]?.rows[0]?.ask).toBe('Ship it now?')
      expect((await poll(25_001)).status).toBe(400)
    })
  })

  test("the last cards are marked stale when the module's HRC feed or the kernel is away", async () => {
    await withC2Acp(async (acp) => {
      const { snapshot } = await snapshotEntry(acp)
      const becomes = async (home: object) => {
        for (let i = 0; i < 40; i++) {
          const { status, body } = await acp.getJson<Snapshot>(SNAPSHOT)
          expect([status, body.revision]).toEqual([200, snapshot.revision])
          if (body.home.stale) return expect(body.home).toMatchObject(home)
          await Bun.sleep(50)
        }
        throw new Error('never stale')
      }
      acp.kernel.change((view) => {
        view.home.state = 'stale'
      })
      await becomes({ reachable: true })
      acp.kernel.stop()
      await Bun.sleep(300)
      await becomes({ reachable: false })
    })
  })

  test('with no cards read yet and the kernel away it answers 503 home_unavailable', async () => {
    await withC2Acp(
      async (acp) => {
        expect(await acp.getJson(SNAPSHOT)).toEqual({
          status: 503,
          body: { ok: false, code: 'home_unavailable' },
        })
      },
      { beforeBoot: (kernel) => kernel.stop() }
    )
  })

  test('view=waiting keeps open and recently settled items whole, and drops other closed ones', async () => {
    await withC2Acp(async (acp) => {
      const { body: full } = await acp.getJson<Snapshot>(SNAPSHOT)
      const { body: waiting } = await acp.getJson<Snapshot>(`${SNAPSHOT}?view=waiting`)
      expect(full.feed).toHaveLength(10)
      const kept = ['r:ans-recent@1', 'r:dup-vesta@1', 'r:stale-vesta@1', 'd:dec-recent']
      expect(waiting).toEqual({
        ...full,
        asOf: waiting.asOf,
        feed: full.feed.filter(({ itemId, rowId }) => kept.includes(itemId) || rowId === 'ship'),
      })
      expect(waiting.feed).toHaveLength(5)
    })
  })
})

describe('POST /v1/mobile/c2/v2/actions', () => {
  test('an answer is checked, carried out and returned without what is meant for Vesta', async () => {
    await withC2Acp(async (acp) => {
      const { entry } = await snapshotEntry(acp)
      const request = answerRequest(entry)
      const { acted, ...result } = recorded('sent', request.requestId).result
      expect(acted).toBeString()
      expect(await acp.postJson(ACTIONS, request)).toEqual({ status: 200, body: result })
      expect(acp.kernel.calls.map(({ op, args }) => [op, args.phase])).toEqual([
        ['c2.check', undefined],
        ['c2.result', 'check'],
        ['c2.act', undefined],
        ['c2.result', 'act'],
      ])
      const again = await acp.postJson<ActionResponse>(ACTIONS, request)
      expect(again).toEqual({ status: 200, body: { ...result, replayed: true } as never })
      expect(acp.kernel.calls.filter(({ op }) => op === 'c2.act')).toHaveLength(1)
    })
  })

  test("the module's refusals and its opened seat reach the phone as they are", async () => {
    await withC2Acp(async (acp) => {
      const { entry } = await snapshotEntry(acp)
      const cases: [string, RecordedAnswer][] = [
        ['c2.check', 'notOpen'],
        ['c2.check', 'mismatch'],
        ['c2.act', 'opened'],
      ]
      for (const [op, name] of cases) {
        const request = answerRequest(entry)
        const reply = recorded(name, request.requestId)
        acp.kernel.reply(op, { result: reply })
        const { allowed: _inside, ...result } = reply.result
        expect(await acp.postJson(ACTIONS, request)).toEqual({ status: 200, body: result })
        acp.kernel.reply(op, undefined)
      }
    })
  })

  test('a malformed request is 400 with the reason, and never reaches the module', async () => {
    await withC2Acp(async (acp) => {
      const { entry } = await snapshotEntry(acp)
      const good = answerRequest(entry)
      const ping = { ...entry.key, ns: 'c2', kind: 'ping', id: 'asks' }
      const cases: [unknown, string, string?][] = [
        ['{not json', 'body must be JSON'],
        [[], 'request must be an object'],
        [{ ...good, requestId: ' ' }, 'requestId must be a nonempty string'],
        [{ ...good, requestId: 'answer:ship' }, 'requestId is reserved or too long'],
        [{ ...good, requestId: 'é'.repeat(101) }, 'requestId is reserved or too long'],
        [{ ...good, key: { ...good.key, id: 'x' } }, 'key must be an asks record or asks ping key'],
        [{ ...good, expectUpdatedAt: undefined }, 'expectUpdatedAt must be a string'],
        [{ ...good, actionId: '' }, 'actionId must be a nonempty string'],
        [{ ...good, kind: 'toString' }, 'kind must be a declared action kind'],
        [{ ...good, text: 1 }, 'text must be a string'],
        [{ ...good, rowId: null }, 'rowId must be a string'],
        [{ ...good, edited: 'no' }, 'recommended and edited must be booleans'],
        [{ ...good, minutes: '5' }, 'minutes must be a number'],
        [{ ...good, answers: {} }, 'answers must be an array'],
        [
          { ...good, key: ping },
          'threadId requires a scoped answers action',
          '/v1/mobile/c2/threads/W-18442/actions',
        ],
      ]
      for (const [body, reason, path = ACTIONS] of cases)
        expect(await acp.postJson(path, body)).toEqual({
          status: 400,
          body: { ok: false, code: 'invalid_request', reason },
        })
      expect(acp.kernel.calls).toEqual([])
    })
  })
})

test('GET /v1/mobile/c2/v2/actions/:requestId reads the result back and carries nothing out', async () => {
  await withC2Acp(async (acp) => {
    const { entry } = await snapshotEntry(acp)
    const request = answerRequest(entry)
    await acp.postJson(ACTIONS, request)
    const read = (id: string) => acp.getJson<ActionResponse>(reconcilePath(id, SEAT_REF))
    expect(await read(request.requestId)).toMatchObject({
      status: 200,
      body: { ok: true, outcome: 'sent', replayed: true },
    })
    expect((await read('nope')).body).toEqual(
      recorded('receiptMissing', 'nope').result as ActionResponse
    )
    expect((await acp.get(`${ACTIONS}/${request.requestId}`)).status).toBe(400)
    expect(acp.kernel.calls.filter(({ op }) => op === 'c2.act')).toHaveLength(1)
  })
})

test('the mobile gate: a tokenless tailnet peer is 401, a paired bearer reaches the snapshot', async () => {
  const store = createMobileAuthStore()
  const redeemed = store.redeemPairingCode(store.mintPairingCode().code, 'c2-reds')
  if (redeemed === undefined) throw new Error('fixture pairing failed')
  store.setEnforce(true)
  await withC2Acp(
    async (acp) => {
      const handlers = createAcpListenerHandlers({
        acpServer: acp.wired.server,
        deps: resolveAcpServerDeps(acp.wired.deps),
        handleCapRpc: async () => Response.json({}),
      })
      const tailnet = {
        requestIP: () => ({ address: '100.118.130.15', family: 'IPv4', port: 50000 }),
        upgrade: () => false,
      }
      const call = (headers: Record<string, string>) =>
        handlers.fetch(
          new Request(`http://max3.tail53cc3b.ts.net:18470${SNAPSHOT}`, { headers }),
          tailnet
        )
      expect((await call({}))?.status).toBe(401)
      const allowed = await call({ authorization: `Bearer ${redeemed.token}` })
      expect(allowed?.status).toBe(200)
      expect(((await allowed?.json()) as Snapshot).wire).toBe(2)
    },
    { mobileAuthStore: store }
  )
})
