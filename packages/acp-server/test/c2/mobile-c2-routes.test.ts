/**
 * The mobile wire v2 on an ephemeral ACP (card contract rev 4.1 §12, T-12239):
 * `/v1/mobile/c2/v2/{snapshot,actions,actions/:requestId,artifacts/:id}`, and the
 * v1 card routes answering 410 so an old phone build fails closed.
 */
import { describe, expect, test } from 'bun:test'

import { createAcpListenerHandlers } from '../../src/acp-listener.js'
import { resolveAcpServerDeps } from '../../src/deps.js'
import { createMobileAuthStore } from '../../src/mobile-auth/store.js'

import {
  ACTIONS,
  ANSWER_HEADER,
  ANSWER_TEXT,
  ASK,
  type ActionResponse,
  NODE,
  SEAT,
  SEAT_REF,
  SNAPSHOT,
  type Snapshot,
  VESTA,
  answerRequest,
  asksBody,
  newRequestId,
  reconcilePath,
  seatSends,
  settle,
  snapshotEntry,
  splitDeliveredAnswer,
  withC2Acp,
} from './c2-acp.js'

const writesOf = (acp: Parameters<Parameters<typeof withC2Acp>[0]>[0]) => acp.fake.writes().length

describe('§12.1 v1 routes fail closed', () => {
  test('every v1 card route answers 410 wire_version_unsupported and writes nothing', async () => {
    await withC2Acp(async (acp) => {
      const { entry } = await snapshotEntry(acp)
      const before = writesOf(acp)
      const gone = { ok: false, code: 'wire_version_unsupported', wire: 2 }
      const cards = await acp.get('/v1/mobile/c2/cards')
      expect(cards.status).toBe(410)
      expect(await cards.json()).toEqual(gone)
      const post = await acp.post('/v1/mobile/c2/actions', {
        requestId: newRequestId(),
        key: {
          sessionRef: SEAT_REF,
          subject: 'generation',
          generation: 2,
          ns: 'c2',
          kind: 'card',
          id: 'x',
        },
        expectUpdatedAt: entry.expectUpdatedAt,
        actionId: 'ship',
        kind: 'reply',
        text: 'Ship it',
        recommended: true,
        edited: false,
      })
      expect(post.status).toBe(410)
      expect(await post.json()).toEqual(gone)
      expect((await acp.get('/v1/mobile/c2/actions/x?sessionRef=s&generation=1')).status).toBe(410)
      expect((await acp.get('/v1/mobile/c2/artifacts/x')).status).toBe(410)
      await settle(200)
      expect(writesOf(acp)).toBe(before)
      expect(seatSends(acp)).toHaveLength(0)
    })
  })
})

