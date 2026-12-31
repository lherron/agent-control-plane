/**
 * Bounded per-page runtime error ring and live mount tracker for mobile plugin pages
 * (docs/mobile-plugins-spec.md §2.2).
 */

export const PLUGIN_PAGE_ERRORS_MAX = 20
const MESSAGE_MAX = 512
const SOURCE_MAX = 256
const STACK_MAX = 1024

export type PluginPageErrorKind = 'error' | 'rejection' | 'console'
export type PluginPageErrorDevice = 'ios' | 'unknown'

export type PluginPageErrorEntry = {
  id: number
  revision: string
  device: PluginPageErrorDevice
  kind: PluginPageErrorKind
  message: string
  source: string | null
  line: number | null
  column: number | null
  stack: string | null
  at: string
}

export type PluginPageMountInfo = {
  page: string
  revision: string
  deviceId: string
  mountedAt: string
}

type PageErrorBucket = {
  revision: string
  entries: PluginPageErrorEntry[]
}

function clampString(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

function parseKind(value: unknown): PluginPageErrorKind {
  return value === 'rejection' || value === 'console' ? value : 'error'
}

function parseDevice(value: unknown): PluginPageErrorDevice {
  return value === 'ios' ? 'ios' : 'unknown'
}

function parseLineNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.floor(value)
}

export class PluginPageErrorStore {
  private readonly buckets = new Map<string, PageErrorBucket>()
  private readonly mounts = new Map<object, Map<string, PluginPageMountInfo>>()
  private nextId = 1

  record(input: {
    pageId: string
    currentRevision: string
    reportedRevision: string
    kind?: unknown
    device?: unknown
    message: string
    source?: unknown
    line?: unknown
    column?: unknown
    stack?: unknown
  }):
    | { ignored: true; reason: 'stale_revision' }
    | { ignored: false; entry: PluginPageErrorEntry; count: number } {
    if (input.reportedRevision !== input.currentRevision) {
      return { ignored: true, reason: 'stale_revision' }
    }
    let bucket = this.buckets.get(input.pageId)
    if (bucket === undefined || bucket.revision !== input.currentRevision) {
      bucket = { revision: input.currentRevision, entries: [] }
      this.buckets.set(input.pageId, bucket)
    }
    const message = clampString(input.message, MESSAGE_MAX) ?? 'Unknown runtime error'
    const entry: PluginPageErrorEntry = {
      id: this.nextId++,
      revision: input.currentRevision,
      device: parseDevice(input.device),
      kind: parseKind(input.kind),
      message,
      source: clampString(input.source, SOURCE_MAX),
      line: parseLineNumber(input.line),
      column: parseLineNumber(input.column),
      stack: clampString(input.stack, STACK_MAX),
      at: new Date().toISOString(),
    }
    bucket.entries.push(entry)
    if (bucket.entries.length > PLUGIN_PAGE_ERRORS_MAX) {
      bucket.entries.splice(0, bucket.entries.length - PLUGIN_PAGE_ERRORS_MAX)
    }
    return { ignored: false, entry, count: bucket.entries.length }
  }

  /**
   * Reads stored errors for `pageId`. If `currentRevision` differs from the stored
   * bucket's revision, clears stale entries immediately and returns `[]`.
   */
  list(pageId: string, currentRevision: string): PluginPageErrorEntry[] {
    const bucket = this.buckets.get(pageId)
    if (bucket === undefined) return []
    if (bucket.revision !== currentRevision) {
      this.buckets.delete(pageId)
      return []
    }
    return [...bucket.entries]
  }

  clear(pageId: string): void {
    this.buckets.delete(pageId)
  }

  clearIfRevisionChanged(pageId: string, currentRevision: string): void {
    const bucket = this.buckets.get(pageId)
    if (bucket !== undefined && bucket.revision !== currentRevision) {
      this.buckets.delete(pageId)
    }
  }

  setMounted(socketKey: object, info: PluginPageMountInfo): void {
    let map = this.mounts.get(socketKey)
    if (map === undefined) {
      map = new Map()
      this.mounts.set(socketKey, map)
    }
    map.set(info.page, info)
  }

  setUnmounted(socketKey: object, pageId: string): void {
    const map = this.mounts.get(socketKey)
    if (map === undefined) return
    map.delete(pageId)
    if (map.size === 0) this.mounts.delete(socketKey)
  }

  removeSocket(socketKey: object): void {
    this.mounts.delete(socketKey)
  }

  activeMountsFor(
    pageId: string
  ): Array<{ deviceId: string; revision: string; mountedAt: string }> {
    const result: Array<{ deviceId: string; revision: string; mountedAt: string }> = []
    for (const map of this.mounts.values()) {
      const mount = map.get(pageId)
      if (mount !== undefined) {
        result.push({
          deviceId: mount.deviceId,
          revision: mount.revision,
          mountedAt: mount.mountedAt,
        })
      }
    }
    return result
  }
}
