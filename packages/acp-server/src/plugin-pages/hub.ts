/**
 * Live-reload watcher, error store, mount tracker, and Arris adapter hub for mobile
 * plugin pages (docs/mobile-plugins-spec.md §2.1–§2.3).
 *
 * File watching starts lazily when the first dashboard WS opts in via `plugin.watch`
 * (or when `startWatching()` is called explicitly), and stops cleanly on `close()`.
 */
import { type FSWatcher, watch } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { writeLogLine } from 'acp-core'

import { type MobileWebSocketLike, sendMobileJsonEnvelope } from '../handlers/mobile-ws.js'
import { ArrisPluginAdapter } from './arris-adapter.js'
import { buildMobilePluginCatalog } from './catalog.js'
import { PluginPageErrorStore } from './errors.js'
import type { ResolvedPluginPagesOptions } from './options.js'

type PageSummarySnapshot = {
  id: string
  title: string
  icon: string
  revision: string
}

type HubSnapshot = {
  catalogRevision: string
  pages: Map<string, PageSummarySnapshot>
}

function expandHome(path: string): string {
  return path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}

async function readConfiguredRoots(configPath: string): Promise<string[]> {
  try {
    const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>
    const roots = config['plugins.roots'] ?? ['~/.loggia/plugins']
    return Array.isArray(roots) ? roots.filter((r) => typeof r === 'string').map(expandHome) : []
  } catch {
    return []
  }
}

async function computeSnapshot(
  options: ResolvedPluginPagesOptions,
  arris: ArrisPluginAdapter
): Promise<HubSnapshot> {
  const catalog = await buildMobilePluginCatalog(options, arris, 'cached')
  const summaries: PageSummarySnapshot[] = catalog.pages.map((page) => ({
    id: page.id,
    title: page.title,
    icon: page.icon,
    revision: page.revision,
  }))
  return {
    catalogRevision: catalog.revision,
    pages: new Map(summaries.map((item) => [item.id, item])),
  }
}

export class PluginPagesHub {
  readonly errors = new PluginPageErrorStore()
  readonly arris = new ArrisPluginAdapter()

  private readonly watchers = new Set<MobileWebSocketLike>()
  private readonly fsWatchers = new Map<string, FSWatcher>()
  private debounceTimer: ReturnType<typeof setTimeout> | undefined
  private lastSnapshot: HubSnapshot | undefined
  private watchingOptions: ResolvedPluginPagesOptions | undefined
  private rescanning = false
  private rescanPending = false
  private closed = false

  async watchSocket(ws: MobileWebSocketLike, options: ResolvedPluginPagesOptions): Promise<void> {
    if (this.closed) return
    this.watchers.add(ws)
    // Start file watchers before capturing the baseline so an edit between the two is never missed.
    await this.ensureFsWatchers(options)
    if (this.closed || !this.watchers.has(ws)) return
    const snapshot = await this.ensureBaseline(options)
    if (this.closed || !this.watchers.has(ws)) return
    this.sendWatching(ws, snapshot)
  }

  private sendWatching(ws: MobileWebSocketLike, snapshot: HubSnapshot): void {
    sendMobileJsonEnvelope(ws, {
      type: 'plugin.watching',
      revision: snapshot.catalogRevision,
      pageRevisions: Object.fromEntries(
        [...snapshot.pages.entries()].map(([id, item]) => [id, item.revision])
      ),
    })
  }

  unwatchSocket(ws: MobileWebSocketLike): void {
    this.watchers.delete(ws)
    if (this.watchers.size === 0) {
      this.stopFsWatchers()
    }
  }

  removeSocket(ws: MobileWebSocketLike): void {
    this.errors.removeSocket(ws.data)
    this.unwatchSocket(ws)
  }

  private async ensureBaseline(options: ResolvedPluginPagesOptions): Promise<HubSnapshot> {
    if (this.lastSnapshot !== undefined) return this.lastSnapshot
    const snap = await computeSnapshot(options, this.arris)
    this.lastSnapshot = snap
    return snap
  }

