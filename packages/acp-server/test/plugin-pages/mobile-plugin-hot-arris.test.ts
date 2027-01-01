import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { type Server, type Socket, createServer } from 'node:net'
import { join } from 'node:path'

import { openInterfaceStore } from 'acp-interface-store'

import { resolveAcpServerDeps } from '../../src/deps.js'
import { closeMobileWebSocket, handleMobileWebSocketMessage } from '../../src/handlers/mobile.js'
import { createAcpServer } from '../../src/index.js'
import type { ArrisLiveInstance } from '../../src/plugin-pages/arris-kernel.js'
import { PluginPagesHub } from '../../src/plugin-pages/hub.js'
import { type PluginFixture, createPluginFixture } from './fixtures.js'

const localOpts = { peer: { address: '127.0.0.1' } }

type Frame =
  | { type: 'plugin.watching'; pageRevisions: Record<string, string>; revision: string }
  | { type: 'plugin.pageUpdated'; page: string; revision: string }
  | { type: 'plugin.catalogChanged'; pages: string[] }
  | { type: 'plugin.error'; error: { code: string } }
  | { type: 'plugin.line'; id: string; line: string }

type ArrisResults = {
  'arris.instances': { instances: ArrisLiveInstance[] }
  'arris.inspect': {
    pages: { id: string; width: number; height: number }[]
    fence: { kind: string; graph: string; session: string; revision: number } | null
  }
  'arris.render': { cached: boolean; assetRef: string }
  'arris.pick': { hits: { nodeId: string; nodeType: string; label: string; fill: string }[] }
  'arris.apply_edits': { revision_after: number }
  'arris.send_pin': { delivered: boolean }
}

function createFakeWs(deps: ReturnType<typeof resolveAcpServerDeps>, kind = 'dashboard') {
  const frames: Frame[] = []
  const waiters = new Set<(frame: Frame) => void>()
  const ws = {
    data: {
      deps,
      url: 'ws://acp.test/v2/mobile/dashboard',
      kind,
      version: 2,
      deviceId: 'test-iphone',
      abortController: new AbortController(),
    },
    send(message: string) {
      const frame = JSON.parse(message) as Frame
      frames.push(frame)
      for (const waiter of waiters) waiter(frame)
      return message.length
    },
    close() {},
  }
  const next = <T extends Frame['type']>(
    type: T,
    matches?: (frame: Extract<Frame, { type: T }>) => boolean
  ) => {
    type Selected = Extract<Frame, { type: T }>
    const isSelected = (f: Frame): f is Selected => f.type === type
    const match = (f: Frame): f is Selected => isSelected(f) && (!matches || matches(f))
    return new Promise<Selected>((resolve, reject) => {
      const found = frames.find(match)
      if (found !== undefined) return resolve(found)
      const waiter = (frame: Frame) => {
        if (!match(frame)) return
        waiters.delete(waiter)
        clearTimeout(timer)
        resolve(frame)
      }
      const timer = setTimeout(() => {
        waiters.delete(waiter)
        reject(new Error(`timed out waiting for frame; got ${JSON.stringify(frames)}`))
      }, 4000)
      waiters.add(waiter)
    })
  }
  const send = (frame: unknown) => handleMobileWebSocketMessage(ws as never, JSON.stringify(frame))
  return { ws, frames, next, send }
}

const PNG_STUB = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

