import { describe, expect, test } from 'bun:test'

import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openInterfaceStore } from 'acp-interface-store'
import { WidgetValidationError, openAcpStateStore } from 'acp-state-store'
import { resolveAcpServerDeps } from '../../src/deps.js'
import { steerMobileSeatEnvelope } from '../../src/handlers/mobile-seat-delivery.js'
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
import { SeatRestartRefusal } from '../../src/kernel-client.js'
import { createMobileAuthStore } from '../../src/mobile-auth/store.js'
import { WidgetEventHub } from '../../src/mobile-widgets/hub.js'
import type { WidgetChange, WidgetsClient } from '../../src/mobile-widgets/widgets-client.js'

const localPeer = { address: '127.0.0.1' }
const remotePeer = { address: '100.73.60.99' }
const tick = () => new Promise((resolve) => setTimeout(resolve, 15))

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

/**
 * A fake of the kernel widgets module over ACP's old repo, mirroring
 * `modules/widgets/widgets.py`: same answers, change records and send flow.
 */
function makeFakeWidgetsClient(hrcClient?: ReturnType<typeof makeFakeHrc>['hrcClient']) {
  const store = openAcpStateStore({ dbPath: ':memory:' })
  const repo = store.mobileWidgets
  const epoch = randomUUID()
  let seq = 0
  let evictedThrough = 0
  const ring: WidgetChange[] = []
  const sends = new Map<string, { widgetId: string; requestId?: string }>()

  const publish = (type: string, fields: Record<string, unknown>): void => {
    seq += 1
    ring.push({ seq, type, ...fields } as WidgetChange)
    while (ring.length > 500) evictedThrough = Math.max(evictedThrough, ring.shift()!.seq)
  }
  const translate = (error: unknown): never => {
    if (error instanceof WidgetValidationError) {
      throw new SeatRestartRefusal(error.code, error.message, { status: error.status })
    }
    throw error
  }
  const notFound = (widgetId: string): never => {
    throw new SeatRestartRefusal('widget_not_found', `widget ${widgetId} not found`, {
      status: 404,
    })
  }

  const client: WidgetsClient = {
    async list(args) {
      return { ok: true, epoch, seq, widgets: repo.list(args) }
    },
    async get(widgetId, version) {
      try {
        const widget = repo.get(widgetId, version)
        if (!widget) notFound(widgetId)
        return { ok: true, epoch, seq, widget: widget! }
      } catch (error) {
        return translate(error)
      }
    },
    async changes(clientEpoch, since = 0) {
      if ((clientEpoch && clientEpoch !== epoch) || since > seq || since < evictedThrough) {
        return { ok: true, epoch, seq, reset: true, changes: [] }
      }
      return { ok: true, epoch, seq, reset: false, changes: ring.filter((c) => c.seq > since) }
    },
    async put({ body, widgetId, replaceHtml }) {
      try {
        const snapshot = replaceHtml
          ? repo.putHtml(widgetId!, {
              html: body['html'] as string,
              title: typeof body['title'] === 'string' ? body['title'] : undefined,
              fit: body['fit'] as never,
              target: 'target' in body ? (body['target'] as never) : undefined,
            })
          : repo.createOrUpsert({
              widgetId:
                widgetId ?? (typeof body['widgetId'] === 'string' ? body['widgetId'] : undefined),
              title: typeof body['title'] === 'string' ? body['title'] : undefined,
              html: typeof body['html'] === 'string' ? body['html'] : undefined,
              fit: body['fit'] as never,
              state: body['state'] as Record<string, unknown> | undefined,
              target: body['target'] as never,
              seatScopeRef:
                body['seatScopeRef'] === null
                  ? null
                  : typeof body['seatScopeRef'] === 'string'
                    ? body['seatScopeRef']
                    : undefined,
              threadId:
                body['threadId'] === null
                  ? null
                  : typeof body['threadId'] === 'string'
                    ? body['threadId']
                    : undefined,
            })
        publish('widget.updated', {
          widgetId: snapshot.widgetId,
          revision: snapshot.revision,
          stateRevision: snapshot.stateRevision,
        })
        if (!replaceHtml && 'state' in body) {
          publish('widget.state', {
            widgetId: snapshot.widgetId,
            revision: snapshot.state.revision,
          })
        }
        return { ok: true, epoch, seq, widget: snapshot }
      } catch (error) {
        return translate(error)
      }
    },
    async edit(widgetId, body) {
      try {
        const snapshot = repo.editHtml(widgetId, {
          edits: body['edits'] as never,
          title: typeof body['title'] === 'string' ? body['title'] : undefined,
        })
        publish('widget.updated', {
          widgetId,
          revision: snapshot.revision,
          stateRevision: snapshot.stateRevision,
        })
        return { ok: true, epoch, seq, widget: snapshot }
      } catch (error) {
        return translate(error)
      }
    },
    async state(widgetId, body) {
      try {
        const result = repo.patchState(widgetId, {
          ops: body['ops'] as never,
          expectedRevision:
            typeof body['expectedRevision'] === 'number' ? body['expectedRevision'] : undefined,
        })
        if (!result.ok) {
          return {
            ok: false,
            epoch,
            seq,
            code: result.code,
            error: result.error,
            widgetId,
            revision: result.revision,
            value: result.value,
          }
        }
        const requestId = typeof body['requestId'] === 'string' ? body['requestId'] : undefined
        publish('widget.state', {
          widgetId,
          revision: result.revision,
          ...(requestId ? { requestId } : {}),
        })
        return {
          ok: true,
          epoch,
          seq,
          widgetId: result.widgetId,
          revision: result.revision,
          value: result.value,
          ...(requestId ? { requestId } : {}),
        }
      } catch (error) {
        return translate(error)
      }
    },
    async target(widgetId, body) {
      try {
        const snapshot = repo.setTarget(widgetId, {
          target: body['target'] as never,
          seatScopeRef:
            body['seatScopeRef'] === null
              ? null
              : typeof body['seatScopeRef'] === 'string'
                ? body['seatScopeRef']
                : undefined,
        })
        publish('widget.updated', {
          widgetId,
          revision: snapshot.revision,
          stateRevision: snapshot.stateRevision,
        })
        return { ok: true, epoch, seq, widget: snapshot }
      } catch (error) {
        return translate(error)
      }
    },
    async error(widgetId, body) {
      try {
        const result = repo.recordError(widgetId, {
          revision: typeof body['revision'] === 'number' ? body['revision'] : undefined,
          device: body['device'] as never,
          kind: body['kind'] as never,
          message: body['message'] as string,
          line: typeof body['line'] === 'number' ? body['line'] : null,
          column: typeof body['column'] === 'number' ? body['column'] : null,
          stack: typeof body['stack'] === 'string' ? body['stack'] : null,
        })
        if (result.ignored) return { ok: true, epoch, seq, ignored: true }
        publish('widget.error', {
          widgetId,
          revision: result.error.revision,
          errorId: result.error.id,
        })
        return { ok: true, epoch, seq, ignored: false, error: result.error, count: result.count }
      } catch (error) {
        return translate(error)
      }
    },
    async archive(widgetId) {
      try {
        if (!repo.archive(widgetId)) notFound(widgetId)
        publish('widget.archived', { widgetId })
        return { ok: true, epoch, seq, widgetId, archived: true }
      } catch (error) {
        return translate(error)
      }
    },
    async send(widgetId, body) {
      const requestId = typeof body['requestId'] === 'string' ? body['requestId'] : undefined
      const key =
        typeof body['idempotencyKey'] === 'string' && body['idempotencyKey'].trim()
          ? body['idempotencyKey'].trim()
          : requestId
            ? `widget:${widgetId}:${requestId}`
            : `widget:${widgetId}:${randomUUID()}`
      try {
        const reservation = repo.reserveSend({
          widgetId,
          idempotencyKey: key,
          value: body['value'],
          expectedRevision:
            typeof body['expectedRevision'] === 'number' ? body['expectedRevision'] : undefined,
          ...('expectedTarget' in body
            ? {
                expectedTarget:
                  body['expectedTarget'] === null
                    ? null
                    : typeof body['expectedTarget'] === 'string'
                      ? body['expectedTarget']
                      : undefined,
              }
            : {}),
        })
        if (reservation.kind === 'error') {
          return {
            ok: false,
            epoch,
            seq,
            state: 'failed',
            code: reservation.code,
            error: reservation.error,
            ...(requestId ? { requestId } : {}),
          }
        }
        if (reservation.kind === 'conflict') {
          return {
            ok: false,
            epoch,
            seq,
            state: 'failed',
            code: reservation.code,
            error: reservation.error,
            ...(reservation.currentRevision !== undefined
              ? { currentRevision: reservation.currentRevision }
              : {}),
            ...(reservation.currentTarget !== undefined
              ? { currentTarget: reservation.currentTarget }
              : {}),
            ...(requestId ? { requestId } : {}),
          }
        }
        if (reservation.kind === 'replay') {
          const rec = reservation.record
          if (rec.state === 'resolved') {
            return {
              ok: true,
              epoch,
              seq,
              state: 'resolved',
              replayed: true,
              idempotencyKey: key,
              receipt: rec.receipt,
              ...(requestId ? { requestId } : {}),
            }
          }
          return {
            ok: false,
            epoch,
            seq,
            state: rec.state,
            replayed: true,
            idempotencyKey: key,
            ...(rec.state === 'failed'
              ? { error: rec.error ?? 'delivery failed' }
              : { error: rec.error ?? 'prior delivery outcome is pending or uncertain' }),
            ...(requestId ? { requestId } : {}),
          }
        }
        sends.set(key, { widgetId, ...(requestId ? { requestId } : {}) })
        // The module steers on a worker thread; the fake settles at once.
        const settled = hrcClient
          ? await steerMobileSeatEnvelope(
              hrcClient as never,
              reservation.resolvedSessionRef,
              reservation.record.envelopeText,
              key
            )
          : { state: 'failed' as const, receipt: null, error: 'HRC client not configured' }
        const saved = repo.settleSend({
          idempotencyKey: key,
          state: settled.state,
          receipt: settled.receipt,
          error: settled.error,
        })
        publish('widget.sendResult', {
          widgetId,
          idempotencyKey: key,
          state: saved.state,
          ok: saved.state === 'resolved',
          ...(requestId ? { requestId } : {}),
        })
        return {
          ok: false,
          epoch,
          seq,
          state: 'pending',
          idempotencyKey: key,
          ...(requestId ? { requestId } : {}),
        }
      } catch (error) {
        return translate(error)
      }
    },
    async sendResult(idempotencyKey) {
      const widget = repo.list({ includeArchived: true })
      void widget
      // Find the send through each widget's snapshot lastSend is not enough;
      // the fake tracks settled outcomes in the repo via a direct lookup.
      const record = (repo as unknown as { findSend?: (k: string) => unknown }).findSend?.(
        idempotencyKey
      )
      if (!record) {
        // Fall back: scan snapshots' lastSend.
        for (const summary of repo.list({ includeArchived: true })) {
          const snap = repo.get(summary.widgetId)
          if (snap?.lastSend?.idempotencyKey === idempotencyKey) {
            return {
              ok: snap.lastSend.state === 'resolved',
              epoch,
              seq,
              state: snap.lastSend.state,
              idempotencyKey,
              widgetId: snap.widgetId,
              receipt: snap.lastSend.receipt,
              error: snap.lastSend.error,
            }
          }
        }
        throw new SeatRestartRefusal('send_not_found', `send ${idempotencyKey} not found`, {
          status: 404,
        })
      }
      const rec = record as {
        widgetId: string
        state: string
        receipt: Record<string, unknown> | null
        error: string | null
      }
      return {
        ok: rec.state === 'resolved',
        epoch,
        seq,
        state: rec.state,
        idempotencyKey,
        widgetId: rec.widgetId,
        receipt: rec.receipt,
        error: rec.error,
      }
    },
  }
  return {
    client,
    repo,
    pushStateChanges(widgetId: string, count: number) {
      for (let i = 1; i <= count; i++) publish('widget.state', { widgetId, revision: i })
    },
  }
}