describe('GET /v1/mobile/c2/v2/snapshot', () => {
  test('wire 2 with the seat entry, its row, server-side actions and capabilities', async () => {
    await withC2Acp(async (acp) => {
      const { snapshot, entry } = await snapshotEntry(acp)
      expect(snapshot).toMatchObject({
        ok: true,
        wire: 2,
        home: { node: NODE, reachable: true, stale: false },
      })
      expect(snapshot.capabilities.actions).toEqual([
        'answer',
        'compose',
        'jump',
        'delegate',
        'rotate',
        'elucidate',
        'release',
        'delete',
        'snooze',
      ])
      expect(snapshot.counts).toMatchObject({ openRows: 1, openEntries: 1 })
      expect(entry.key).toEqual({
        sessionRef: SEAT_REF,
        subject: 'seat',
        ns: 'hrc',
        kind: 'asks',
        id: 'open',
      })
      expect(entry.expectUpdatedAt).toBe(acp.record().updatedAt)
      expect(entry.record?.updatedBy).toBe('agent:smokey')
      expect(entry.seat).toMatchObject({ scopeRef: SEAT, online: true, generation: 2 })
      expect(entry.attention).toMatchObject({
        state: 'blocking',
        excerpt: 'Ship the fixture?',
        text: 'The fixture builds clean.\n\n**Ship the fixture?**',
      })
      const row = entry.rows[0]!
      expect(row).toMatchObject({
        id: 'ship',
        displayId: `${SEAT}#ship`,
        ask: ASK,
        state: 'open',
        preselect: 'Ship',
        reviewAlternative: null,
      })
      expect(row.options).toEqual([
        { label: 'Ship', text: 'Ship' },
        { label: 'Hold', text: 'Hold until Monday' },
      ])
      expect(row.detail.status).toBe('ready')
      expect(row.detail.artifact).toBeString()
      expect(JSON.stringify(snapshot)).not.toContain(acp.htmlPath)
      expect(row.actions).toEqual([
        {
          id: 'elucidate:ship',
          kind: 'elucidate',
          label: 'Elucidate',
          text: `[c2] elucidate ${SEAT}#ship`,
        },
        { id: 'delete:ship', kind: 'delete', label: 'Delete' },
      ])
      expect(entry.actions.map((a) => a.id)).toEqual([
        'answers',
        'compose',
        'jump',
        'delegate',
        'rotate',
      ])
      expect(entry.actions.find((a) => a.kind === 'rotate')?.text).toBe(
        `[c2] rotate ${SEAT} (Lance)`
      )
    })
  })

  test('an absent scope row allows nothing', async () => {
    await withC2Acp(
      async (acp) => {
        const { status, body } = await acp.getJson<Snapshot>(SNAPSHOT)
        expect(status).toBe(200)
        expect(body.entries.some((e) => e.seat.scopeRef === SEAT)).toBe(false)
        expect(body.counts.openRows).toBe(0)
      },
      { noScope: true }
    )
  })

  test('a bounded long poll answers unchanged at its deadline; a record change wakes it early', async () => {
    await withC2Acp(
      async (acp) => {
        const { snapshot } = await snapshotEntry(acp)
        const quiet = await acp.getJson<Snapshot>(
          `${SNAPSHOT}?after=${encodeURIComponent(snapshot.revision)}&waitMs=400`
        )
        expect(quiet.body).toEqual({
          ok: true,
          unchanged: true,
          revision: snapshot.revision,
        } as never)
        const started = Date.now()
        const pending = acp.getJson<Snapshot>(
          `${SNAPSHOT}?after=${encodeURIComponent(snapshot.revision)}&waitMs=20000`
        )
        await settle(200)
        acp.fake.put({
          scopeRef: SEAT,
          subject: 'seat',
          ns: 'hrc',
          kind: 'asks',
          id: 'open',
          body: asksBody({ ask: 'Ship it now?' }),
          by: 'agent:smokey',
        })
        const { body } = await pending
        expect(Date.now() - started).toBeLessThan(10_000)
        expect(body.revision).not.toBe(snapshot.revision)
        expect(body.entries.find((e) => e.seat.scopeRef === SEAT)?.rows[0]?.ask).toBe(
          'Ship it now?'
        )
      },
      { config: { pollMs: 50 } }
    )
  })

  test('waitMs above 25000 is malformed', async () => {
    await withC2Acp(async (acp) => {
      const { snapshot } = await snapshotEntry(acp)
      expect(
        (await acp.get(`${SNAPSHOT}?after=${encodeURIComponent(snapshot.revision)}&waitMs=25001`))
          .status
      ).toBe(400)
    })
  })

  test('with HRC gone it serves the last snapshot marked stale, and an action is not_submitted', async () => {
    await withC2Acp(async (acp) => {
      const { snapshot, entry } = await snapshotEntry(acp)
      await acp.fake.stop()
      await settle(300)
      const { status, body } = await acp.getJson<Snapshot>(SNAPSHOT)
      expect(status).toBe(200)
      // The kernel still answers; its own HRC feed is what stopped.
      expect(body.home).toMatchObject({ node: NODE, reachable: true, stale: true })
      expect(body.revision).toBe(snapshot.revision)
      const action = await acp.post(ACTIONS, answerRequest(entry))
      expect([200, 503]).toContain(action.status)
      expect(((await action.json()) as ActionResponse).ok).toBe(false)
    })
  })

  test('with no prior snapshot and HRC gone it answers 503 home_unavailable', async () => {
    await withC2Acp(
      async (acp) => {
        const { status, body } = await acp.getJson(SNAPSHOT)
        expect(status).toBe(503)
        expect(body).toEqual({ ok: false, code: 'home_unavailable' })
      },
      { hrcDownAtBoot: true }
    )
  })
})

