import { createHash } from 'node:crypto'

import { ARRIS_MOUNT_NAME, type ArrisPluginAdapter } from './arris-adapter.js'
import {
  type MountDiscovery,
  backstopMs,
  cachedDiscovery,
  cliDeadlineSeconds,
  discoverMount,
} from './discovery.js'
import { type PluginPage, readPluginPages } from './manifest.js'
import type { ResolvedPluginPagesOptions } from './options.js'

export type CatalogMountEntry = {
  available: boolean
  ops: Record<
    string,
    {
      holds: boolean
      timeout: number | null
      deadlineSeconds: number
    } | null
  >
}

export type CatalogPageEntry = {
  id: string
  title: string
  icon: string
  pageRevision: string
  mounts: Record<string, CatalogMountEntry>
}

export type BuiltMobilePluginCatalog = {
  revision: string
  pages: PluginPage[]
  entries: CatalogPageEntry[]
}

/**
 * Single authoritative catalog builder & revision hash shared by
 * `GET /v1/mobile/plugins`, `GET /v1/mobile/plugins/status`, `plugin.watching`,
 * and `plugin.catalogChanged` so every surface reports the exact same catalog revision.
 */
export async function buildMobilePluginCatalog(
  options: ResolvedPluginPagesOptions,
  arris: ArrisPluginAdapter,
  mode: 'fresh' | 'cached' = 'cached'
): Promise<BuiltMobilePluginCatalog> {
  const pages = await readPluginPages(options)
  const mountNames = [...new Set(pages.flatMap((page) => Object.keys(page.mounts)))]
  const discover = (mount: string): Promise<MountDiscovery | undefined> => {
    if (mount === ARRIS_MOUNT_NAME) return Promise.resolve(arris.discovery())
    return mode === 'fresh' ? discoverMount(options, mount) : cachedDiscovery(options, mount)
  }
  const discovered = new Map(
    await Promise.all(mountNames.map(async (mount) => [mount, await discover(mount)] as const))
  )
  const entries: CatalogPageEntry[] = pages.map((page) => ({
    id: page.id,
    title: page.title,
    icon: page.icon,
    pageRevision: page.revision,
    mounts: Object.fromEntries(
      Object.entries(page.mounts).map(([mount, { ops }]) => {
        const discovery = discovered.get(mount)
        return [
          mount,
          {
            available: discovery !== undefined,
            ops: Object.fromEntries(
              ops.map((op) => {
                const declared = discovery?.ops.get(op)
                return [
                  op,
                  declared === undefined
                    ? null
                    : {
                        ...declared,
                        deadlineSeconds:
                          backstopMs(options, cliDeadlineSeconds(options, discovery, op)) / 1000,
                      },
                ]
              })
            ),
          },
        ]
      })
    ),
  }))
  const revision = createHash('sha256').update(JSON.stringify(entries)).digest('hex')
  return { revision, pages, entries }
}
