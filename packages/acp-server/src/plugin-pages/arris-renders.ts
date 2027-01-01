import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { open, readFile, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isRecord } from '../value.js'
import {
  type ArrisGraph,
  type ArrisLiveInstance,
  type CardoReply,
  cardoError,
  cardoOk,
  pageDimensions,
  queryPages,
  unixCardoCall,
} from './arris-kernel.js'

const RENDER_CACHE_MAX_ENTRIES = 64
const RENDER_CACHE_MAX_BYTES = 100 * 1024 * 1024
const ASSET_TOKEN_RE = /^arris\/([a-f0-9]{16,64})\.(png|svg)$/
const NO_STORE = { 'cache-control': 'no-store' }

type RenderCacheEntry = {
  key: string
  filename: string
  filePath: string
  contentType: string
  bytes: number
  lastUsedAt: number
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

export class ArrisRenders {
  private renderDir: string | undefined
  private readonly cache = new Map<string, RenderCacheEntry>()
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

  async render(
    inst: ArrisLiveInstance,
    ctx: ArrisGraph,
    args: Record<string, unknown>
  ): Promise<CardoReply> {
    const { graph, owner } = ctx
    const format = args['format'] === 'svg' ? 'svg' : 'png'
    const rawScale =
      typeof args['scale'] === 'number' && Number.isFinite(args['scale']) ? args['scale'] : 2
    const scale = Math.min(3, Math.max(0.5, rawScale))
    const background =
      typeof args['background'] === 'string' && /^#[0-9a-fA-F]{6}$/.test(args['background'])
        ? args['background']
        : undefined

    const { reply, rows: pageRows, fence, revision, session } = await queryPages(inst.socket, ctx)
    if (!reply.ok) return reply
    if (!fence) return cardoError('relay_failed', 'Arris page query returned no fence')
    const requestedPageId = typeof args['page_id'] === 'string' ? args['page_id'] : undefined
    const pageRow =
      (requestedPageId ? pageRows.find((r) => r['id'] === requestedPageId) : pageRows[0]) ??
      pageRows[0]
    if (!pageRow || typeof pageRow['id'] !== 'string') {
      return cardoError('not_found', 'Arris document has no page')
    }
    const pageId = pageRow['id']
    const { width, height } = pageDimensions(pageRow)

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
    const metadata = { format, width, height, scale, revision, session, page_id: pageId }
    const existing = this.cache.get(cacheKey)
    if (existing) {
      existing.lastUsedAt = Date.now()
      return cardoOk({
        assetRef: `arris/${existing.filename}`,
        ...metadata,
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
    if (snapReply.ok && isRecord(snapReply.result)) {
      const binding = isRecord(snapReply.result['binding']) ? snapReply.result['binding'] : null
      const snapFence = binding && isRecord(binding['fence']) ? binding['fence'] : null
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
            return cardoError('evaluation_failed', `Arris evaluation ${String(st.result['state'])}`)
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
      ...metadata,
      job_id: exported.result?.['job_id'] ?? null,
      bytes: info.size,
      contentBounds: exported.result?.['content_bounds'] ?? null,
      fence,
      cached: false,
    })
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

  close(): void {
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