describe('POST /v1/mobile/c2/v2/actions', () => {
  test('answer: one steer with the question, sent on the row, delivered claim, per-row ledger act', async () => {
    await withC2Acp(async (acp) => {
      const { entry } = await snapshotEntry(acp)
      const request = answerRequest(entry)
      const { status, body } = await acp.postJson<ActionResponse>(ACTIONS, request)
      expect(status).toBe(200)
      expect(body).toMatchObject({
        ok: true,
        outcome: 'sent',
        requestId: request.requestId,
        replayed: false,
      })
      expect(body.receipt).toMatchObject({ node: NODE, sessionRef: SEAT_REF, generation: 2 })
      expect(body.ledger?.hrcSeq).toBeNumber()
      expect(body.entry?.rows[0]?.state).toBe('sent')
      const sends = seatSends(acp)
      expect(sends).toHaveLength(1)
      // Rev 5.2 (T-13271): Lance's answer is HRC's steer, keyed by the request id, with no fences or enter.
      expect(sends[0]?.path).toBe('/v1/submissions/steer')
      const steer = sends[0]?.body as { body: string }
      expect(steer).toEqual({
        target: SEAT_REF,
        body: expect.any(String),
        origin: { principalRef: 'agent:lance' },
        idempotencyKey: request.requestId,
      })
      // Rev 5.6 §6c: the seat gets the c2 header line, then Lance's text; the row's sent.text stays his text alone.
      const delivered = splitDeliveredAnswer(steer.body)
      expect(delivered.header).toMatch(ANSWER_HEADER)
      expect(delivered.rest).toBe(ANSWER_TEXT)
      const sent = (acp.record().body as { questions: Array<{ sent?: Record<string, unknown> }> })
        .questions[0]?.sent
      expect(sent).toMatchObject({
        by: 'agent:lance',
        text: ANSWER_TEXT,
        runId: body.receipt?.runId,
      })
      expect(acp.record().updatedBy).toBe('system:c2-controller')
      const claim = acp.fake.find(SEAT, 'receipt', 'answer:ship', null)
      expect(claim?.body).toMatchObject({
        requestId: request.requestId,
        rowId: 'ship',
        outcome: 'delivered',
      })
      const receipt = acp.fake.find(SEAT, 'receipt', request.requestId, null)
      expect(receipt?.body).toMatchObject({ v: 2, stage: 'done', result: { outcome: 'sent' } })
      const acts = acp.fake.ledger.filter((e) => e.eventKind === 'session.annotation.action')
      expect(acts).toHaveLength(1)
      expect(acts[0]?.payload).toMatchObject({ kind: 'asks', id: 'open', action: 'answered' })
    })
  })

  test('a replay answers the recorded outcome without a second send; another payload is request_mismatch', async () => {
    await withC2Acp(async (acp) => {
      const { entry } = await snapshotEntry(acp)
      const request = answerRequest(entry)
      const first = await acp.postJson<ActionResponse>(ACTIONS, request)
      const again = await acp.postJson<ActionResponse>(ACTIONS, request)
      expect(again.body).toMatchObject({ outcome: 'sent', replayed: true })
      expect(again.body.receipt).toEqual(first.body.receipt)
      const other = await acp.postJson<ActionResponse>(ACTIONS, {
        ...request,
        text: 'something else',
      })
      expect(other.body.outcome).toBe('request_mismatch')
      expect(seatSends(acp)).toHaveLength(1)
    })
  })

  test('two clients racing one row: exactly one send, the other card_not_open', async () => {
    await withC2Acp(async (acp) => {
      const { entry } = await snapshotEntry(acp)
      const [a, b] = await Promise.all([
        acp.postJson<ActionResponse>(ACTIONS, answerRequest(entry)),
        acp.postJson<ActionResponse>(ACTIONS, answerRequest(entry)),
      ])
      expect([a.body.outcome, b.body.outcome].sort()).toEqual(['card_not_open', 'sent'])
      expect(seatSends(acp)).toHaveLength(1)
    })
  })

  test('a stale expectUpdatedAt is card_not_open with no send', async () => {
    await withC2Acp(async (acp) => {
      const { entry } = await snapshotEntry(acp)
      acp.fake.put({
        scopeRef: SEAT,
        subject: 'seat',
        ns: 'hrc',
        kind: 'asks',
        id: 'open',
        body: asksBody({ why: 'changed' }),
        by: 'agent:smokey',
      })
      await settle(200)
      const { body } = await acp.postJson<ActionResponse>(ACTIONS, answerRequest(entry))
      expect(body.outcome).toBe('card_not_open')
      expect(seatSends(acp)).toHaveLength(0)
    })
  })

  test('the server derives edited from the assembled text, not the phone claim; the stamp is what was sent', async () => {
    await withC2Acp(async (acp) => {
      const { entry } = await snapshotEntry(acp)
      const text = `1. ${ASK} — Ship after 5pm.`
      await acp.postJson<ActionResponse>(ACTIONS, answerRequest(entry, { text, edited: false }))
      const acts = acp.fake.ledger.filter((e) => e.eventKind === 'session.annotation.action')
      expect((acts[0]?.payload as { attributes?: { edited?: boolean } }).attributes?.edited).toBe(
        true
      )
      expect(
        (acp.record().body as { questions: Array<{ sent?: { text: string } }> }).questions[0]?.sent
          ?.text
      ).toBe(text)
    })
  })

  test('empty text is invalid_text; an answer for no open row is invalid_action; neither sends', async () => {
    await withC2Acp(async (acp) => {
      const { entry } = await snapshotEntry(acp)
      expect(
        (await acp.postJson<ActionResponse>(ACTIONS, answerRequest(entry, { text: '  ' }))).body
          .outcome
      ).toBe('invalid_text')
      expect(
        (
          await acp.postJson<ActionResponse>(
            ACTIONS,
            answerRequest(entry, { answers: [{ id: 'ship', later: true }] })
          )
        ).body.outcome
      ).toBe('invalid_action')
      expect(seatSends(acp)).toHaveLength(0)
    })
  })

  test('jump returns the seat identity, records the act, and sends nothing', async () => {
    await withC2Acp(async (acp) => {
      const { entry } = await snapshotEntry(acp)
      const { body } = await acp.postJson<ActionResponse>(ACTIONS, {
        requestId: newRequestId(),
        key: entry.key,
        expectUpdatedAt: entry.expectUpdatedAt,
        actionId: 'jump',
        kind: 'jump',
        recommended: false,
        edited: false,
      })
      expect(body).toMatchObject({
        ok: true,
        outcome: 'opened',
        open: {
          node: NODE,
          sessionRef: SEAT_REF,
          hostSessionId: 'hsid-c2fixture-acp',
          generation: 2,
        },
      })
      expect(seatSends(acp)).toHaveLength(0)
    })
  })

  test('elucidate reaches Vesta with the exact line; the row shows pending', async () => {
    await withC2Acp(async (acp) => {
      const { entry } = await snapshotEntry(acp)
      const { body } = await acp.postJson<ActionResponse>(ACTIONS, {
        requestId: newRequestId(),
        key: entry.key,
        expectUpdatedAt: entry.expectUpdatedAt,
        actionId: 'elucidate:ship',
        kind: 'elucidate',
        rowId: 'ship',
        recommended: false,
        edited: false,
      })
      expect(body.outcome).toBe('requested')
      const toVesta = acp.fake
        .literalInputs()
        .filter(
          (c) =>
            (c.body as { selector?: { sessionRef?: string } }).selector?.sessionRef ===
            `${VESTA}/lane:main`
        )
      expect(toVesta.map((c) => (c.body as { text: string }).text)).toEqual([
        `[c2] elucidate ${SEAT}#ship`,
      ])
      expect(body.entry?.rows[0]?.detail.status).toBe('pending')
    })
  })

  test('a malformed body is 400 invalid_request', async () => {
    await withC2Acp(async (acp) => {
      const response = await acp.post(ACTIONS, '{not json')
      expect(response.status).toBe(400)
      const missing = await acp.postJson(ACTIONS, { requestId: 'x' })
      expect(missing.status).toBe(400)
      expect(missing.body).toMatchObject({ ok: false, code: 'invalid_request' })
    })
  })
})

