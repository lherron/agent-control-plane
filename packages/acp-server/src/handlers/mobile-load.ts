import { statfs } from 'node:fs/promises'
import { availableParallelism, homedir, loadavg } from 'node:os'
import { join } from 'node:path'

import type { RouteHandler } from '../routing/route-context.js'

const headers = { 'Cache-Control': 'no-store' }

/** The phone's machine names, and the HRC node each one is. */
const nodes = new Map([
  ['mini', 'svc'],
  ['alphawin', 'alphawin'],
])

/** What `df` calls available on the volume of ~/praesidium. */
async function localDiskFree(): Promise<number | undefined> {
  try {
    const { bavail, bsize } = await statfs(join(homedir(), 'praesidium'))
    return bavail * bsize
  } catch {
    return undefined
  }
}

export const handleMobileLoad: RouteHandler = async ({ url, deps }) => {
  const machine = url.searchParams.get('machine')
  if (machine === null) {
    const diskFreeBytes = await localDiskFree()
    return Response.json(
      { averages: loadavg(), cores: availableParallelism(), diskFreeBytes },
      { headers }
    )
  }
  const node = nodes.get(machine)
  if (node === undefined) {
    return Response.json({ error: 'unknown_machine' }, { status: 400, headers })
  }
  if (deps.hrcClient?.readNodeLoad === undefined) {
    return Response.json({ error: 'hrc_unconfigured' }, { status: 503, headers })
  }
  const { reachable, load, diskFreeBytes } = await deps.hrcClient.readNodeLoad(node)
  return Response.json(
    {
      machine,
      reachable,
      ...(load === null ? {} : { value: load.value, cores: load.cores }),
      diskFreeBytes,
    },
    { headers }
  )
}