  private async ensureFsWatchers(options: ResolvedPluginPagesOptions): Promise<void> {
    if (this.closed) return
    this.watchingOptions = options
    const targets = new Set<string>()
    targets.add(dirname(options.loggiaConfigPath))
    for (const root of await readConfiguredRoots(options.loggiaConfigPath)) {
      targets.add(root)
    }

    // Remove watchers no longer in targets.
    for (const [path, watcher] of [...this.fsWatchers.entries()]) {
      if (!targets.has(path)) {
        watcher.close()
        this.fsWatchers.delete(path)
      }
    }

    // Add missing watchers.
    for (const target of targets) {
      if (this.fsWatchers.has(target)) continue
      try {
        const isConfigDir = target === dirname(options.loggiaConfigPath)
        const watcher = watch(
          target,
          { recursive: !isConfigDir && process.platform === 'darwin' },
          () => {
            this.scheduleRescan(options)
          }
        )
        watcher.on('error', () => {
          watcher.close()
          this.fsWatchers.delete(target)
        })
        this.fsWatchers.set(target, watcher)
      } catch {
        // Root may not exist yet; ignore cleanly.
      }
    }
  }

  private stopFsWatchers(): void {
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = undefined
    }
    for (const watcher of this.fsWatchers.values()) {
      watcher.close()
    }
    this.fsWatchers.clear()
    // Drop the cached baseline while unwatched so the next reconnect reads fresh on-disk state.
    this.lastSnapshot = undefined
  }

  private scheduleRescan(options: ResolvedPluginPagesOptions): void {
    if (this.closed) return
    if (this.debounceTimer !== undefined) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined
      void this.rescanAndBroadcast(options)
    }, options.watchDebounceMs)
  }

  async rescanAndBroadcast(options: ResolvedPluginPagesOptions): Promise<void> {
    if (this.closed) return
    if (this.rescanning) {
      this.rescanPending = true
      return
    }
    this.rescanning = true
    try {
      const next = await computeSnapshot(options, this.arris)
      const prev = this.lastSnapshot
      this.lastSnapshot = next

      // Refresh root watchers in case loggia config changed.
      if (this.watchers.size > 0) {
        await this.ensureFsWatchers(options)
      }

      if (prev === undefined) {
        // The first read failed when these sockets opted in; they are still waiting for it.
        for (const ws of this.watchers) this.sendWatching(ws, next)
        return
      }

      const changedPages: Array<{ id: string; revision: string }> = []
      for (const [id, item] of next.pages.entries()) {
        const prior = prev.pages.get(id)
        if (prior === undefined || prior.revision !== item.revision) {
          this.errors.clearIfRevisionChanged(id, item.revision)
          if (prior !== undefined) {
            changedPages.push({ id, revision: item.revision })
          }
        }
      }
      for (const id of prev.pages.keys()) {
        if (!next.pages.has(id)) {
          this.errors.clear(id)
        }
      }

      if (next.catalogRevision === prev.catalogRevision && changedPages.length === 0) {
        return
      }

      writeLogLine({
        level: 'info',
        component: 'mobile-plugins',
        event: 'plugin.hot_reload_broadcast',
        data: {
          catalogRevision: next.catalogRevision,
          changedPages: changedPages.map((p) => p.id),
          watchers: this.watchers.size,
        },
      })

      for (const ws of this.watchers) {
        for (const changed of changedPages) {
          sendMobileJsonEnvelope(ws, {
            type: 'plugin.pageUpdated',
            page: changed.id,
            revision: changed.revision,
            catalogRevision: next.catalogRevision,
          })
        }
        if (next.catalogRevision !== prev.catalogRevision) {
          sendMobileJsonEnvelope(ws, {
            type: 'plugin.catalogChanged',
            revision: next.catalogRevision,
            pages: [...next.pages.keys()],
          })
        }
      }
    } catch (error) {
      writeLogLine({
        level: 'warn',
        component: 'mobile-plugins',
        event: 'plugin.rescan_failed',
        data: { error: error instanceof Error ? error.message : String(error) },
      })
    } finally {
      this.rescanning = false
      if (this.rescanPending && !this.closed) {
        this.rescanPending = false
        void this.rescanAndBroadcast(this.watchingOptions ?? options)
      }
    }
  }

  close(): void {
    this.closed = true
    this.stopFsWatchers()
    this.watchers.clear()
    this.arris.close()
  }
}
