/**
 * Virtual `arris` Cardo mount adapter for mobile plugin pages (docs/mobile-plugins-spec.md §2.3).
 *
 * Discovers live `arris` Cardo kernels strictly from `options.arrisKernelsDir`
 * (`~/praesidium/var/run/cardo/kernels`), speaks Cardo protocol 3 JSON Lines directly
 * over their Unix sockets, exports Retina PNG / SVG into a private bounded render cache
 * served with byte-range support through `handleMobilePluginAsset`, delivers critique
 * pins through the shared HRC steer helper, and bridges Arris `events.subscribe`
 * receipts onto `PluginSubscriptions.swift`'s snapshot + diff `plugin.line` stream.
 */
import { randomUUID } from 'node:crypto'
import { type Socket, createConnection } from 'node:net'
import { writeLogLine } from 'acp-core'
import { isRecord } from '../value.js'
import {
  type ArrisGraph,
  type ArrisLiveInstance,
  type CardoReply,
  cardoError,
  cardoOk,
  listInstances,
  pageDimensions,
  queryPages,
  resolveGraphContext,
  unixCardoCall,
} from './arris-kernel.js'
import { ArrisRenders } from './arris-renders.js'

import type { ResolvedAcpServerDeps } from '../deps.js'
import { resolveHrcSeatTarget, steerMobileSeatEnvelope } from '../handlers/mobile-seat-delivery.js'
import type { CardoAddress, CardoWatch } from './cardo.js'
import type { MountDiscovery, OpDeclaration } from './discovery.js'
import type { ResolvedPluginPagesOptions } from './options.js'

const PIN_MAX_BYTES = 64 * 1024
export const ARRIS_MOUNT_NAME = 'arris'

