import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** The pid `acp server` recorded in this runtime directory, whether or not it still runs. */
export function readServerPid(runtimeDir: string): number | undefined {
  try {
    const pid = Number.parseInt(readFileSync(join(runtimeDir, 'server.pid'), 'utf8'), 10)
    return pid > 0 ? pid : undefined
  } catch {
    return undefined
  }
}

/**
 * A second server on one runtime directory takes over the pid file, so `acp server stop`
 * stops the wrong one, leaves a stuck "Processing" post on every Discord message and locks
 * the first one's database writes out. So its start is refused.
 *
 * A crash leaves the pid file behind and its number may since belong to another program.
 * The server started before it was recorded; a program that got the number later did not.
 */
export function refuseSecondServer(runtimeDir: string): void {
  const pid = readServerPid(runtimeDir)
  if (pid === undefined || pid === process.pid) return
  const ps = Bun.spawnSync(['/bin/ps', '-o', 'lstart=', '-p', String(pid)], {
    env: { LC_ALL: 'C', TZ: 'UTC' },
  })
  const startedAt = Date.parse(`${ps.stdout.toString().trim()} UTC`)
  if (!(startedAt <= statSync(join(runtimeDir, 'server.pid')).mtimeMs)) return
  throw new Error(
    `another ACP server (pid ${pid}, started ${new Date(startedAt).toISOString()}) is already running on ${runtimeDir}; stop it first, or set ACP_RUNTIME_DIR and separate databases`
  )
}