describe('GET /v1/mobile/c2/v2/actions/:requestId', () => {
  test('reads the receipt back without any write or send; absent is receipt_missing; sessionRef is required', async () => {
    await withC2Acp(async (acp) => {
      const { entry } = await snapshotEntry(acp)
      const request = answerRequest(entry)
      await acp.postJson(ACTIONS, request)
      await settle(300) // the acted line to Vesta goes out after the response
      const writes = writesOf(acp)
      const { status, body } = await acp.getJson<ActionResponse>(
        reconcilePath(request.requestId, SEAT_REF)
      )
      expect(status).toBe(200)
      expect(body).toMatchObject({ ok: true, outcome: 'sent', replayed: true })
      expect(writesOf(acp)).toBe(writes)
      const missing = await acp.getJson<ActionResponse>(reconcilePath('nope', SEAT_REF))
      expect(missing.body).toMatchObject({
        ok: false,
        outcome: 'unknown_outcome',
        reason: 'receipt_missing',
      })
      expect((await acp.get(`/v1/mobile/c2/v2/actions/${request.requestId}`)).status).toBe(400)
    })
  })
})

describe('the existing mobile gate covers /v1/mobile/c2/v2/* unchanged', () => {
  test('enforcing: a tokenless tailnet peer is 401, a paired bearer reaches the snapshot', async () => {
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
        const denied = await call({})
        expect(denied?.status).toBe(401)
        const allowed = await call({ authorization: `Bearer ${redeemed.token}` })
        expect(allowed?.status).toBe(200)
        expect(((await allowed?.json()) as Snapshot).wire).toBe(2)
      },
      { mobileAuthStore: store }
    )
  })
})

