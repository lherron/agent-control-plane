import { describe, expect, test } from 'bun:test'

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openInterfaceStore } from 'acp-interface-store'
import { openAcpStateStore } from 'acp-state-store'
import { resolveAcpServerDeps } from '../../src/deps.js'
import {
  type MobileWebSocketLike,
  buildMobileUpgradeData,
  parseMobileRouteKind,
} from '../../src/handlers/mobile-ws.js'
import {
  closeMobileWebSocket,
  handleMobileWebSocketMessage,
  openMobileWebSocket,
} from '../../src/handlers/mobile.js'
import { createAcpServer } from '../../src/index.js'
import { createMobileAuthStore } from '../../src/mobile-auth/store.js'

const localPeer = { address: '127.0.0.1' }
const remotePeer = { address: '100.73.60.99' }

function makeFakeHrc(opts?: {
  steerImpl?: (req: Record<string, unknown>) => Promise<Record<string, unknown>>
  sessions?: Array<{
    scopeRef: string
    laneRef: string
    hostSessionId: string
    generation: number
  }>
}) {
  const steerCalls: Array<Record<string, unknown>> = []
  const hrcClient = {
    listSessions: async (q: { scopeRef?: string; laneRef?: string }) => {
      const list = opts?.sessions ?? [
        {
          scopeRef: 'agent:neon:project:loggia:task:primary',
          laneRef: 'main',
          hostSessionId: 'hsid-1',
          generation: 4,
        },
        {
          scopeRef: 'agent:clod:project:loggia:task:other',
          laneRef: 'main',
          hostSessionId: 'hsid-2',
          generation: 1,
        },
      ]
      return list.filter(
        (s) => (!q.scopeRef || s.scopeRef === q.scopeRef) && (!q.laneRef || s.laneRef === q.laneRef)
      )
    },
    steer: async (req: Record<string, unknown>) => {
      steerCalls.push(req)
      if (opts?.steerImpl) return await opts.steerImpl(req)
      return {
        runId: `run-${steerCalls.length}`,
        hostSessionId: 'hsid-1',
        generation: 4,
        runtimeId: 'rt-1',
        status: 'admitted',
        effectiveDoor: 'steer',
      }
    },
  }
  return { hrcClient, steerCalls }
}

function makeTestServer(opts?: {
  hrcClient?: unknown
  enforceAuth?: boolean
}) {
  const stateStore = openAcpStateStore({ dbPath: ':memory:' })
  const interfaceStore = openInterfaceStore({ dbPath: ':memory:' })
  const authDir = mkdtempSync(join(tmpdir(), 'acp-widgets-auth-'))
  const auth = createMobileAuthStore({ path: join(authDir, 'mobile-auth.json') })
  if (opts?.enforceAuth) auth.setEnforce(true, { force: true })
  const deps = resolveAcpServerDeps({
    stateStore,
    interfaceStore,
    mobileAuthStore: auth,
    ...(opts?.hrcClient !== undefined ? { hrcClient: opts.hrcClient as never } : {}),
  })
  const server = createAcpServer(deps)
  const req = (
    method: string,
    path: string,
    body?: unknown,
    extra?: { peer?: { address: string }; authHeader?: string }
  ) =>
    server.handler(
      new Request(`http://127.0.0.1:18470${path}`, {
        method,
        ...(body !== undefined
          ? {
              headers: {
                'content-type': 'application/json',
                ...(extra?.authHeader ? { authorization: extra.authHeader } : {}),
              },
              body: JSON.stringify(body),
            }
          : extra?.authHeader
            ? { headers: { authorization: extra.authHeader } }
            : {}),
      }),
      { peer: extra?.peer ?? localPeer }
    )
  return {
    server,
    deps,
    req,
    auth,
    stateStore,
    cleanup: () => rmSync(authDir, { recursive: true, force: true }),
  }
}

