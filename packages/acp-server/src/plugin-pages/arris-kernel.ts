import { randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { isRecord } from '../value.js'
import type { CardoAddress } from './cardo.js'
import type { ResolvedPluginPagesOptions } from './options.js'

const PROBE_TIMEOUT_MS = 400
const CALL_TIMEOUT_MS = 30_000
export type ArrisLiveInstance = {
  instance: string
  name: string
  socket: string
  graphs: string[]
  sourcePath: string | null
  pid: number | null
}

export type CardoReply = {
  ok: boolean
  result?: Record<string, unknown> | undefined
  error?: { code?: string; message?: string; details?: Record<string, unknown> } | undefined
  receipt?: Record<string, unknown> | undefined
}

export function cardoError(
  code: string,
  message: string,
  details?: Record<string, unknown>
): CardoReply {
  return {
    ok: false,
    error: { code, message, ...(details !== undefined ? { details } : {}) },
  }
}

export function cardoOk(result: Record<string, unknown>): CardoReply {
  return { ok: true, result }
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

export function unixCardoCall(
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
  if (!isRecord(start) || !Array.isArray(start['argv'])) return null
  const argv = start['argv'].filter((v): v is string => typeof v === 'string')
  for (const arg of argv) {
    if (arg.endsWith('.arris.json') || arg.endsWith('.arris-board.json')) {
      return arg
    }
  }
  return null
}

export async function listInstances(
  options: ResolvedPluginPagesOptions
): Promise<ArrisLiveInstance[]> {
  const dir = options.arrisKernelsDir
  const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => f.endsWith('.json'))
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
      const graphLocations = isRecord(raw['graph_locations'])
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

export async function resolveGraphContext(
  inst: ArrisLiveInstance,
  args: Record<string, unknown>,
  address: CardoAddress
) {
  const requestedOwner =
    typeof args['owner'] === 'string' && args['owner'].trim() ? args['owner'].trim() : address.owner
  const requestedGraph =
    typeof args['graph'] === 'string' && args['graph'].trim() ? args['graph'].trim() : address.graph

  // Probe board.inspect first (harmlessly refuses on single-document instances).
  let isBoard = false
  let frames: unknown[] = []
  const owners: string[] = []

  const boardReply = await unixCardoCall(inst.socket, 'board.inspect', {})
  if (boardReply.ok && isRecord(boardReply.result) && Array.isArray(boardReply.result['frames'])) {
    isBoard = true
    frames = boardReply.result['frames']
    for (const frame of frames) {
      if (isRecord(frame) && typeof frame['id'] === 'string') {
        owners.push(frame['id'])
      }
    }
  }

  const owner = requestedOwner ?? (isBoard ? owners[0] : undefined)
  let graph = requestedGraph
  if (!graph) {
    if (isBoard) {
      const frame = frames.find((f) => isRecord(f) && f['id'] === owner)
      if (isRecord(frame) && typeof frame['graph'] === 'string') {
        graph = frame['graph']
      } else if (isRecord(frame) && typeof frame['document_id'] === 'string') {
        graph = frame['document_id']
      }
    }
    if (!graph) {
      graph = inst.graphs[0] ?? 'drawing'
    }
  }
  return { owner, graph, owners, isBoard, frames }
}

export type ArrisGraph = Pick<Awaited<ReturnType<typeof resolveGraphContext>>, 'graph' | 'owner'>

export async function queryPages(socket: string, { graph, owner }: ArrisGraph) {
  const reply = await unixCardoCall(socket, 'graph.query', { graph, type: 'arris.page' }, { owner })
  const result = reply.ok ? reply.result : undefined
  const fence = isRecord(result?.['fence']) ? result['fence'] : null
  return {
    reply,
    fence,
    rows: Array.isArray(result?.['rows']) ? result['rows'].filter(isRecord) : [],
    revision: typeof fence?.['revision'] === 'number' ? fence['revision'] : 0,
    session: typeof fence?.['session'] === 'string' ? fence['session'] : '',
  }
}

export function pageDimensions(row: Record<string, unknown>) {
  const domain = isRecord(row['domain']) ? row['domain'] : {}
  return {
    width: typeof domain['width'] === 'number' ? domain['width'] : 800,
    height: typeof domain['height'] === 'number' ? domain['height'] : 600,
    order: typeof domain['order'] === 'number' ? domain['order'] : 0,
  }
}
