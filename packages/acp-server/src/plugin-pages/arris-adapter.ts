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
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { open, readFile, readdir, stat, unlink } from 'node:fs/promises'
import { type Socket, createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { writeLogLine } from 'acp-core'

import type { ResolvedAcpServerDeps } from '../deps.js'
import { resolveHrcSeatTarget, steerMobileSeatEnvelope } from '../handlers/mobile-seat-delivery.js'
import type { CardoAddress, CardoWatch } from './cardo.js'
import type { MountDiscovery, OpDeclaration } from './discovery.js'
import type { ResolvedPluginPagesOptions } from './options.js'

const PROBE_TIMEOUT_MS = 400
const CALL_TIMEOUT_MS = 30_000
const RENDER_CACHE_MAX_ENTRIES = 64
const RENDER_CACHE_MAX_BYTES = 100 * 1024 * 1024
const PIN_MAX_BYTES = 64 * 1024
const ASSET_TOKEN_RE = /^arris\/([a-f0-9]{16,64})\.(png|svg)$/
const NO_STORE = { 'cache-control': 'no-store' }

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

export type ArrisLiveInstance = {
  instance: string
  name: string
  socket: string
  graphs: string[]
  sourcePath: string | null
  pid: number | null
}

type RenderCacheEntry = {
  key: string
  filename: string
  filePath: string
  contentType: string
  bytes: number
  lastUsedAt: number
}

type CardoReply = {
  ok: boolean
  result?: Record<string, unknown> | undefined
  error?: { code?: string; message?: string; details?: Record<string, unknown> } | undefined
  receipt?: Record<string, unknown> | undefined
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cardoError(code: string, message: string, details?: Record<string, unknown>): CardoReply {
  return {
    ok: false,
    error: { code, message, ...(details !== undefined ? { details } : {}) },
  }
}

function cardoOk(result: Record<string, unknown>, receipt?: Record<string, unknown>): CardoReply {
  return {
    ok: true,
    result,
    ...(receipt !== undefined ? { receipt } : {}),
  }
}

function probeUnixSocket(socketPath: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sock.destroy()
      resolve(ok)
    }
    const sock = createConnection(socketPath)
    const timer = setTimeout(() => finish(false), timeoutMs)
    sock.once('connect', () => finish(true))
    sock.once('error', () => finish(false))
  })
}

function unixCardoCall(
  socketPath: string,
  op: string,
  args: Record<string, unknown>,
  options: { owner?: string | undefined; timeoutMs?: number | undefined } = {}
): Promise<CardoReply> {
  const timeoutMs = options.timeoutMs ?? CALL_TIMEOUT_MS
  return new Promise((resolve) => {
    let settled = false
    let buffer = ''
    const sock = createConnection(socketPath)
    const timer = setTimeout(() => {
      finish(cardoError('timeout', `Arris kernel timed out on ${op}`))
    }, timeoutMs)

    const finish = (reply: CardoReply) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      sock.destroy()
      resolve(reply)
    }

    sock.setEncoding('utf8')
    sock.once('connect', () => {
      const envelope: Record<string, unknown> = {
        id: randomUUID(),
        op,
        args,
        caller: { principalRef: 'acp-server:plugin-pages' },
        ...(options.owner !== undefined ? { owner: options.owner } : {}),
      }
      sock.write(`${JSON.stringify(envelope)}\n`)
    })
    sock.on('data', (chunk: string) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const line = buffer.slice(0, newline)
      try {
        const parsed = JSON.parse(line) as CardoReply
        finish(parsed)
      } catch {
        finish(cardoError('relay_failed', 'Arris kernel returned invalid JSON'))
      }
    })
    sock.once('error', (error) => {
      finish(
        cardoError('mount_unavailable', `Arris socket error: ${error.message}`, { sent: false })
      )
    })
    sock.once('close', () => {
      finish(cardoError('mount_unavailable', 'Arris socket closed before reply'))
    })
  })
}