const ADAPTER_OPS: Record<string, OpDeclaration> = {
  'arris.instances': { holds: false, timeout: 10 },
  'arris.seats': { holds: false, timeout: 10 },
  'arris.inspect': { holds: false, timeout: 15 },
  'arris.render': { holds: false, timeout: 45 },
  'arris.pick': { holds: false, timeout: 15 },
  'arris.apply_edits': { holds: false, timeout: 30 },
  'arris.undo': { holds: false, timeout: 20 },
  'arris.redo': { holds: false, timeout: 20 },
  'arris.save': { holds: false, timeout: 20 },
  'arris.findings': { holds: true, timeout: 120 },
  'arris.send_pin': { holds: false, timeout: 20 },
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function formatArrisPinEnvelope(input: {
  instance: string
  graph: string
  pageId: string
  revision: number
  point: [number, number]
  nodeId?: string | undefined
  nodeType?: string | undefined
  nodeLabel?: string | undefined
  comment: string
}): string {
  const attrs = [
    `instance="${escapeXmlAttr(input.instance)}"`,
    `graph="${escapeXmlAttr(input.graph)}"`,
    `page="${escapeXmlAttr(input.pageId)}"`,
    `revision="${input.revision}"`,
    `x="${Math.round(input.point[0] * 10) / 10}"`,
    `y="${Math.round(input.point[1] * 10) / 10}"`,
    ...(input.nodeId ? [`node="${escapeXmlAttr(input.nodeId)}"`] : []),
    ...(input.nodeType ? [`type="${escapeXmlAttr(input.nodeType)}"`] : []),
    ...(input.nodeLabel ? [`label="${escapeXmlAttr(input.nodeLabel)}"`] : []),
  ].join(' ')
  return `<arris-pin ${attrs}>\n${input.comment}\n</arris-pin>`
}

async function sendPin(
  deps: ResolvedAcpServerDeps,
  instance: string,
  graph: string,
  args: Record<string, unknown>
): Promise<CardoReply> {
  if (!deps.hrcClient) {
    return cardoError('hrc_unconfigured', 'HRC client not configured')
  }
  const targetSessionRef =
    typeof args['targetSessionRef'] === 'string' ? args['targetSessionRef'].trim() : ''
  const comment = typeof args['comment'] === 'string' ? args['comment'].trim() : ''
  const pageId = typeof args['page_id'] === 'string' ? args['page_id'] : 'page-1'
  const revision =
    typeof args['revision'] === 'number' && Number.isFinite(args['revision']) ? args['revision'] : 0
  const point =
    Array.isArray(args['point']) &&
    args['point'].length === 2 &&
    typeof args['point'][0] === 'number' &&
    typeof args['point'][1] === 'number'
      ? ([args['point'][0], args['point'][1]] as [number, number])
      : ([0, 0] as [number, number])
  if (!targetSessionRef) {
    return cardoError('invalid_argument', 'targetSessionRef is required')
  }
  if (!comment) {
    return cardoError('invalid_argument', 'comment is required')
  }
  const envelope = formatArrisPinEnvelope({
    instance,
    graph,
    pageId,
    revision,
    point,
    nodeId: typeof args['nodeId'] === 'string' ? args['nodeId'] : undefined,
    nodeType: typeof args['nodeType'] === 'string' ? args['nodeType'] : undefined,
    nodeLabel: typeof args['nodeLabel'] === 'string' ? args['nodeLabel'] : undefined,
    comment,
  })
  if (Buffer.byteLength(envelope, 'utf8') > PIN_MAX_BYTES) {
    return cardoError('payload_too_large', 'pin envelope exceeds 64 KiB')
  }
  const resolved = await resolveHrcSeatTarget(deps.hrcClient, targetSessionRef)
  if (!resolved.ok) {
    return cardoError('target_unavailable', resolved.error)
  }
  const idempotencyKey =
    typeof args['idempotencyKey'] === 'string' && args['idempotencyKey'].trim()
      ? args['idempotencyKey'].trim()
      : `arris-pin:${instance}:${randomUUID()}`
  const outcome = await steerMobileSeatEnvelope(
    deps.hrcClient,
    resolved.sessionRef,
    envelope,
    idempotencyKey,
    'HRC Arris pin steer'
  )
  if (outcome.state === 'resolved') {
    return cardoOk({
      delivered: true,
      state: 'resolved',
      idempotencyKey,
      targetSessionRef: resolved.sessionRef,
      receipt: outcome.receipt,
    })
  }
  return cardoError(
    outcome.state === 'unknown' ? 'outcome_unknown' : 'delivery_failed',
    outcome.error ?? 'Failed to deliver pin',
    { state: outcome.state, idempotencyKey }
  )
}

async function inspectNodes(socket: string, { graph, owner }: ArrisGraph): Promise<unknown[]> {
  const reply = await unixCardoCall(socket, 'graph.inspect', { graph }, { owner })
  return reply.ok && isRecord(reply.result) && Array.isArray(reply.result['nodes'])
    ? reply.result['nodes']
    : []
}

async function pick(
  inst: ArrisLiveInstance,
  ctx: ArrisGraph,
  args: Record<string, unknown>
): Promise<CardoReply> {
  const { graph, owner } = ctx
  const pageId = typeof args['page_id'] === 'string' ? args['page_id'] : undefined
  const point = Array.isArray(args['point']) ? args['point'] : undefined
  if (
    !pageId ||
    !point ||
    point.length !== 2 ||
    typeof point[0] !== 'number' ||
    typeof point[1] !== 'number' ||
    !Number.isFinite(point[0]) ||
    !Number.isFinite(point[1])
  ) {
    return cardoError('invalid_argument', 'arris.pick requires page_id and point: [x, y]')
  }
  let fence = isRecord(args['fence']) ? args['fence'] : undefined
  if (!fence) {
    const page = await queryPages(inst.socket, ctx)
    if (!page.fence) return page.reply
    fence = page.fence
  }
  const pickArgs: Record<string, unknown> = {
    graph,
    page_id: pageId,
    point: [point[0], point[1]],
    mode: args['mode'] === 'broad' ? 'broad' : 'fine',
    ...(typeof args['tolerance'] === 'number' && Number.isFinite(args['tolerance'])
      ? { tolerance: Math.max(0, Math.min(64, args['tolerance'])) }
      : {}),
    ...(typeof args['limit'] === 'number' && Number.isFinite(args['limit']) && args['limit'] >= 1
      ? { limit: Math.floor(args['limit']) }
      : { limit: 6 }),
    target: { fence },
  }
  const pickReply = await unixCardoCall(inst.socket, 'output.pick', pickArgs, { owner })
  if (!pickReply.ok) return pickReply

  // Enrich hit ids with node details from graph.inspect so mobile UI shows type/label/fill.
  const rawHits = Array.isArray(pickReply.result?.['hits']) ? pickReply.result['hits'] : []
  const hits = rawHits.filter(isRecord).map((hit) => {
    const src = isRecord(hit['source']) ? hit['source'] : null
    const sel = isRecord(hit['select']) ? hit['select'] : null
    const nodeId =
      (typeof sel?.['target_id'] === 'string' ? sel['target_id'] : undefined) ??
      (typeof src?.['source_id'] === 'string' ? src['source_id'] : undefined)
    return { hit, nodeId }
  })
  const hitIds = new Set(hits.map(({ nodeId }) => nodeId).filter((id) => id !== undefined))
  const nodeMap = new Map<string, Record<string, unknown>>()
  if (hitIds.size > 0) {
    for (const node of await inspectNodes(inst.socket, ctx)) {
      if (isRecord(node) && typeof node['id'] === 'string' && hitIds.has(node['id'])) {
        nodeMap.set(node['id'], node)
      }
    }
  }
  const enrichedHits = hits.map(({ hit, nodeId }) => {
    const node = nodeId ? nodeMap.get(nodeId) : undefined
    const domain = node && isRecord(node['domain']) ? node['domain'] : null
    const payload = node && isRecord(node['payload']) ? node['payload'] : null
    const fill =
      (typeof domain?.['fill'] === 'string' ? domain['fill'] : undefined) ??
      (typeof payload?.['fill'] === 'string' ? payload['fill'] : undefined) ??
      null
    const label =
      (typeof domain?.['label'] === 'string' ? domain['label'] : undefined) ??
      (typeof domain?.['title'] === 'string' ? domain['title'] : undefined) ??
      (typeof domain?.['text'] === 'string' ? domain['text'] : undefined) ??
      (typeof payload?.['label'] === 'string' ? payload['label'] : undefined) ??
      (typeof payload?.['text'] === 'string' ? payload['text'] : undefined) ??
      null
    return {
      ...hit,
      nodeId: nodeId ?? null,
      nodeType: typeof node?.['type'] === 'string' ? node['type'] : null,
      label,
      fill,
    }
  })
  return cardoOk({
    ...(pickReply.result ?? {}),
    hits: enrichedHits,
  })
}

export class ArrisPluginAdapter {
  private readonly renders = new ArrisRenders()
  private readonly activeSockets = new Set<Socket>()

  discovery(): MountDiscovery {
    return {
      ops: new Map(Object.entries(ADAPTER_OPS)),
      batchSecondsMax: 60,
    }
  }

  discoveryReply(): CardoReply {
    return cardoOk({
      operations: Object.entries(ADAPTER_OPS).map(([name, decl]) => ({
        name,
        holds: decl.holds,
        timeout: decl.timeout,
        fences_on: 'none',
      })),
      batch_seconds_max: 60,
    })
  }

  listInstances(options: ResolvedPluginPagesOptions): Promise<ArrisLiveInstance[]> {
    return listInstances(options)
  }

  private async resolveInstance(
    options: ResolvedPluginPagesOptions,
    instanceName: unknown
  ): Promise<ArrisLiveInstance | undefined> {
    if (typeof instanceName !== 'string' || !instanceName.trim()) return undefined
    const target = instanceName.trim()
    const live = await this.listInstances(options)
    return live.find((item) => item.instance === target || item.name === target)
  }

  async call(
    deps: ResolvedAcpServerDeps,
    op: string,
    rawArgs: unknown,
    address: CardoAddress
  ): Promise<CardoReply> {
    const args = isRecord(rawArgs) ? rawArgs : {}
    if (op === 'registry.discover') {
      return this.discoveryReply()
    }
    if (op === 'arris.instances') {
      const instances = await this.listInstances(deps.pluginPages)
      return cardoOk({ instances })
    }
    if (op === 'arris.seats') {
      if (!deps.hrcClient) {
        return cardoOk({ seats: [] })
      }
      try {
        const records = await deps.hrcClient.listSessions({
          latestGeneration: true,
          updatedSince: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
        })
        const seats = records
          .slice()
          .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
          .slice(0, 25)
          .map((rec) => ({
            scopeRef: rec.scopeRef,
            laneRef: rec.laneRef,
            sessionRef: `${rec.scopeRef}/lane:${rec.laneRef}`,
            generation: rec.generation,
            status: rec.status,
            updatedAt: rec.updatedAt,
          }))
        return cardoOk({ seats })
      } catch (error) {
        return cardoError(
          'relay_failed',
          error instanceof Error ? error.message : 'failed to list HRC seats'
        )
      }
    }

    const inst = await this.resolveInstance(deps.pluginPages, args['instance'])
    if (!inst) {
      return cardoError(
        'mount_unavailable',
        `no live Arris instance "${String(args['instance'] ?? '')}"`
      )
    }

    const ctx = await resolveGraphContext(inst, args, address)
    const { owner, graph } = ctx

    switch (op) {
      case 'arris.inspect': {
        const { reply, rows, fence, revision, session } = await queryPages(inst.socket, ctx)
        if (!reply.ok) return reply
        const pages = rows
          .map((row) => ({
            id: typeof row['id'] === 'string' ? row['id'] : '',
            ...pageDimensions(row),
          }))
          .sort((a, b) => a.order - b.order)
        const nodes = await inspectNodes(inst.socket, ctx)
        return cardoOk({
          instance: inst.instance,
          name: inst.name,
          sourcePath: inst.sourcePath,
          owner: owner ?? null,
          graph,
          isBoard: ctx.isBoard,
          owners: ctx.owners,
          frames: ctx.frames,
          fence,
          revision,
          session,
          pages,
          objectCount: nodes.length,
        })
      }

      case 'arris.render':
        return this.renders.render(inst, ctx, args)

      case 'arris.pick':
        return pick(inst, ctx, args)

      case 'arris.apply_edits': {
        if (!Array.isArray(args['edits']) || args['edits'].length === 0) {
          return cardoError(
            'invalid_argument',
            'arris.apply_edits requires a non-empty edits array'
          )
        }
        if (!isRecord(args['fence'])) {
          return cardoError('invalid_argument', 'arris.apply_edits requires fence')
        }
        return unixCardoCall(
          inst.socket,
          'arris.apply_edits',
          { graph, edits: args['edits'], target: { fence: args['fence'] } },
          { owner }
        )
      }

      case 'arris.undo':
      case 'arris.redo':
      case 'arris.save': {
        const cardoOp =
          op === 'arris.undo' ? 'graph.undo' : op === 'arris.redo' ? 'graph.redo' : 'graph.save'
        const callArgs: Record<string, unknown> = { graph }
        if (isRecord(args['fence'])) callArgs['target'] = { fence: args['fence'] }
        return unixCardoCall(inst.socket, cardoOp, callArgs, { owner })
      }

      case 'arris.findings': {
        const callArgs: Record<string, unknown> = { graph }
        if (isRecord(args['fence'])) callArgs['target'] = { fence: args['fence'] }
        if (Array.isArray(args['focus'])) callArgs['focus'] = args['focus']
        return unixCardoCall(inst.socket, 'arris.findings', callArgs, { owner, timeoutMs: 120_000 })
      }

      case 'arris.send_pin':
        return sendPin(deps, inst.instance, graph, args)

      default:
        return cardoError('op_not_allowed', `unsupported Arris adapter op ${op}`)
    }
  }

  serveAsset(ref: string, request: Request): Promise<Response> {
    return this.renders.serveAsset(ref, request)
  }

  /**
   * Persistent Unix-socket receipt stream for `plugin.subscribe` on `arris[:graph]`.
   * Emits an initial Cardo snapshot line (`ok: true, result: { rows, fence, cursor }`)
   * followed by `{ diff: { reset: false, upsert, remove: [], fence } }` on each Arris
   * `receipt` event so `PluginSubscriptions.swift` delivers it with zero iOS changes.
   */
  watchReceipts(input: {
    options: ResolvedPluginPagesOptions
    address: CardoAddress
    args: Record<string, unknown>
    onLine(line: string): void
    onExit(exitCode: number | null, stderr: string): void
  }): CardoWatch {
    let closed = false
    let sock: Socket | undefined
    const finish = (code: number | null, stderr = '') => {
      if (closed) return
      closed = true
      if (sock) {
        this.activeSockets.delete(sock)
        sock.destroy()
        sock = undefined
      }
      input.onExit(code, stderr)
    }

    void (async () => {
      const inst = await this.resolveInstance(input.options, input.args['instance'])
      if (closed) return
      if (!inst) {
        finish(75, `no live Arris instance "${String(input.args['instance'] ?? '')}"`)
        return
      }
      const ctx = await resolveGraphContext(inst, input.args, input.address)
      if (closed) return
      const { owner, graph } = ctx
      const {
        fence: initialFence,
        revision: initialRev,
        session: initialSession,
      } = await queryPages(inst.socket, ctx)
      if (closed) return

      const receiptRow = (revision: number, session: string) => ({
        id: graph,
        instance: inst.instance,
        graph,
        owner: owner ?? null,
        revision,
        session,
      })
      sock = createConnection(inst.socket)
      this.activeSockets.add(sock)
      sock.setEncoding('utf8')
      let pending = ''
      let acked = false

      sock.once('connect', () => {
        if (closed || !sock) return
        const subEnvelope: Record<string, unknown> = {
          id: randomUUID(),
          op: 'events.subscribe',
          args: { kinds: ['receipt'], graphs: [graph] },
          caller: { principalRef: 'acp-server:plugin-pages' },
          ...(owner !== undefined ? { owner } : {}),
        }
        sock.write(`${JSON.stringify(subEnvelope)}\n`)
      })

      sock.on('data', (chunk: string) => {
        if (closed) return
        pending += chunk
        let idx = pending.indexOf('\n')
        while (idx >= 0) {
          const line = pending.slice(0, idx)
          pending = pending.slice(idx + 1)
          idx = pending.indexOf('\n')
          if (!line.trim()) continue
          try {
            const msg = JSON.parse(line) as Record<string, unknown>
            if (!acked) {
              acked = true
              if (msg['ok'] === true) {
                input.onLine(
                  JSON.stringify({
                    ok: true,
                    result: {
                      rows: [receiptRow(initialRev, initialSession)],
                      fence: initialFence,
                      cursor: 0,
                    },
                  })
                )
              } else {
                input.onLine(line)
                finish(1, 'events.subscribe refused')
                return
              }
              continue
            }
            const event = isRecord(msg['event']) ? msg['event'] : null
            if (event && event['kind'] === 'receipt' && isRecord(event['detail'])) {
              const detail = event['detail']
              const revAfter =
                typeof detail['revision_after'] === 'number' ? detail['revision_after'] : initialRev
              const sess =
                typeof detail['session'] === 'string' ? detail['session'] : initialSession
              const fence = {
                kind: 'whole_graph',
                graph,
                session: sess,
                revision: revAfter,
              }
              input.onLine(
                JSON.stringify({
                  diff: {
                    reset: false,
                    upsert: [receiptRow(revAfter, sess)],
                    remove: [],
                    fence,
                  },
                })
              )
            }
          } catch {
            // Ignore malformed lines.
          }
        }
      })

      sock.once('error', (error) => {
        writeLogLine({
          level: 'info',
          component: 'mobile-plugins',
          event: 'arris.watch_error',
          data: { instance: inst.instance, error: error.message },
        })
        finish(75, error.message)
      })
      sock.once('close', () => finish(0))
    })().catch((error) => {
      finish(1, error instanceof Error ? error.message : String(error))
    })

    return {
      kill: () => finish(0),
    }
  }

  close(): void {
    for (const sock of this.activeSockets) {
      sock.destroy()
    }
    this.activeSockets.clear()
    this.renders.close()
  }
}
