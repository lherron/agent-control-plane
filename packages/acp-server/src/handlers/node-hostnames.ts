import { reverse } from 'node:dns/promises'
import { isIP } from 'node:net'

type Peer = { nodeId: string; endpoint: string }

const LOOKUP_MS = 250
const KEEP_MS = 10 * 60_000
const found = new Map<string, { name: string; until: number }>()

/** The short hostname of a peer's machine, or undefined when it can't be found in time. */
async function hostname(endpoint: string, lookup: typeof reverse): Promise<string | undefined> {
  if (!URL.canParse(endpoint)) return undefined
  const host = new URL(endpoint).hostname.replace(/^\[|\]$/g, '')
  if (isIP(host) === 0) return host.split('.')[0]
  const kept = found.get(host)
  if (kept !== undefined && kept.until > Date.now()) return kept.name
  let timer: ReturnType<typeof setTimeout> | undefined
  const names = await Promise.race([
    lookup(host).catch(() => []),
    new Promise<string[]>((resolve) => {
      timer = setTimeout(() => resolve([]), LOOKUP_MS)
    }),
  ])
  clearTimeout(timer)
  const name = names[0]?.split('.')[0]
  if (name) found.set(host, { name, until: Date.now() + KEEP_MS })
  return name || undefined
}

/** Machine names by peer node id, for showing where a session runs. Unknown ones are left out. */
export async function nodeHostnames(
  peers: readonly Peer[],
  lookup: typeof reverse = reverse
): Promise<Record<string, string>> {
  const names = await Promise.all(
    peers.map(async (peer) => [peer.nodeId, await hostname(peer.endpoint, lookup)] as const)
  )
  return Object.fromEntries(names.filter((entry): entry is [string, string] => !!entry[1]))
}