describe('ACP Shared Mobile Widget Store (T-18233)', () => {
  test('CRUD, 20-version ring, surgical edits, and atomic error clearing', async () => {
    const { req } = makeTestServer()

    const createdRes = await req('POST', '/v1/mobile/widgets', {
      widgetId: 'w-demo',
      title: 'Triage Board',
      fit: 'scroll',
      html: '<div>Hello World</div>',
      state: { selected: 'a' },
      target: {
        command: 'session-switcher:deliver-text',
        params: { scopeRef: 'agent:neon:project:loggia:task:primary/lane:main' },
      },
    })
    expect(createdRes.status).toBe(200)
    const created = (await createdRes.json()) as { ok: boolean; widget: Record<string, unknown> }
    expect(created.ok).toBe(true)
    expect(created.widget['widgetId']).toBe('w-demo')
    expect(created.widget['revision']).toBe(1)
    expect(created.widget['stateRevision']).toBe(1)
    expect(created.widget['targetSessionRef']).toBe(
      'agent:neon:project:loggia:task:primary/lane:main'
    )
    expect(created.widget['seatScopeRef']).toBe('agent:neon:project:loggia:task:primary')

    // Report both Mac and iOS errors at rev 1
    const errMac = await req('POST', '/v1/mobile/widgets/w-demo/errors', {
      revision: 1,
      device: 'mac',
      kind: 'error',
      message: 'Mac boom',
      line: 12,
    })
    expect(errMac.status).toBe(200)
    const errIos = await req('POST', '/v1/mobile/widgets/w-demo/errors', {
      revision: 1,
      device: 'ios',
      kind: 'rejection',
      message: 'iOS boom',
    })
    expect(errIos.status).toBe(200)

    const fetched = (await (await req('GET', '/v1/mobile/widgets/w-demo')).json()) as {
      widget: { errors: Array<{ device: string; message: string }> }
    }
    expect(fetched.widget.errors.map((e) => [e.device, e.message])).toEqual([
      ['mac', 'Mac boom'],
      ['ios', 'iOS boom'],
    ])

    // Surgical edit advances revision and clears error ring
    const editRes = await req('POST', '/v1/mobile/widgets/w-demo/edit', {
      edits: [{ old: 'Hello World', new: 'Hello Mobile' }],
    })
    expect(editRes.status).toBe(200)
    const edited = (await editRes.json()) as {
      widget: { revision: number; html: string; errors: unknown[] }
    }
    expect(edited.widget.revision).toBe(2)
    expect(edited.widget.html).toBe('<div>Hello Mobile</div>')
    expect(edited.widget.errors).toEqual([])

    // Stale rev-1 error is ignored
    const staleErr = (await (
      await req('POST', '/v1/mobile/widgets/w-demo/errors', {
        revision: 1,
        device: 'ios',
        message: 'stale',
      })
    ).json()) as { ignored: boolean }
    expect(staleErr.ignored).toBe(true)

    // Ambiguous/missing edit fails atomically without mutating
    const badEdit = await req('POST', '/v1/mobile/widgets/w-demo/edit', {
      edits: [
        { old: 'Hello Mobile', new: 'Changed' },
        { old: 'NotPresent', new: 'X' },
      ],
    })
    expect(badEdit.status).toBe(400)
    const afterBad = (await (await req('GET', '/v1/mobile/widgets/w-demo')).json()) as {
      widget: { revision: number; html: string }
    }
    expect(afterBad.widget.revision).toBe(2)
    expect(afterBad.widget.html).toBe('<div>Hello Mobile</div>')

    // Historical version readback + 20-version cap
    for (let i = 3; i <= 24; i++) {
      const r = await req('PUT', '/v1/mobile/widgets/w-demo/html', { html: `<p>v${i}</p>` })
      expect(r.status).toBe(200)
    }
    const latest = (await (await req('GET', '/v1/mobile/widgets/w-demo')).json()) as {
      widget: { revision: number; versionCount: number; versions: Array<{ version: number }> }
    }
    expect(latest.widget.revision).toBe(24)
    expect(latest.widget.versionCount).toBe(20)
    expect(latest.widget.versions[0]?.version).toBe(5)
    expect((await req('GET', '/v1/mobile/widgets/w-demo?version=4')).status).toBe(404)
    const v5 = (await (await req('GET', '/v1/mobile/widgets/w-demo?version=5')).json()) as {
      widget: { html: string; revision: number }
    }
    expect(v5.widget.html).toBe('<p>v5</p>')
  })

  test('Fenced state patches reject 409 mismatch and prototype keys', async () => {
    const { req } = makeTestServer()
    await req('POST', '/v1/mobile/widgets', {
      widgetId: 'w-state',
      html: '<p>s</p>',
      state: { count: 1 },
    })

    const okPatch = await req('PATCH', '/v1/mobile/widgets/w-state/state', {
      expectedRevision: 1,
      ops: [{ op: 'set', path: ['count'], value: 2 }],
      requestId: 'st-1',
    })
    expect(okPatch.status).toBe(200)
    expect(await okPatch.json()).toEqual({
      ok: true,
      widgetId: 'w-state',
      revision: 2,
      value: { count: 2 },
      requestId: 'st-1',
    })

    // Stale expectedRevision returns 409 with authoritative revision/value
    const conflict = await req('PATCH', '/v1/mobile/widgets/w-state/state', {
      expectedRevision: 1,
      ops: [{ op: 'set', path: ['count'], value: 99 }],
      requestId: 'st-2',
    })
    expect(conflict.status).toBe(409)
    const conflictJson = (await conflict.json()) as {
      ok: boolean
      code: string
      revision: number
      value: Record<string, unknown>
    }
    expect(conflictJson.ok).toBe(false)
    expect(conflictJson.code).toBe('revision_mismatch')
    expect(conflictJson.revision).toBe(2)
    expect(conflictJson.value).toEqual({ count: 2 })

    // Prototype pollution key refused
    const proto = await req('PATCH', '/v1/mobile/widgets/w-state/state', {
      ops: [{ op: 'set', path: ['__proto__', 'polluted'], value: true }],
    })
    expect(proto.status).toBe(400)
  })

  test('Send settlement: replay across widget edit succeeds (Daedalus Flaw 3) & stale page/retarget refused 409 (Flaw 4)', async () => {
    const fake = makeFakeHrc()
    const { req } = makeTestServer({ hrcClient: fake.hrcClient })

    await req('POST', '/v1/mobile/widgets', {
      widgetId: 'w-send',
      title: 'Decision v1',
      html: '<button>Approve</button>',
      target: { scopeRef: 'agent:neon:project:loggia:task:primary' },
    })

    // Dry-run preflight resolves without steering
    const dry = (await (
      await req('POST', '/v1/mobile/widgets/w-send/send', { dryRun: true })
    ).json()) as { ok: boolean; dryRun: boolean; resolved: { hostSessionId: string } }
    expect(dry.ok).toBe(true)
    expect(dry.dryRun).toBe(true)
    expect(dry.resolved.hostSessionId).toBe('hsid-1')
    expect(fake.steerCalls.length).toBe(0)

    // Real send at rev 1 with matching expectedRevision & expectedTarget
    const first = (await (
      await req('POST', '/v1/mobile/widgets/w-send/send', {
        idempotencyKey: 'k-1',
        expectedRevision: 1,
        expectedTarget: 'agent:neon:project:loggia:task:primary/lane:main',
        value: { approved: true },
      })
    ).json()) as { ok: boolean; state: string; receipt: { runId: string } }
    expect(first.ok).toBe(true)
    expect(first.state).toBe('resolved')
    expect(first.receipt.runId).toBe('run-1')
    expect(fake.steerCalls.length).toBe(1)
    expect(String(fake.steerCalls[0]?.['body'])).toContain(
      '<widget-send instance="w-send" title="Decision v1" revision="1">'
    )

    // Agent now edits widget to rev 2 AND retargets to a different seat!
    await req('PUT', '/v1/mobile/widgets/w-send/html', {
      title: 'Decision v2',
      html: '<button>Approve v2</button>',
      target: { scopeRef: 'agent:clod:project:loggia:task:other' },
    })

    // Daedalus Flaw 3: replaying the EXACT SAME request (k-1) after rev/title/target changed
    // MUST still return the stored resolved receipt (NOT idempotency_conflict or stale_widget_revision)!
    const replay = (await (
      await req('POST', '/v1/mobile/widgets/w-send/send', {
        idempotencyKey: 'k-1',
        expectedRevision: 1,
        expectedTarget: 'agent:neon:project:loggia:task:primary/lane:main',
        value: { approved: true },
      })
    ).json()) as { ok: boolean; replayed: boolean; receipt: { runId: string } }
    expect(replay.ok).toBe(true)
    expect(replay.replayed).toBe(true)
    expect(replay.receipt.runId).toBe('run-1')
    expect(fake.steerCalls.length).toBe(1) // never re-steered!

    // Different payload under k-1 returns 409 idempotency_conflict
    const conflictKey = await req('POST', '/v1/mobile/widgets/w-send/send', {
      idempotencyKey: 'k-1',
      expectedRevision: 1,
      expectedTarget: 'agent:neon:project:loggia:task:primary/lane:main',
      value: { approved: false },
    })
    expect(conflictKey.status).toBe(409)
    expect(((await conflictKey.json()) as { code: string }).code).toBe('idempotency_conflict')

    // Daedalus Flaw 4: a NEW send from a stale client still displaying rev 1 is REFUSED 409
    const staleRev = await req('POST', '/v1/mobile/widgets/w-send/send', {
      idempotencyKey: 'k-stale-rev',
      expectedRevision: 1,
      expectedTarget: 'agent:neon:project:loggia:task:primary/lane:main',
      value: { secret: 'only-for-neon' },
    })
    expect(staleRev.status).toBe(409)
    expect(((await staleRev.json()) as { code: string }).code).toBe('stale_widget_revision')
    expect(fake.steerCalls.length).toBe(1)

    // A NEW send with rev 2 but stale target is ALSO refused 409 target_changed
    const staleTarget = await req('POST', '/v1/mobile/widgets/w-send/send', {
      idempotencyKey: 'k-stale-target',
      expectedRevision: 2,
      expectedTarget: 'agent:neon:project:loggia:task:primary/lane:main',
      value: { secret: 'only-for-neon' },
    })
    expect(staleTarget.status).toBe(409)
    expect(((await staleTarget.json()) as { code: string }).code).toBe('target_changed')
    expect(fake.steerCalls.length).toBe(1)
  })

  test('Uncertain steer outcome records state=unknown and replay never re-sends', async () => {
    const fake = makeFakeHrc({
      steerImpl: async () => ({ disposition: { type: 'accepted_without_run' } }),
    })
    const { req } = makeTestServer({ hrcClient: fake.hrcClient })
    await req('POST', '/v1/mobile/widgets', {
      widgetId: 'w-uncertain',
      html: '<p>u</p>',
      target: { scopeRef: 'agent:neon:project:loggia:task:primary' },
    })

    const res1 = (await (
      await req('POST', '/v1/mobile/widgets/w-uncertain/send', {
        idempotencyKey: 'k-u',
        value: { x: 1 },
      })
    ).json()) as { ok: boolean; state: string }
    expect(res1.ok).toBe(false)
    expect(res1.state).toBe('unknown')
    expect(fake.steerCalls.length).toBe(1)

    const res2 = (await (
      await req('POST', '/v1/mobile/widgets/w-uncertain/send', {
        idempotencyKey: 'k-u',
        value: { x: 1 },
      })
    ).json()) as { ok: boolean; state: string; replayed: boolean }
    expect(res2.ok).toBe(false)
    expect(res2.state).toBe('unknown')
    expect(res2.replayed).toBe(true)
    expect(fake.steerCalls.length).toBe(1)
  })

  test('Long-poll events endpoint and WebSocket widget stream fan out live updates', async () => {
    const { req, deps } = makeTestServer()

    // Connect a fake /v1/mobile/widgets/stream socket (works with NO hrcClient!)
    const match = parseMobileRouteKind('/v1/mobile/widgets/stream')
    if (!match) throw new Error('expected widgets route match')
    expect(match.kind).toBe('widgets')
    const frames: Array<Record<string, unknown>> = []
    const ws: MobileWebSocketLike = {
      data: buildMobileUpgradeData(deps, 'http://127.0.0.1:18470/v1/mobile/widgets/stream', match),
      send(msg: string) {
        frames.push(JSON.parse(msg) as Record<string, unknown>)
        return msg.length
      },
      close() {},
    }
    await openMobileWebSocket(ws)
    expect(frames[0]?.['type']).toBe('widget.catalog')

    // Start long-poll waiting from initial seq/epoch
    const initialList = (await (await req('GET', '/v1/mobile/widgets')).json()) as {
      epoch: string
      seq: number
    }
    expect(typeof initialList.epoch).toBe('string')
    expect(initialList.epoch.length).toBeGreaterThan(0)
    const pollPromise = req(
      'GET',
      `/v1/mobile/widgets/events?since=${initialList.seq}&epoch=${encodeURIComponent(initialList.epoch)}&waitMs=5000`
    )

    // Create widget -> wakes long-poll AND pushes widget.catalog on WS
    await req('POST', '/v1/mobile/widgets', {
      widgetId: 'w-live',
      title: 'Live',
      html: '<p>hi</p>',
    })

    const pollJson = (await (await pollPromise).json()) as {
      ok: boolean
      epoch: string
      seq: number
      reset: boolean
      events: Array<{ type: string; widgetId: string }>
    }
    expect(pollJson.ok).toBe(true)
    expect(pollJson.epoch).toBe(initialList.epoch)
    expect(pollJson.reset).toBe(false)
    expect(
      pollJson.events.some((e) => e.type === 'widget.updated' && e.widgetId === 'w-live')
    ).toBe(true)

    // Subscribe WS to w-live specifically
    handleMobileWebSocketMessage(
      ws,
      JSON.stringify({ type: 'widget.subscribe', id: 'sub-1', widgetId: 'w-live' })
    )
    expect(frames.some((f) => f['type'] === 'widget.snapshot' && f['id'] === 'sub-1')).toBe(true)

    await req('PATCH', '/v1/mobile/widgets/w-live/state', {
      ops: [{ op: 'set', path: ['step'], value: 2 }],
    })
    expect(
      frames.some((f) => f['type'] === 'widget.state' && f['id'] === 'sub-1' && f['revision'] === 1)
    ).toBe(true)

    closeMobileWebSocket(ws)
  })

  test('Event feed returns immediate reset:true on ACP restart (epoch mismatch) and ring overflow', async () => {
    const first = makeTestServer()
    await first.req('POST', '/v1/mobile/widgets', {
      widgetId: 'w-r',
      html: '<p>v1</p>',
    })
    const before = (await (await first.req('GET', '/v1/mobile/widgets')).json()) as {
      epoch: string
      seq: number
    }
    expect(before.seq).toBeGreaterThan(0)

    // Simulate ACP restart: fresh server/hub has a new epoch and seq starting at 0,
    // even if new commits advance seq past the old cursor.
    const restarted = makeTestServer()
    for (let i = 0; i < before.seq + 2; i++) {
      await restarted.req('POST', '/v1/mobile/widgets', {
        widgetId: `w-new-${i}`,
        html: `<p>${i}</p>`,
      })
    }
    const t0 = Date.now()
    const resetRes = (await (
      await restarted.req(
        'GET',
        `/v1/mobile/widgets/events?since=${before.seq}&epoch=${encodeURIComponent(before.epoch)}&waitMs=5000`
      )
    ).json()) as { ok: boolean; epoch: string; seq: number; reset: boolean; events: unknown[] }
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(resetRes.ok).toBe(true)
    expect(resetRes.reset).toBe(true)
    expect(resetRes.epoch).not.toBe(before.epoch)
    expect(resetRes.events).toEqual([])

    // Ring overflow (>500 events evicted past client cursor) also answers reset:true immediately
    await restarted.req('POST', '/v1/mobile/widgets', { widgetId: 'w-ring', html: '<p>0</p>' })
    const startSnap = (await (await restarted.req('GET', '/v1/mobile/widgets')).json()) as {
      epoch: string
      seq: number
    }
    for (let i = 1; i <= 520; i++) {
      restarted.deps.widgetHub.publish({
        type: 'widget.state',
        widgetId: 'w-ring',
        revision: i,
        value: { i },
      })
    }
    const overflow = (await (
      await restarted.req(
        'GET',
        `/v1/mobile/widgets/events?since=${startSnap.seq}&epoch=${encodeURIComponent(startSnap.epoch)}&waitMs=5000`
      )
    ).json()) as { ok: boolean; reset: boolean; seq: number; events: unknown[] }
    expect(overflow.ok).toBe(true)
    expect(overflow.reset).toBe(true)
    expect(overflow.seq).toBeGreaterThanOrEqual(startSnap.seq + 520)
    expect(overflow.events).toEqual([])
  })

  test('Bearer auth gate admits loopback & paired mobile device, refuses unpaired remote peer', async () => {
    const { req, auth, cleanup } = makeTestServer({ enforceAuth: true })
    try {
      // Loopback allowed without bearer
      expect((await req('GET', '/v1/mobile/widgets')).status).toBe(200)

      // Unpaired remote peer refused 401
      expect((await req('GET', '/v1/mobile/widgets', undefined, { peer: remotePeer })).status).toBe(
        401
      )

      // Paired mobile bearer admitted
      const minted = auth.mintPairingCode()
      const redeemed = auth.redeemPairingCode(minted.code, 'test-iphone')
      if (!redeemed) throw new Error('expected redeemed pairing')
      expect(
        (
          await req('GET', '/v1/mobile/widgets', undefined, {
            peer: remotePeer,
            authHeader: `Bearer ${redeemed.token}`,
          })
        ).status
      ).toBe(200)
    } finally {
      cleanup()
    }
  })
})