type FeedItem = {
  itemId: string
  kind: string
  state: string
  firstSeenAt: string
  rowId?: string
  ask?: string
  answerable: boolean
  waiting: boolean
  key?: { sessionRef: string; subject: 'seat'; ns: string; kind: string; id: string }
  recordUpdatedAt?: string
  recordIndex?: number
  close?: { cause: string }
  answer?: { option?: string; recommended: boolean; edited: boolean }
  seat: { scopeRef: string; callSign: string }
}

describe('rev 5 feed (timeline-feed r3.1 §2.10)', () => {
  test('the snapshot carries the controller-written item beside entries; a feed-only answer closes it answered', async () => {
    await withC2Acp(async (acp) => {
      let item: FeedItem | undefined
      for (let i = 0; i < 40 && item === undefined; i++) {
        const { body } = await acp.getJson<Snapshot & { feed: FeedItem[] }>(SNAPSHOT)
        item = body.feed?.find((x) => x.seat.scopeRef === SEAT && x.rowId === 'ship')
        if (item === undefined) await settle(100)
      }
      if (item === undefined) throw new Error('no feed item for the fixture row')
      const { snapshot, entry } = await snapshotEntry(acp)
      expect(snapshot.entries.length).toBeGreaterThan(0)
      expect(item).toMatchObject({
        kind: 'row',
        state: 'open',
        ask: ASK,
        answerable: true,
        waiting: false,
        withVestaUntil: new Date(Date.parse(item.firstSeenAt) + 15 * 60_000).toISOString(),
        recordIndex: 0,
      })
      expect(new Date(item.firstSeenAt).toISOString()).toBe(item.firstSeenAt)
      expect(item.key).toEqual(entry.key)
      expect(item.recordUpdatedAt).toBe(entry.expectUpdatedAt)
      const stored = acp.fake.find(SEAT, 'item', item.itemId, null)
      expect(stored?.by ?? stored?.updatedBy).toBe('system:c2-controller')

      const request = {
        requestId: newRequestId(),
        key: item.key,
        expectUpdatedAt: item.recordUpdatedAt,
        actionId: 'answers',
        kind: 'answer',
        answers: [{ id: 'ship', option: 'Ship' }],
        text: ANSWER_TEXT,
        recommended: true,
        edited: false,
      }
      expect((await acp.postJson<ActionResponse>(ACTIONS, request)).body.outcome).toBe('sent')
      let closed: FeedItem | undefined
      for (let i = 0; i < 40 && closed?.state !== 'closed'; i++) {
        await settle(100)
        const { body } = await acp.getJson<Snapshot & { feed: FeedItem[] }>(SNAPSHOT)
        closed = body.feed.find((x) => x.itemId === item!.itemId)
      }
      expect(closed).toMatchObject({
        state: 'closed',
        close: { cause: 'answered' },
        answer: { option: 'Ship', recommended: true, edited: false },
      })
      const acts = acp.fake.ledger.filter((e) => e.eventKind === 'session.annotation.action')
      expect(acts.map((a) => a.payload)).toMatchObject([
        { attributes: { action: 'answered', rowId: 'ship', recommended: true, edited: false } },
      ])
    })
  })

  test('view=waiting carries 72h settled items (answered, decided, Vesta stale/duplicate) and omits excluded or older closes', async () => {
    const now = Date.now()
    const isoAgo = (hours: number) => new Date(now - hours * 3600_000).toISOString()
    const recentFirst = isoAgo(24)
    const oldFirst = isoAgo(96)
    const recentClose = isoAgo(2)
    const oldClose = isoAgo(73)

    const seedClosed = (
      fake: Parameters<NonNullable<Parameters<typeof withC2Acp>[1]>['beforeBoot']>[0],
      scopeRef: string,
      id: string,
      body: Record<string, unknown>
    ) => {
      fake.put({
        scopeRef,
        subject: 'seat',
        ns: 'c2',
        kind: 'item',
        id,
        body: { v: 1, state: 'closed', ...body },
        by: 'system:c2-controller',
      })
    }

    await withC2Acp(
      async (acp) => {
        const { status: fullStatus, body: full } = await acp.getJson<
          Snapshot & { feed: FeedItem[] }
        >(SNAPSHOT)
        const { status: waitStatus, body: waiting } = await acp.getJson<
          Snapshot & { feed: FeedItem[] }
        >(`${SNAPSHOT}?view=waiting`)
        expect(fullStatus).toBe(200)
        expect(waitStatus).toBe(200)

        // All 12 seeded closed items are present in the full 7-day feed.
        const fullIds = new Set(full.feed.map((i) => i.itemId))
        for (const id of [
          'r:ans-recent@1',
          'd:dec-recent',
          'r:stale-vesta@1',
          'r:dup-vesta@1',
          'r:withdrawn-recent@1',
          'r:deleted-recent@1',
          'b:moved-on-recent',
          'b:carded-recent',
          'r:stale-other@1',
          'r:dup-other@1',
          'r:ans-old@1',
          'd:dec-old',
        ]) {
          expect(fullIds.has(id)).toBe(true)
        }

        const waitingClosed = waiting.feed.filter((i) => i.state === 'closed')
        expect(waitingClosed.map((i) => i.itemId).sort()).toEqual([
          'd:dec-recent',
          'r:ans-recent@1',
          'r:dup-vesta@1',
          'r:stale-vesta@1',
        ])

        // Whole items as they are in the full feed; counts, entries, revision, answerability unchanged.
        const fullById = new Map(full.feed.map((i) => [i.itemId, i]))
        for (const item of waitingClosed) {
          expect(item).toEqual(fullById.get(item.itemId)!)
          expect(item.answerable).toBe(false)
          expect(item.waiting).toBe(false)
        }
        expect(waiting.counts).toEqual(full.counts)
        expect(waiting.entries).toEqual(full.entries)
        expect(waiting.revision).toBe(full.revision)
      },
      {
        beforeBoot: (fake) => {
          seedClosed(fake, SEAT, 'r:ans-recent@1', {
            kind: 'row',
            rowId: 'ans-recent',
            rowGoneAt: recentClose,
            firstSeenAt: recentFirst,
            ask: 'Recent answered?',
            close: { cause: 'answered', at: recentClose, by: 'agent:lance' },
            answer: {
              text: 'Yes',
              by: 'agent:lance',
              at: recentClose,
              recommended: true,
              edited: false,
            },
          })
          seedClosed(fake, VESTA, 'd:dec-recent', {
            kind: 'decided',
            firstSeenAt: recentClose,
            seat: SEAT,
            ask: 'Recent decided?',
            decision: 'Shipped by Vesta.',
            close: { cause: 'decided', at: recentClose, by: 'agent:vesta' },
          })
          seedClosed(fake, SEAT, 'r:stale-vesta@1', {
            kind: 'row',
            rowId: 'stale-vesta',
            rowGoneAt: recentClose,
            firstSeenAt: recentFirst,
            ask: 'Recent stale by vesta?',
            close: { cause: 'stale', at: recentClose, by: 'agent:vesta', why: 'stale: done' },
          })
          seedClosed(fake, SEAT, 'r:dup-vesta@1', {
            kind: 'row',
            rowId: 'dup-vesta',
            rowGoneAt: recentClose,
            firstSeenAt: recentFirst,
            ask: 'Recent duplicate by vesta?',
            close: {
              cause: 'duplicate',
              at: recentClose,
              by: 'agent:vesta',
              why: 'duplicate of x',
            },
          })
          seedClosed(fake, SEAT, 'r:withdrawn-recent@1', {
            kind: 'row',
            rowId: 'withdrawn-recent',
            rowGoneAt: recentClose,
            firstSeenAt: recentFirst,
            ask: 'Withdrawn?',
            close: { cause: 'withdrawn', at: recentClose },
          })
          seedClosed(fake, SEAT, 'r:deleted-recent@1', {
            kind: 'row',
            rowId: 'deleted-recent',
            rowGoneAt: recentClose,
            firstSeenAt: recentFirst,
            ask: 'Deleted?',
            close: { cause: 'deleted', at: recentClose },
          })
          seedClosed(fake, SEAT, 'b:moved-on-recent', {
            kind: 'basic',
            firstSeenAt: recentFirst,
            attentionAt: recentFirst,
            excerpt: 'Moved on',
            close: { cause: 'moved_on', at: recentClose },
          })
          seedClosed(fake, SEAT, 'b:carded-recent', {
            kind: 'basic',
            firstSeenAt: recentFirst,
            attentionAt: recentFirst,
            excerpt: 'Carded',
            close: { cause: 'carded', at: recentClose },
          })
          seedClosed(fake, SEAT, 'r:stale-other@1', {
            kind: 'row',
            rowId: 'stale-other',
            rowGoneAt: recentClose,
            firstSeenAt: recentFirst,
            ask: 'Stale by non-vesta?',
            close: { cause: 'stale', at: recentClose, by: 'agent:smokey', why: 'stale: other' },
          })
          seedClosed(fake, SEAT, 'r:dup-other@1', {
            kind: 'row',
            rowId: 'dup-other',
            rowGoneAt: recentClose,
            firstSeenAt: recentFirst,
            ask: 'Duplicate without vesta?',
            close: { cause: 'duplicate', at: recentClose },
          })
          seedClosed(fake, SEAT, 'r:ans-old@1', {
            kind: 'row',
            rowId: 'ans-old',
            rowGoneAt: oldClose,
            firstSeenAt: oldFirst,
            ask: 'Older than 72h answered?',
            close: { cause: 'answered', at: oldClose, by: 'agent:lance' },
            answer: {
              text: 'Old',
              by: 'agent:lance',
              at: oldClose,
              recommended: true,
              edited: false,
            },
          })
          seedClosed(fake, VESTA, 'd:dec-old', {
            kind: 'decided',
            firstSeenAt: oldClose,
            seat: SEAT,
            ask: 'Older than 72h decided?',
            decision: 'Old decision.',
            close: { cause: 'decided', at: oldClose, by: 'agent:vesta' },
          })
        },
      }
    )
  })
})