function extractSourcePath(descriptor: Record<string, unknown>): string | null {
  const start = descriptor['start']
  if (!isObject(start) || !Array.isArray(start['argv'])) return null
  const argv = start['argv'].filter((v): v is string => typeof v === 'string')
  for (const arg of argv) {
    if (arg.endsWith('.arris.json') || arg.endsWith('.arris-board.json')) {
      return arg
    }
  }
  return null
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

function parseByteRange(
  header: string,
  size: number
): { start: number; end: number } | 'unsatisfiable' | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim())
  if (!match) return null
  const rawStart = match[1] ?? ''
  const rawEnd = match[2] ?? ''
  if (!rawStart && !rawEnd) return 'unsatisfiable'
  let start: number
  let end: number
  if (!rawStart) {
    const suffix = Number.parseInt(rawEnd, 10)
    if (!Number.isFinite(suffix) || suffix <= 0) return 'unsatisfiable'
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number.parseInt(rawStart, 10)
    end = rawEnd ? Number.parseInt(rawEnd, 10) : size - 1
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
      return 'unsatisfiable'
    }
    end = Math.min(end, size - 1)
  }
  return { start, end }
}

export class ArrisPluginAdapter {
  private renderDir: string | undefined
  private readonly cache = new Map<string, RenderCacheEntry>()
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

  private ensureRenderDir(): string {
    if (this.renderDir === undefined) {
      this.renderDir = mkdtempSync(join(tmpdir(), 'acp-arris-renders-'))
    }
    return this.renderDir
  }

  private async evictCacheIfNeeded(): Promise<void> {
    let totalBytes = 0
    for (const entry of this.cache.values()) totalBytes += entry.bytes
    if (this.cache.size <= RENDER_CACHE_MAX_ENTRIES && totalBytes <= RENDER_CACHE_MAX_BYTES) {
      return
    }
    const ordered = [...this.cache.values()].sort((a, b) => a.lastUsedAt - b.lastUsedAt)
    for (const victim of ordered) {
      if (this.cache.size <= RENDER_CACHE_MAX_ENTRIES && totalBytes <= RENDER_CACHE_MAX_BYTES) {
        break
      }
      this.cache.delete(victim.key)
      totalBytes -= victim.bytes
      await unlink(victim.filePath).catch(() => {})
    }
  }