async function startMockArrisKernel(socketPath: string): Promise<{
  server: Server
  emitReceipt: (revisionAfter: number) => void
  receivedOps: Array<{ op: string; args: Record<string, unknown> }>
  close: () => Promise<void>
}> {
  let revision = 1
  const subscribers = new Set<Socket>()
  const receivedOps: Array<{ op: string; args: Record<string, unknown> }> = []
  const server = createServer((socket) => {
    let buf = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      buf += chunk
      let idx = buf.indexOf('\n')
      while (idx >= 0) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 1)
        idx = buf.indexOf('\n')
        if (!line.trim()) continue
        const req = JSON.parse(line) as {
          id: string
          op: string
          args: Record<string, unknown>
        }
        receivedOps.push({ op: req.op, args: req.args })
        const fence = { kind: 'whole_graph', graph: 'demo-doc', session: 's-1', revision }
        const reply = (payload: Record<string, unknown>) =>
          socket.write(`${JSON.stringify({ id: req.id, ...payload })}\n`)

        switch (req.op) {
          case 'board.inspect':
            reply({ ok: false, error: { code: 'not_a_board', message: 'single document' } })
            break
          case 'graph.query':
            reply({
              ok: true,
              result: {
                fence,
                cursor: 1,
                rows: [
                  {
                    id: 'page-1',
                    type: 'arris.page',
                    domain: { width: 1200, height: 800, order: 0 },
                  },
                ],
              },
            })
            break
          case 'graph.inspect':
            reply({
              ok: true,
              result: {
                graph: 'demo-doc',
                session: 's-1',
                revision,
                nodes: [
                  {
                    id: 'widget_store',
                    type: 'arris.box',
                    domain: { fill: '#E0B8D4', label: 'Widget Store' },
                  },
                ],
              },
            })
            break
          case 'output.snapshot':
            reply({
              ok: true,
              result: {
                binding: { fence: { graph: 'demo-doc', session: 's-1', revision } },
              },
            })
            break
          case 'output.export_png': {
            const outPath = String(req.args['path'] ?? '')
            writeFileSync(outPath, PNG_STUB)
            reply({
              ok: true,
              result: {
                job_id: 'job-1',
                revision,
                content_bounds: { x: 0, y: 0, width: 1200, height: 800 },
              },
            })
            break
          }
          case 'output.export_svg': {
            const outPath = String(req.args['path'] ?? '')
            writeFileSync(
              outPath,
              '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800"/>'
            )
            reply({ ok: true, result: { job_id: 'job-1', revision } })
            break
          }
          case 'output.pick':
            reply({
              ok: true,
              result: {
                page: { page_id: 'page-1', width: 1200, height: 800 },
                point: req.args['point'],
                hit_count: 1,
                hits: [
                  {
                    source: { source_kind: 'object', source_id: 'widget_store' },
                    select: { target_kind: 'object', target_id: 'widget_store' },
                  },
                ],
              },
            })
            break
          case 'arris.apply_edits':
            revision += 1
            reply({ ok: true, result: { revision_after: revision, graph: 'demo-doc' } })
            break
          case 'graph.undo':
            revision = Math.max(1, revision - 1)
            reply({ ok: true, result: { revision_after: revision, graph: 'demo-doc' } })
            break
          case 'events.subscribe':
            subscribers.add(socket)
            socket.once('close', () => subscribers.delete(socket))
            reply({ ok: true, result: { subscribed: true } })
            break
          default:
            reply({ ok: true, result: {} })
        }
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  return {
    server,
    receivedOps,
    emitReceipt: (revisionAfter: number) => {
      revision = revisionAfter
      const line = `${JSON.stringify({
        event: {
          kind: 'receipt',
          detail: { graph: 'demo-doc', session: 's-1', revision_after: revisionAfter },
        },
      })}\n`
      for (const s of subscribers) s.write(line)
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of subscribers) s.destroy()
        server.close(() => resolve())
      }),
  }
}

let fx: PluginFixture
let hub: PluginPagesHub
let kernelsDir: string
let kernel: Awaited<ReturnType<typeof startMockArrisKernel>> | undefined

beforeEach(() => {
  fx = createPluginFixture()
  hub = new PluginPagesHub()
  kernelsDir = join(fx.dir, 'kernels')
  mkdirSync(kernelsDir, { recursive: true })
  fx.options.arrisKernelsDir = kernelsDir
  fx.options.watchDebounceMs = 25
  fx.writePlugin(
    'arris-canvas',
    {
      pages: {
        canvas: {
          title: 'Arris',
          icon: 'rectangle.3.group',
          mounts: {
            arris: {
              ops: [
                'arris.instances',
                'arris.seats',
                'arris.inspect',
                'arris.render',
                'arris.pick',
                'arris.apply_edits',
                'arris.undo',
                'arris.send_pin',
              ],
            },
          },
        },
      },
    },
    { canvas: { 'index.html': '<!doctype html><html><body>v1</body></html>' } }
  )
})

afterEach(async () => {
  hub.close()
  if (kernel) {
    await kernel.close()
    kernel = undefined
  }
  fx.cleanup()
})

