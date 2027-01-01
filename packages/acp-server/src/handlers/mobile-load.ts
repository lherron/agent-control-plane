import { execFile } from 'node:child_process'
import { availableParallelism, loadavg } from 'node:os'

import type { RouteHandler } from '../routing/route-context.js'

const headers = { 'Cache-Control': 'no-store' }
type Peer = 'mini' | 'alphawin'
type Reading = { reachable: boolean; value?: number; cores?: number }

// Like Loggia, use the Windows processor queue (Windows has no load average).
// Print a marker first so a stalled counter is distinct from a failed connection.
const commands = {
  mini: 'echo ready; sysctl -n hw.ncpu vm.loadavg',
  alphawin: String.raw`echo ready; [Environment]::ProcessorCount; typeperf -sc 1 "\System\Processor Queue Length"`,
}

function readPeer(machine: Peer): Promise<Reading> {
  const args = ['-nT', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', machine, commands[machine]]
  return new Promise((resolve) => {
    execFile('/usr/bin/ssh', args, { timeout: 4500, maxBuffer: 4096 }, (error, stdout) => {
      const [marker, count, sample, ...rows] = stdout.trim().split(/\r?\n/)
      if (marker?.trim() !== 'ready') {
        resolve({ reachable: !error })
        return
      }
      const cores = Number(count)
      const value = Number(
        machine === 'mini'
          ? sample?.match(/^\{\s*([\d.]+)\s/)?.[1]
          : rows.find((row) => /^"[^"]+","[\d.]+"$/.test(row))?.split('"')[3]
      )
      if (
        error ||
        !Number.isSafeInteger(cores) ||
        cores <= 0 ||
        !Number.isFinite(value) ||
        value < 0
      ) {
        resolve({ reachable: true })
        return
      }
      resolve({ reachable: true, value, cores })
    })
  })
}

// Share simultaneous probes, never reuse a completed reading.
const pending = new Map<Peer, Promise<Reading>>()

export const handleMobileLoad: RouteHandler = async ({ url }) => {
  const machine = url.searchParams.get('machine')
  if (machine === null) {
    return Response.json({ averages: loadavg(), cores: availableParallelism() }, { headers })
  }
  if (machine !== 'mini' && machine !== 'alphawin') {
    return Response.json({ error: 'unknown_machine' }, { status: 400, headers })
  }
  const probe = pending.get(machine) ?? readPeer(machine).finally(() => pending.delete(machine))
  pending.set(machine, probe)
  return Response.json({ machine, ...(await probe) }, { headers })
}