function makeTestServer(opts?: {
  hrcClient?: unknown
  enforceAuth?: boolean
}) {
  const interfaceStore = openInterfaceStore({ dbPath: ':memory:' })
  const authDir = mkdtempSync(join(tmpdir(), 'acp-widgets-auth-'))
  const auth = createMobileAuthStore({ path: join(authDir, 'mobile-auth.json') })
  if (opts?.enforceAuth) auth.setEnforce(true, { force: true })
  const fake = makeFakeWidgetsClient(opts?.hrcClient as never)
  const deps = resolveAcpServerDeps({
    interfaceStore,
    mobileAuthStore: auth,
    widgetsClient: fake.client,
    widgetHub: new WidgetEventHub(fake.client),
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
    fake,
    cleanup: () => rmSync(authDir, { recursive: true, force: true }),
  }
}

describe('ACP widgets adapter over the kernel module (T-18459)', () => {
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

    const staleErr = (await (
      await req('POST', '/v1/mobile/widgets/w-demo/errors', {
        revision: 1,
        device: 'ios',
        message: 'stale',
      })
    ).json()) as { ignored: boolean }
    expect(staleErr.ignored).toBe(true)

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

    const proto = await req('PATCH', '/v1/mobile/widgets/w-state/state', {
      ops: [{ op: 'set', path: ['__proto__', 'polluted'], value: true }],
    })
    expect(proto.status).toBe(400)
  })

  test('Send settlement: replay across widget edit succeeds & stale page/retarget refused 409', async () => {
    const fake = makeFakeHrc()
    const { req } = makeTestServer({ hrcClient: fake.hrcClient })

    await req('POST', '/v1/mobile/widgets', {
      widgetId: 'w-send',
      title: 'Decision v1',
      html: '<button>Approve</button>',
      target: { scopeRef: 'agent:neon:project:loggia:task:primary' },
    })

    const dry = (await (
      await req('POST', '/v1/mobile/widgets/w-send/send', { dryRun: true })
    ).json()) as { ok: boolean; dryRun: boolean; resolved: { hostSessionId: string } }
    expect(dry.ok).toBe(true)
    expect(dry.dryRun).toBe(true)
    expect(dry.resolved.hostSessionId).toBe('hsid-1')
    expect(fake.steerCalls.length).toBe(0)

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

    await req('PUT', '/v1/mobile/widgets/w-send/html', {
      title: 'Decision v2',
      html: '<button>Approve v2</button>',
      target: { scopeRef: 'agent:clod:project:loggia:task:other' },
    })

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
    expect(fake.steerCalls.length).toBe(1)

    const conflictKey = await req('POST', '/v1/mobile/widgets/w-send/send', {
      idempotencyKey: 'k-1',
      expectedRevision: 1,
      expectedTarget: 'agent:neon:project:loggia:task:primary/lane:main',
      value: { approved: false },
    })
    expect(conflictKey.status).toBe(409)
    expect(((await conflictKey.json()) as { code: string }).code).toBe('idempotency_conflict')

    const staleRev = await req('POST', '/v1/mobile/widgets/w-send/send', {
      idempotencyKey: 'k-stale-rev',
      expectedRevision: 1,
      expectedTarget: 'agent:neon:project:loggia:task:primary/lane:main',
      value: { secret: 'only-for-neon' },
    })
    expect(staleRev.status).toBe(409)
    expect(((await staleRev.json()) as { code: string }).code).toBe('stale_widget_revision')
    expect(fake.steerCalls.length).toBe(1)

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
    await tick()
    expect(frames[0]?.['type']).toBe('widget.catalog')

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

    handleMobileWebSocketMessage(
      ws,
      JSON.stringify({ type: 'widget.subscribe', id: 'sub-1', widgetId: 'w-live' })
    )
    await tick()
    expect(frames.some((f) => f['type'] === 'widget.snapshot' && f['id'] === 'sub-1')).toBe(true)

    await req('PATCH', '/v1/mobile/widgets/w-live/state', {
      ops: [{ op: 'set', path: ['step'], value: 2 }],
    })
    await tick()
    expect(
      frames.some((f) => f['type'] === 'widget.state' && f['id'] === 'sub-1' && f['revision'] === 1)
    ).toBe(true)

    closeMobileWebSocket(ws)
  })

  test('Event feed returns immediate reset:true on epoch mismatch and ring overflow', async () => {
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

    await restarted.req('POST', '/v1/mobile/widgets', { widgetId: 'w-ring', html: '<p>0</p>' })
    const startSnap = (await (await restarted.req('GET', '/v1/mobile/widgets')).json()) as {
      epoch: string
      seq: number
    }
    restarted.fake.pushStateChanges('w-ring', 520)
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

  test('Kernel down: a read answers 503 and a send answers failed', async () => {
    const down: WidgetsClient = {
      ...makeFakeWidgetsClient().client,
      async list() {
        throw new Error('connect ECONNREFUSED /kernel.sock')
      },
      async get() {
        throw new Error('connect ECONNREFUSED /kernel.sock')
      },
      async send() {
        throw new Error('connect ECONNREFUSED /kernel.sock')
      },
    }
    const interfaceStore = openInterfaceStore({ dbPath: ':memory:' })
    const authDir = mkdtempSync(join(tmpdir(), 'acp-widgets-auth-'))
    const auth = createMobileAuthStore({ path: join(authDir, 'mobile-auth.json') })
    try {
      const deps = resolveAcpServerDeps({
        interfaceStore,
        mobileAuthStore: auth,
        widgetsClient: down,
        widgetHub: new WidgetEventHub(down),
      })
      const server = createAcpServer(deps)
      const read = await server.handler(new Request('http://127.0.0.1:18470/v1/mobile/widgets'), {
        peer: localPeer,
      })
      expect(read.status).toBe(503)
      const send = await server.handler(
        new Request('http://127.0.0.1:18470/v1/mobile/widgets/w-x/send', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ value: { a: 1 } }),
        }),
        { peer: localPeer }
      )
      const sendJson = (await send.json()) as { ok: boolean; state: string }
      expect(sendJson.ok).toBe(false)
      expect(sendJson.state).toBe('failed')
    } finally {
      rmSync(authDir, { recursive: true, force: true })
    }
  })

  test('Hub retries a change whose read fails once, and delivers it exactly once', async () => {
    const fake = makeFakeWidgetsClient()
    await fake.client.put({ body: { widgetId: 'w-retry', html: '<p>r</p>' } })
    let failNext = false
    const flaky: WidgetsClient = {
      ...fake.client,
      async get(widgetId, version) {
        if (failNext) {
          failNext = false
          throw new SeatRestartRefusal('unavailable', 'slow read', { status: 503 })
        }
        return fake.client.get(widgetId, version)
      },
    }
    const hub = new WidgetEventHub(flaky)
    const events: Array<{ type: string; revision: number }> = []
    hub.subscribe((event) => {
      events.push({ type: event.type, revision: 'revision' in event ? event.revision : -1 })
    })
    await hub.sync()
    expect(events.filter((e) => e.type === 'widget.updated').length).toBe(1)
    failNext = true
    await fake.client.state('w-retry', { ops: [{ op: 'set', path: ['n'], value: 1 }] })
    await hub.sync()
    expect(events.filter((e) => e.type === 'widget.state').length).toBe(0)
    await hub.sync()
    expect(events.filter((e) => e.type === 'widget.state').length).toBe(1)
    await hub.sync()
    expect(events.filter((e) => e.type === 'widget.state').length).toBe(1)
    hub.stop()
  })

  test('Hub follows the changes record through its record reader', async () => {
    const fake = makeFakeWidgetsClient()
    await fake.client.put({ body: { widgetId: 'w-rec', html: '<p>r</p>' } })
    const hub = new WidgetEventHub(fake.client, {
      readRecord: async () => {
        const answer = await fake.client.changes()
        return { epoch: answer.epoch, seq: answer.seq }
      },
    })
    const events: string[] = []
    hub.subscribe((event) => events.push(event.type))
    await hub.sync()
    await fake.client.state('w-rec', { ops: [{ op: 'set', path: ['n'], value: 1 }] })
    // No direct sync call: the record follower or the wait loop must pick
    // the change up while this subscription listens.
    const answer = await hub.waitForEvents(1, 5_000)
    expect(answer.events.some((e) => e.type === 'widget.state')).toBe(true)
    expect(events.filter((t) => t === 'widget.state').length).toBe(1)
    hub.stop()
  })

  test('With nobody listening, the hub makes no widget reads', async () => {
    const fake = makeFakeWidgetsClient()
    let reads = 0
    const counting: WidgetsClient = {
      ...fake.client,
      async changes(epoch, since) {
        reads += 1
        return fake.client.changes(epoch, since)
      },
      async get(widgetId, version) {
        reads += 1
        return fake.client.get(widgetId, version)
      },
    }
    const hub = new WidgetEventHub(counting, {
      readRecord: async () => null,
    })
    await fake.client.put({ body: { widgetId: 'w-idle', html: '<p>i</p>' } })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(reads).toBe(0)
    const dispose = hub.subscribe(() => {})
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(reads).toBeGreaterThan(0)
    dispose()
    hub.stop()
  })

  test('Hub retries a change whose sync failed when the next commit lands', async () => {
    const fake = makeFakeWidgetsClient()
    await fake.client.put({ body: { widgetId: 'w-wake', html: '<p>w</p>' } })
    let failChanges = false
    const client: WidgetsClient = {
      ...fake.client,
      async changes(epoch, since) {
        if (failChanges) {
          failChanges = false
          throw new Error('kernel hiccup')
        }
        return fake.client.changes(epoch, since)
      },
    }
    // A commit waker the test drives by hand: wait() parks until woken.
    let generation = 0
    let wake: (() => void) | undefined
    const waker = {
      async token() {
        return generation
      },
      async wait(_since: number) {
        await new Promise<void>((resolve) => {
          wake = resolve
        })
        generation += 1
        return { generation, changed: true }
      },
    }
    const hub = new WidgetEventHub(client, {
      readRecord: async () => {
        const answer = await fake.client.changes()
        return { epoch: answer.epoch, seq: answer.seq }
      },
      commitWaker: waker as never,
    })
    const events: string[] = []
    hub.subscribe((event) => events.push(event.type))
    await hub.sync()
    expect(events).toEqual(['widget.updated'])

    failChanges = true
    await fake.client.state('w-wake', { ops: [{ op: 'set', path: ['n'], value: 1 }] })
    // One wake runs the follower into the failing sync; a second,
    // unrelated commit then retries it: the change must arrive without
    // the 30 s wait.
    await new Promise((resolve) => setTimeout(resolve, 50))
    wake?.()
    await new Promise((resolve) => setTimeout(resolve, 50))
    wake?.()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(events.filter((t) => t === 'widget.state').length).toBe(1)
    hub.stop()
  })

  test('A held subscription sees its snapshot before any newer event', async () => {
    const fake = makeFakeHrc()
    const { req, deps } = makeTestServer({ hrcClient: fake.hrcClient })
    await req('POST', '/v1/mobile/widgets', { widgetId: 'w-order', html: '<p>v1</p>' })

    // Capture revision 1, then hold every read of it until released: the
    // subscription's snapshot is delayed while the widget moves on.
    const client = deps.widgetsClient
    const realGet = client.get.bind(client)
    const captured = await realGet('w-order')
    let releaseGet: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseGet = resolve
    })
    let holding = true
    client.get = async (widgetId: string, version?: number) => {
      if (widgetId === 'w-order' && holding) {
        await gate
        return captured
      }
      return realGet(widgetId, version)
    }

    const match = parseMobileRouteKind('/v1/mobile/widgets/stream')
    if (!match) throw new Error('expected widgets route match')
    const frames: Array<Record<string, unknown>> = []
    const ws: MobileWebSocketLike = {
      data: buildMobileUpgradeData(deps, 'http://127.0.0.1:18470/v1/mobile/widgets/stream', match),
      send(msg: string) {
        frames.push(JSON.parse(msg) as Record<string, unknown>)
        return msg.length
      },
      close() {},
    }
    handleMobileWebSocketMessage(
      ws,
      JSON.stringify({ type: 'widget.subscribe', id: 'sub-order', widgetId: 'w-order' })
    )
    // While the snapshot is held, the widget moves to revision 2.
    await req('PUT', '/v1/mobile/widgets/w-order/html', { html: '<p>v2</p>' })
    holding = false
    releaseGet?.()
    await deps.widgetHub.sync()
    await deps.widgetHub.sync()
    await tick()
    const subFrames = frames.filter((f) => f['id'] === 'sub-order')
    expect(subFrames[0]?.['type']).toBe('widget.snapshot')
    expect(subFrames[1]?.['type']).toBe('widget.updated')
    expect(subFrames[1]?.['revision']).toBe(2)
    client.get = realGet
    closeMobileWebSocket(ws)
  })

  test('Bearer auth gate admits loopback & paired mobile device, refuses unpaired remote peer', async () => {
    const { req, auth, cleanup } = makeTestServer({ enforceAuth: true })
    try {
      expect((await req('GET', '/v1/mobile/widgets')).status).toBe(200)
      expect((await req('GET', '/v1/mobile/widgets', undefined, { peer: remotePeer })).status).toBe(
        401
      )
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