describe('Item 12: hot reload, error capture, status, and Arris adapter', () => {
  test('a broken Loggia config does not end ACP, and the watch starts once it is mended', async () => {
    const deps = resolveAcpServerDeps({
      interfaceStore: openInterfaceStore({ dbPath: ':memory:' }),
      pluginPages: fx.options,
      pluginPagesHub: hub,
    })
    const phone = createFakeWs(deps)
    writeFileSync(deps.pluginPages.loggiaConfigPath, '{ half a file')
    const uncaught: unknown[] = []
    const onRejection = (error: unknown) => uncaught.push(error)
    process.on('unhandledRejection', onRejection)
    try {
      phone.send({ type: 'plugin.watch' })
      const error = await phone.next('plugin.error')
      expect(error.error.code).toBe('watch_unavailable')
      fx.setRoots([fx.root])
      const watching = await phone.next('plugin.watching')
      expect(Object.keys(watching.pageRevisions)).toEqual(['arris-canvas:canvas'])
      expect(uncaught).toEqual([])
    } finally {
      process.off('unhandledRejection', onRejection)
      closeMobileWebSocket(phone.ws as never)
    }
  })

  test('plugin.watch opt-in broadcasts pageUpdated and catalogChanged; non-opted socket stays quiet', async () => {
    const deps = resolveAcpServerDeps({
      interfaceStore: openInterfaceStore({ dbPath: ':memory:' }),
      pluginPages: fx.options,
      pluginPagesHub: hub,
    })
    const optedIn = createFakeWs(deps)
    const legacy = createFakeWs(deps)

    optedIn.send({ type: 'plugin.watch' })
    const watching = await optedIn.next('plugin.watching')
    const rev1 = watching.pageRevisions['arris-canvas:canvas']!
    expect(typeof rev1).toBe('string')
    expect(rev1.length).toBe(64)

    // Modify index.html on disk
    const indexPath = join(
      fx.pluginDir('arris-canvas'),
      'mac',
      'mobile',
      'pages',
      'canvas',
      'index.html'
    )
    writeFileSync(indexPath, '<!doctype html><html><body>v2</body></html>')
    await hub.rescanAndBroadcast(deps.pluginPages)

    const updated = await optedIn.next('plugin.pageUpdated')
    expect(updated.page).toBe('arris-canvas:canvas')
    expect(updated.revision).not.toBe(rev1)
    const catalog = await optedIn.next('plugin.catalogChanged')
    expect(catalog.pages).toEqual(['arris-canvas:canvas'])

    // Legacy socket that never sent plugin.watch received zero live-reload frames
    expect(legacy.frames).toEqual([])

    closeMobileWebSocket(optedIn.ws as never)
    closeMobileWebSocket(legacy.ws as never)

    // Defect 1 regression: an edit made while no socket is watching must be reflected on next plugin.watch
    writeFileSync(indexPath, '<!doctype html><html><body>v3-while-unwatched</body></html>')
    const reconnected = createFakeWs(deps)
    reconnected.send({ type: 'plugin.watch' })
    const watching3 = await reconnected.next('plugin.watching')
    expect(watching3.pageRevisions['arris-canvas:canvas']).not.toBe(updated.revision)

    // Defect 2 regression: catalog revision matches across GET /v1/mobile/plugins, /status, and plugin.watching
    const server = createAcpServer(deps)
    const catJson = (await (
      await server.handler(new Request('http://acp.test/v1/mobile/plugins'), localOpts)
    ).json()) as { revision: string }
    const statusJson = (await (
      await server.handler(new Request('http://acp.test/v1/mobile/plugins/status'), localOpts)
    ).json()) as { catalogRevision: string }
    expect(watching3.revision).toBe(catJson.revision)
    expect(statusJson.catalogRevision).toBe(catJson.revision)

    closeMobileWebSocket(reconnected.ws as never)
  })

  test('JS error capture fences on revision, clears on bundle update, and reports active mounts in status', async () => {
    const deps = resolveAcpServerDeps({
      interfaceStore: openInterfaceStore({ dbPath: ':memory:' }),
      pluginPages: fx.options,
      pluginPagesHub: hub,
    })
    const server = createAcpServer(deps)
    const pageRes = await server.handler(
      new Request('http://acp.test/v1/mobile/plugins/arris-canvas/pages/canvas'),
      localOpts
    )
    const { revision: rev1 } = (await pageRes.json()) as { revision: string }

    // Stale revision is ignored cleanly
    const staleRes = await server.handler(
      new Request('http://acp.test/v1/mobile/plugins/arris-canvas/pages/canvas/errors', {
        method: 'POST',
        body: JSON.stringify({ revision: '0'.repeat(64), message: 'stale boom' }),
      }),
      localOpts
    )
    expect(staleRes.status).toBe(200)
    expect(await staleRes.json()).toMatchObject({
      ok: true,
      ignored: true,
      reason: 'stale_revision',
    })

    // Current revision is recorded
    const errRes = await server.handler(
      new Request('http://acp.test/v1/mobile/plugins/arris-canvas/pages/canvas/errors', {
        method: 'POST',
        body: JSON.stringify({
          revision: rev1,
          device: 'ios',
          kind: 'error',
          message: 'TypeError: boom',
          line: 42,
        }),
      }),
      localOpts
    )
    expect(errRes.status).toBe(200)
    expect(await errRes.json()).toMatchObject({ ok: true, count: 1 })

    // Track active mount over WS
    const socket = createFakeWs(deps)
    socket.send({ type: 'plugin.mounted', page: 'arris-canvas:canvas', revision: rev1 })

    const statusRes = await server.handler(
      new Request('http://acp.test/v1/mobile/plugins/status'),
      localOpts
    )
    const statusJson = (await statusRes.json()) as {
      ok: boolean
      pages: Array<{ id: string; errorCount: number; activeMounts: Array<{ deviceId: string }> }>
    }
    expect(statusJson.ok).toBe(true)
    const entry = statusJson.pages.find((p) => p.id === 'arris-canvas:canvas')!
    expect(entry.errorCount).toBe(1)
    expect(entry.activeMounts).toHaveLength(1)
    expect(entry.activeMounts[0]!.deviceId).toBe('test-iphone')

    // Editing page auto-clears stale errors on next GET
    const indexPath = join(
      fx.pluginDir('arris-canvas'),
      'mac',
      'mobile',
      'pages',
      'canvas',
      'index.html'
    )
    writeFileSync(indexPath, '<!doctype html><html><body>fixed</body></html>')
    const afterFix = await server.handler(
      new Request('http://acp.test/v1/mobile/plugins/arris-canvas/pages/canvas/errors'),
      localOpts
    )
    const afterFixJson = (await afterFix.json()) as { count: number; errors: unknown[] }
    expect(afterFixJson.count).toBe(0)
    expect(afterFixJson.errors).toEqual([])

    // Socket close cleans up activeMounts
    closeMobileWebSocket(socket.ws as never)
    const statusAfterClose = (await (
      await server.handler(new Request('http://acp.test/v1/mobile/plugins/status'), localOpts)
    ).json()) as { pages: Array<{ id: string; activeMounts: unknown[] }> }
    expect(statusAfterClose.pages[0]!.activeMounts).toEqual([])
  })

  test('Arris virtual mount supports instances, inspect, render + Range asset, pick, edits, send_pin, and live receipts', async () => {
    const sockPath = join(fx.dir, 'arris-demo.sock')
    kernel = await startMockArrisKernel(sockPath)
    writeFileSync(
      join(kernelsDir, 'arris:demo.json'),
      JSON.stringify({
        name: 'arris:demo',
        app: 'arris',
        instance: 'demo',
        socket: sockPath,
        graphs: ['demo-doc'],
        pid: process.pid,
      })
    )

    const steered: Array<{ target: string; body: string; idempotencyKey?: string | undefined }> = []
    const mockHrcClient = {
      async listSessions() {
        return [
          {
            scopeRef: 'agent:neon:project:loggia:task:primary',
            laneRef: 'main',
            hostSessionId: 'hsid-1',
            generation: 5,
            status: 'active',
            updatedAt: new Date().toISOString(),
          },
        ]
      },
      async steer(input: { target: string; body: string; idempotencyKey?: string }) {
        steered.push(input)
        return { runId: 'run-pin-1', hostSessionId: 'hsid-1', generation: 5, status: 'admitted' }
      },
    }

    const deps = resolveAcpServerDeps({
      interfaceStore: openInterfaceStore({ dbPath: ':memory:' }),
      pluginPages: fx.options,
      pluginPagesHub: hub,
      hrcClient: mockHrcClient as never,
    })
    const server = createAcpServer(deps)

    const callOp = async <Op extends keyof ArrisResults>(op: Op, args: Record<string, unknown>) => {
      const res = await server.handler(
        new Request('http://acp.test/v1/mobile/plugins/arris-canvas/pages/canvas/call', {
          method: 'POST',
          body: JSON.stringify({ mount: 'arris', request: { op, args } }),
        }),
        localOpts
      )
      expect(res.status).toBe(200)
      return (await res.json()) as { ok: boolean; result: ArrisResults[Op] }
    }

    // 1. Instances discovery
    const instReply = await callOp('arris.instances', {})
    expect(instReply.ok).toBe(true)
    expect(instReply.result.instances).toHaveLength(1)
    expect(instReply.result.instances[0]!.instance).toBe('demo')

    // 2. Inspect
    const inspectReply = await callOp('arris.inspect', { instance: 'demo' })
    expect(inspectReply.ok).toBe(true)
    expect(inspectReply.result.pages[0]).toMatchObject({ id: 'page-1', width: 1200, height: 800 })
    const fence = inspectReply.result.fence

    // 3. Render PNG + cache hit + full & Range asset serving
    const render1 = await callOp('arris.render', { instance: 'demo', page_id: 'page-1', scale: 2 })
    expect(render1.ok).toBe(true)
    expect(render1.result.cached).toBe(false)
    const assetRef = render1.result.assetRef
    expect(assetRef).toMatch(/^arris\/[a-f0-9]{32}\.png$/)

    const render2 = await callOp('arris.render', { instance: 'demo', page_id: 'page-1', scale: 2 })
    expect(render2.result.cached).toBe(true)
    expect(render2.result.assetRef).toBe(assetRef)

    const fullAsset = await server.handler(
      new Request(`http://acp.test/v1/mobile/plugins/arris-canvas/pages/canvas/asset/${assetRef}`),
      localOpts
    )
    expect(fullAsset.status).toBe(200)
    expect(fullAsset.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await fullAsset.arrayBuffer())).toEqual(PNG_STUB)

    const rangeAsset = await server.handler(
      new Request(`http://acp.test/v1/mobile/plugins/arris-canvas/pages/canvas/asset/${assetRef}`, {
        headers: { range: 'bytes=0-3' },
      }),
      localOpts
    )
    expect(rangeAsset.status).toBe(206)
    expect(rangeAsset.headers.get('content-range')).toBe(`bytes 0-3/${PNG_STUB.length}`)
    expect(Buffer.from(await rangeAsset.arrayBuffer())).toEqual(PNG_STUB.subarray(0, 4))

    // 4. Pick with node enrichment
    const pickReply = await callOp('arris.pick', {
      instance: 'demo',
      page_id: 'page-1',
      point: [420, 310],
      fence,
    })
    expect(pickReply.ok).toBe(true)
    expect(pickReply.result.hits[0]).toMatchObject({
      nodeId: 'widget_store',
      nodeType: 'arris.box',
      label: 'Widget Store',
      fill: '#E0B8D4',
    })

    // 5. Fenced edit + undo
    const editReply = await callOp('arris.apply_edits', {
      instance: 'demo',
      edits: [{ kind: 'patch', id: 'widget_store', fill: '#ff00ff' }],
      fence,
    })
    expect(editReply.ok).toBe(true)
    expect(editReply.result.revision_after).toBe(2)

    // 6. Send critique pin via HRC steer
    const pinReply = await callOp('arris.send_pin', {
      instance: 'demo',
      page_id: 'page-1',
      revision: 2,
      point: [420, 310],
      nodeId: 'widget_store',
      nodeType: 'arris.box',
      nodeLabel: 'Widget Store',
      comment: 'Make this box mauve',
      targetSessionRef: 'neon@loggia:primary',
    })
    expect(pinReply.ok).toBe(true)
    expect(pinReply.result.delivered).toBe(true)
    expect(steered).toHaveLength(1)
    expect(steered[0]!.target).toBe('agent:neon:project:loggia:task:primary/lane:main')
    expect(steered[0]!.body).toContain('<arris-pin')
    expect(steered[0]!.body).toContain('node="widget_store"')
    expect(steered[0]!.body).toContain('Make this box mauve')

    // 7. Live receipt subscription over WS produces initial snapshot + diff
    const ws = createFakeWs(deps)
    ws.send({
      type: 'plugin.subscribe',
      id: 'arris-sub-1',
      page: 'arris-canvas:canvas',
      mount: 'arris:demo-doc',
      args: { instance: 'demo', graph: 'demo-doc' },
    })
    const snapFrame = await ws.next(
      'plugin.line',
      (f) => f.id === 'arris-sub-1' && f.line.includes('"rows"')
    )
    expect(JSON.parse(snapFrame.line).ok).toBe(true)

    kernel.emitReceipt(3)
    const diffFrame = await ws.next(
      'plugin.line',
      (f) => f.id === 'arris-sub-1' && f.line.includes('"diff"')
    )
    const diffParsed = JSON.parse(diffFrame.line)
    expect(diffParsed.diff.fence.revision).toBe(3)
    expect(diffParsed.diff.upsert[0].revision).toBe(3)

    closeMobileWebSocket(ws.ws as never)
  })
})