  async listInstances(options: ResolvedPluginPagesOptions): Promise<ArrisLiveInstance[]> {
    const dir = options.arrisKernelsDir
    const files = (await readdir(dir).catch(() => [] as string[])).filter((f) =>
      f.endsWith('.json')
    )
    const candidates: ArrisLiveInstance[] = []
    for (const file of files.sort()) {
      try {
        const raw = JSON.parse(await readFile(join(dir, file), 'utf8')) as Record<string, unknown>
        if (raw['app'] !== 'arris' || typeof raw['socket'] !== 'string' || !raw['socket']) {
          continue
        }
        const name = typeof raw['name'] === 'string' ? raw['name'] : file.replace(/\.json$/, '')
        const instance =
          typeof raw['instance'] === 'string' && raw['instance'].trim()
            ? raw['instance'].trim()
            : name.startsWith('arris:')
              ? name.slice('arris:'.length)
              : name
        const graphLocations = isObject(raw['graph_locations'])
          ? Object.keys(raw['graph_locations'])
          : []
        const declaredGraphs = Array.isArray(raw['graphs'])
          ? raw['graphs'].filter((g): g is string => typeof g === 'string')
          : []
        const graphs = [...new Set([...declaredGraphs, ...graphLocations])]
        candidates.push({
          instance,
          name,
          socket: raw['socket'],
          graphs,
          sourcePath: extractSourcePath(raw),
          pid: typeof raw['pid'] === 'number' ? raw['pid'] : null,
        })
      } catch {
        // Ignore malformed descriptor files.
      }
    }
    const probed = await Promise.all(
      candidates.map(async (inst) => ({
        inst,
        live: await probeUnixSocket(inst.socket),
      }))
    )
    return probed.filter((entry) => entry.live).map((entry) => entry.inst)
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

  private async resolveGraphContext(
    inst: ArrisLiveInstance,
    requestedOwner?: string | undefined,
    requestedGraph?: string | undefined
  ): Promise<
    | {
        ok: true
        owner: string | undefined
        graph: string
        owners: string[]
        isBoard: boolean
        frames: unknown[]
      }
    | { ok: false; reply: CardoReply }
  > {
    // Probe board.inspect first (harmlessly refuses on single-document instances).
    let isBoard = false
    let frames: unknown[] = []
    const owners: string[] = []

    const boardReply = await unixCardoCall(inst.socket, 'board.inspect', {})
    if (
      boardReply.ok &&
      isObject(boardReply.result) &&
      Array.isArray(boardReply.result['frames'])
    ) {
      isBoard = true
      frames = boardReply.result['frames']
      for (const frame of frames) {
        if (isObject(frame) && typeof frame['id'] === 'string') {
          owners.push(frame['id'])
        }
      }
    }

    const owner = requestedOwner ?? (isBoard ? owners[0] : undefined)
    let graph = requestedGraph
    if (!graph) {
      if (isBoard) {
        const frame = frames.find((f) => isObject(f) && f['id'] === owner)
        if (isObject(frame) && typeof frame['graph'] === 'string') {
          graph = frame['graph']
        } else if (isObject(frame) && typeof frame['document_id'] === 'string') {
          graph = frame['document_id']
        }
      }
      if (!graph) {
        graph = inst.graphs[0] ?? 'drawing'
      }
    }
    return { ok: true, owner, graph, owners, isBoard, frames }
  }

  async call(
    deps: ResolvedAcpServerDeps,
    op: string,
    rawArgs: unknown,
    address: CardoAddress
  ): Promise<CardoReply> {
    const args = isObject(rawArgs) ? rawArgs : {}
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

    const requestedOwner =
      typeof args['owner'] === 'string' && args['owner'].trim()
        ? args['owner'].trim()
        : address.owner
    const requestedGraph =
      typeof args['graph'] === 'string' && args['graph'].trim()
        ? args['graph'].trim()
        : address.graph

    const ctx = await this.resolveGraphContext(inst, requestedOwner, requestedGraph)
    if (!ctx.ok) return ctx.reply
    const { owner, graph } = ctx

    switch (op) {
      case 'arris.inspect': {
        const pageReply = await unixCardoCall(
          inst.socket,
          'graph.query',
          { graph, type: 'arris.page' },
          { owner }
        )
        if (!pageReply.ok) return pageReply
        const pageResult = pageReply.result ?? {}
        const pageRows = Array.isArray(pageResult['rows']) ? pageResult['rows'] : []
        const pages = pageRows
          .filter(isObject)
          .map((row) => {
            const domain = isObject(row['domain']) ? row['domain'] : {}
            return {
              id: typeof row['id'] === 'string' ? row['id'] : '',
              width: typeof domain['width'] === 'number' ? domain['width'] : 800,
              height: typeof domain['height'] === 'number' ? domain['height'] : 600,
              order: typeof domain['order'] === 'number' ? domain['order'] : 0,
            }
          })
          .sort((a, b) => a.order - b.order)
        const fence = isObject(pageResult['fence']) ? pageResult['fence'] : null
        const revision = fence && typeof fence['revision'] === 'number' ? fence['revision'] : 0
        const session = fence && typeof fence['session'] === 'string' ? fence['session'] : ''
        const inspectReply = await unixCardoCall(inst.socket, 'graph.inspect', { graph }, { owner })
        const nodes =
          inspectReply.ok &&
          isObject(inspectReply.result) &&
          Array.isArray(inspectReply.result['nodes'])
            ? inspectReply.result['nodes']
            : []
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

      case 'arris.render': {
        const format = args['format'] === 'svg' ? 'svg' : 'png'
        const rawScale =
          typeof args['scale'] === 'number' && Number.isFinite(args['scale']) ? args['scale'] : 2
        const scale = Math.min(3, Math.max(0.5, rawScale))
        const background =
          typeof args['background'] === 'string' && /^#[0-9a-fA-F]{6}$/.test(args['background'])
            ? args['background']
            : undefined

        const pageReply = await unixCardoCall(
          inst.socket,
          'graph.query',
          { graph, type: 'arris.page' },
          { owner }
        )
        if (!pageReply.ok) return pageReply
        const pageResult = pageReply.result ?? {}
        const fence = isObject(pageResult['fence']) ? pageResult['fence'] : null
        if (!fence) return cardoError('relay_failed', 'Arris page query returned no fence')
        const pageRows = Array.isArray(pageResult['rows'])
          ? pageResult['rows'].filter(isObject)
          : []
        const requestedPageId = typeof args['page_id'] === 'string' ? args['page_id'] : undefined
        const pageRow =
          (requestedPageId ? pageRows.find((r) => r['id'] === requestedPageId) : pageRows[0]) ??
          pageRows[0]
        if (!pageRow || typeof pageRow['id'] !== 'string') {
          return cardoError('not_found', 'Arris document has no page')
        }
        const pageId = pageRow['id']
        const domain = isObject(pageRow['domain']) ? pageRow['domain'] : {}
        const width = typeof domain['width'] === 'number' ? domain['width'] : 800
        const height = typeof domain['height'] === 'number' ? domain['height'] : 600
        const revision = typeof fence['revision'] === 'number' ? fence['revision'] : 0
        const session = typeof fence['session'] === 'string' ? fence['session'] : ''

        const cacheKey = createHash('sha256')
          .update(
            JSON.stringify({
              instance: inst.instance,
              owner: owner ?? null,
              graph,
              pageId,
              session,
              revision,
              format,
              scale,
              background: background ?? null,
            })
          )
          .digest('hex')
          .slice(0, 32)
        const existing = this.cache.get(cacheKey)
        if (existing) {
          existing.lastUsedAt = Date.now()
          return cardoOk({
            assetRef: `arris/${existing.filename}`,
            format,
            width,
            height,
            scale,
            revision,
            session,
            page_id: pageId,
            bytes: existing.bytes,
            fence,
            cached: true,
          })
        }

        // Check if current evaluated snapshot already matches this (session, revision).
        let needsEval = true
        const snapReply = await unixCardoCall(
          inst.socket,
          'output.snapshot',
          { graph, target: { fence } },
          { owner }
        )
        if (snapReply.ok && isObject(snapReply.result)) {
          const binding = isObject(snapReply.result['binding']) ? snapReply.result['binding'] : null
          const snapFence = binding && isObject(binding['fence']) ? binding['fence'] : null
          if (snapFence && snapFence['session'] === session && snapFence['revision'] === revision) {
            needsEval = false
          }
        }
        if (needsEval) {
          const started = await unixCardoCall(
            inst.socket,
            'job.start',
            { graph, context: {}, target: { fence } },
            { owner }
          )
          if (!started.ok) return started
          const jobId = started.result?.['job_id']
          if (typeof jobId !== 'string') {
            return cardoError('relay_failed', 'Arris job.start returned no job_id')
          }
          const deadline = Date.now() + 30_000
          while (true) {
            const st = await unixCardoCall(inst.socket, 'job.status', { job_id: jobId }, { owner })
            if (!st.ok) return st
            if (st.result?.['finished'] === true) {
              if (st.result['state'] !== 'succeeded') {
                return cardoError(
                  'evaluation_failed',
                  `Arris evaluation ${String(st.result['state'])}`
                )
              }
              break
            }
            if (Date.now() >= deadline) {
              return cardoError('timeout', 'Arris evaluation timed out')
            }
            await new Promise((r) => setTimeout(r, 80))
          }
        }

        const dir = this.ensureRenderDir()
        const filename = `${cacheKey}.${format}`
        const filePath = join(dir, filename)
        const exportOp = format === 'svg' ? 'output.export_svg' : 'output.export_png'
        const exportArgs: Record<string, unknown> = {
          graph,
          page_id: pageId,
          path: filePath,
          target: { fence },
          ...(format === 'png' ? { scale } : {}),
          ...(format === 'png' && background !== undefined ? { background } : {}),
        }
        const exported = await unixCardoCall(inst.socket, exportOp, exportArgs, { owner })
        if (!exported.ok) return exported

        const info = await stat(filePath).catch(() => undefined)
        if (!info || !info.isFile()) {
          return cardoError('relay_failed', 'Arris export succeeded but output file is missing')
        }
        const entry: RenderCacheEntry = {
          key: cacheKey,
          filename,
          filePath,
          contentType: format === 'svg' ? 'image/svg+xml; charset=utf-8' : 'image/png',
          bytes: info.size,
          lastUsedAt: Date.now(),
        }
        this.cache.set(cacheKey, entry)
        await this.evictCacheIfNeeded()

        return cardoOk({
          assetRef: `arris/${filename}`,
          format,
          width,
          height,
          scale,
          revision,
          session,
          page_id: pageId,
          job_id: exported.result?.['job_id'] ?? null,
          bytes: info.size,
          contentBounds: exported.result?.['content_bounds'] ?? null,
          fence,
          cached: false,
        })
      }

      case 'arris.pick': {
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
        let fence = isObject(args['fence']) ? args['fence'] : undefined
        if (!fence) {
          const pq = await unixCardoCall(
            inst.socket,
            'graph.query',
            { graph, type: 'arris.page' },
            { owner }
          )
          if (!pq.ok || !isObject(pq.result?.['fence'])) return pq
          fence = pq.result['fence'] as Record<string, unknown>
        }
        const pickArgs: Record<string, unknown> = {
          graph,
          page_id: pageId,
          point: [point[0], point[1]],
          mode: args['mode'] === 'broad' ? 'broad' : 'fine',
          ...(typeof args['tolerance'] === 'number' && Number.isFinite(args['tolerance'])
            ? { tolerance: Math.max(0, Math.min(64, args['tolerance'])) }
            : {}),
          ...(typeof args['limit'] === 'number' &&
          Number.isFinite(args['limit']) &&
          args['limit'] >= 1
            ? { limit: Math.floor(args['limit']) }
            : { limit: 6 }),
          target: { fence },
        }
        const pickReply = await unixCardoCall(inst.socket, 'output.pick', pickArgs, { owner })
        if (!pickReply.ok) return pickReply

        // Enrich hit ids with node details from graph.inspect so mobile UI shows type/label/fill.
        const rawHits = Array.isArray(pickReply.result?.['hits']) ? pickReply.result['hits'] : []
        const hitIds = new Set<string>()
        for (const hit of rawHits) {
          if (!isObject(hit)) continue
          const src = isObject(hit['source']) ? hit['source'] : null
          const sel = isObject(hit['select']) ? hit['select'] : null
          if (typeof src?.['source_id'] === 'string') hitIds.add(src['source_id'])
          if (typeof sel?.['target_id'] === 'string') hitIds.add(sel['target_id'])
        }
        const nodeMap = new Map<string, Record<string, unknown>>()
        if (hitIds.size > 0) {
          const inspected = await unixCardoCall(inst.socket, 'graph.inspect', { graph }, { owner })
          const nodes =
            inspected.ok && isObject(inspected.result) && Array.isArray(inspected.result['nodes'])
              ? inspected.result['nodes']
              : []
          for (const node of nodes) {
            if (isObject(node) && typeof node['id'] === 'string' && hitIds.has(node['id'])) {
              nodeMap.set(node['id'], node)
            }
          }
        }
        const enrichedHits = rawHits.filter(isObject).map((hit) => {
          const src = isObject(hit['source']) ? hit['source'] : null
          const sel = isObject(hit['select']) ? hit['select'] : null
          const nodeId =
            (typeof sel?.['target_id'] === 'string' ? sel['target_id'] : undefined) ??
            (typeof src?.['source_id'] === 'string' ? src['source_id'] : undefined)
          const node = nodeId ? nodeMap.get(nodeId) : undefined
          const domain = node && isObject(node['domain']) ? node['domain'] : null
          const payload = node && isObject(node['payload']) ? node['payload'] : null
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

      case 'arris.apply_edits': {
        if (!Array.isArray(args['edits']) || args['edits'].length === 0) {
          return cardoError(
            'invalid_argument',
            'arris.apply_edits requires a non-empty edits array'
          )
        }
        if (!isObject(args['fence'])) {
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
        if (isObject(args['fence'])) callArgs['target'] = { fence: args['fence'] }
        return unixCardoCall(inst.socket, cardoOp, callArgs, { owner })
      }

      case 'arris.findings': {
        const callArgs: Record<string, unknown> = { graph }
        if (isObject(args['fence'])) callArgs['target'] = { fence: args['fence'] }
        if (Array.isArray(args['focus'])) callArgs['focus'] = args['focus']
        return unixCardoCall(inst.socket, 'arris.findings', callArgs, { owner, timeoutMs: 120_000 })
      }

      case 'arris.send_pin': {
        if (!deps.hrcClient) {
          return cardoError('hrc_unconfigured', 'HRC client not configured')
        }
        const targetSessionRef =
          typeof args['targetSessionRef'] === 'string' ? args['targetSessionRef'].trim() : ''
        const comment = typeof args['comment'] === 'string' ? args['comment'].trim() : ''
        const pageId = typeof args['page_id'] === 'string' ? args['page_id'] : 'page-1'
        const revision =
          typeof args['revision'] === 'number' && Number.isFinite(args['revision'])
            ? args['revision']
            : 0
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
          instance: inst.instance,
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
            : `arris-pin:${inst.instance}:${randomUUID()}`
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

      default:
        return cardoError('op_not_allowed', `unsupported Arris adapter op ${op}`)
    }
  }

  async serveAsset(ref: string, request: Request): Promise<Response> {
    const match = ASSET_TOKEN_RE.exec(ref)
    if (!match) {
      return Response.json(
        { ok: false, error: { code: 'invalid_asset_ref', message: 'invalid Arris asset token' } },
        { status: 400, headers: NO_STORE }
      )
    }
    const key = match[1] as string
    const entry = this.cache.get(key)
    if (!entry) {
      return Response.json(
        {
          ok: false,
          error: { code: 'asset_not_found', message: 'rendered Arris asset not found' },
        },
        { status: 404, headers: NO_STORE }
      )
    }
    entry.lastUsedAt = Date.now()
    const info = await stat(entry.filePath).catch(() => undefined)
    if (!info || !info.isFile()) {
      this.cache.delete(key)
      return Response.json(
        { ok: false, error: { code: 'asset_not_found', message: 'rendered Arris asset expired' } },
        { status: 404, headers: NO_STORE }
      )
    }

    const etag = `"${entry.key}"`
    const headers = new Headers({
      ...NO_STORE,
      'content-type': entry.contentType,
      'accept-ranges': 'bytes',
      etag,
    })

    if (request.headers.get('if-none-match') === etag) {
      return new Response(null, { status: 304, headers })
    }

    const rangeHeader = request.headers.get('range')
    if (rangeHeader !== null) {
      const parsed = parseByteRange(rangeHeader, info.size)
      if (parsed === 'unsatisfiable') {
        headers.set('content-range', `bytes */${info.size}`)
        return new Response(null, { status: 416, headers })
      }
      if (parsed !== null) {
        const length = parsed.end - parsed.start + 1
        headers.set('content-length', String(length))
        headers.set('content-range', `bytes ${parsed.start}-${parsed.end}/${info.size}`)
        if (request.method === 'HEAD') {
          return new Response(null, { status: 206, headers })
        }
        const fh = await open(entry.filePath, 'r')
        try {
          const buf = Buffer.allocUnsafe(length)
          const { bytesRead } = await fh.read(buf, 0, length, parsed.start)
          return new Response(buf.subarray(0, bytesRead), { status: 206, headers })
        } finally {
          await fh.close()
        }
      }
    }

    headers.set('content-length', String(info.size))
    if (request.method === 'HEAD') {
      return new Response(null, { status: 200, headers })
    }
    const bytes = await readFile(entry.filePath)
    return new Response(bytes, { status: 200, headers })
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
      const requestedOwner =
        typeof input.args['owner'] === 'string' && input.args['owner'].trim()
          ? input.args['owner'].trim()
          : input.address.owner
      const requestedGraph =
        typeof input.args['graph'] === 'string' && input.args['graph'].trim()
          ? input.args['graph'].trim()
          : input.address.graph
      const ctx = await this.resolveGraphContext(inst, requestedOwner, requestedGraph)
      if (closed) return
      if (!ctx.ok) {
        finish(1, ctx.reply.error?.message ?? 'failed to resolve graph')
        return
      }
      const { owner, graph } = ctx
      const initialQuery = await unixCardoCall(
        inst.socket,
        'graph.query',
        { graph, type: 'arris.page' },
        { owner }
      )
      if (closed) return
      const initialFence =
        initialQuery.ok && isObject(initialQuery.result?.['fence'])
          ? initialQuery.result['fence']
          : null
      const initialRev =
        initialFence && typeof initialFence['revision'] === 'number' ? initialFence['revision'] : 0
      const initialSession =
        initialFence && typeof initialFence['session'] === 'string' ? initialFence['session'] : ''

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
                      rows: [
                        {
                          id: graph,
                          instance: inst.instance,
                          graph,
                          owner: owner ?? null,
                          revision: initialRev,
                          session: initialSession,
                        },
                      ],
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
            const event = isObject(msg['event']) ? msg['event'] : null
            if (event && event['kind'] === 'receipt' && isObject(event['detail'])) {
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
                    upsert: [
                      {
                        id: graph,
                        instance: inst.instance,
                        graph,
                        owner: owner ?? null,
                        revision: revAfter,
                        session: sess,
                      },
                    ],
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
    this.cache.clear()
    if (this.renderDir !== undefined) {
      try {
        rmSync(this.renderDir, { recursive: true, force: true })
      } catch {
        // Best-effort cleanup.
      }
      this.renderDir = undefined
    }
  }
}
