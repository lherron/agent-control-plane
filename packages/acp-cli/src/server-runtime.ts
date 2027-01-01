import { openSync, readFileSync } from 'node:fs'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createClient } from '@wrkq/client'
import { writeLogLine } from 'acp-core'
import { openInterfaceStore } from 'acp-interface-store'
import { type AcpServerCliOptions, resolveCliOptions, startAcpServeBin } from 'acp-server'
import {
  DEFAULT_BINDINGS_REFRESH_MS,
  DEFAULT_DELIVERY_IDLE_MS,
  DEFAULT_DELIVERY_POLL_MS,
  DEFAULT_LEDGER_MAX_DELIVERY_ATTEMPTS,
  DEFAULT_LEDGER_MAX_RATE_LIMIT_ATTEMPTS,
  DEFAULT_MAX_CHARS,
  GatewayDiscordApp,
  envNumber,
} from 'gateway-discord'
import { CliServerError, CliUsageError, printText } from './cli-runtime.js'
import { printJson } from './print.js'

const DEFAULT_RUNTIME_ROOT = '/Users/lherron/praesidium/var/run/acp'
const DEFAULT_LOG_PATH = '/Users/lherron/praesidium/var/logs/agent-control-plane/acp-server.log'
const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_PORT = 18470
const DEFAULT_LAUNCHD_LABEL = 'com.praesidium.acp-server'
const DEFAULT_GATEWAY_ID = 'acp-discord-smoke'
const DISALLOWED_BIND_HOSTS = new Set(['0.0.0.0', '::'])

export type AcpServerPaths = {
  runtimeRoot: string
  pidPath: string
  logPath: string
}

export type LaunchdOwner = {
  label: string
  domain: string
  serviceTarget: string
}

export type AcpServerRuntimeStatus = {
  running: boolean
  pid?: number | undefined
  pidAlive: boolean
  pidPath: string
  endpoint: string
  endpointResponsive: boolean
}

export function renderServerHelp(): string {
  return [
    'Usage:',
    '  acp server [start] [--foreground|--daemon] [options]',
    '  acp server serve [options]',
    '  acp server stop [--timeout-ms <ms>] [--force]',
    '  acp server restart [--foreground|--daemon] [options]',
    '  acp server status [--json]',
    '  acp server health',
    '',
    'Options:',
    '  --no-discord              Start only the ACP HTTP server',
    '  --wrkq-db <locator>       Local path or rpc:// locator; defaults to ACP_WRKQ_DB or WRKQ_DB',
    '  --wrkq-db-path <path>     Legacy path-only input; defaults to ACP_WRKQ_DB_PATH or WRKQ_DB_PATH',
    '  --interface-db-path <path> Defaults to ACP_INTERFACE_DB_PATH',
    '  --host <host>             Comma-separated bind host list; defaults to ACP_HOST or 127.0.0.1',
    '  --port <port>             Defaults to ACP_PORT or 18470',
    '  --actor <agentId>         Defaults to ACP_ACTOR, WRKQ_ACTOR, or acp-server',
    '',
    'Environment:',
    '  ACP_WRKQ_DB / WRKQ_DB    Canonical wrkq local path or rpc:// locator',
    '  ACP_WRKQ_DB_PATH / WRKQ_DB_PATH Legacy path-only compatibility inputs',
    '  ACP_RUNTIME_DIR           Runtime files (default: /Users/lherron/praesidium/var/run/acp)',
    '  ACP_LOG_PATH              Daemon fallback log (default: /Users/lherron/praesidium/var/logs/agent-control-plane/acp-server.log)',
    '  ACP_ACCESS_LOG_PATH       Apache combined access log (unset = disabled)',
    '  ACP_REAL_HRC_LAUNCHER     Defaults to 1 for acp server',
    '  ACP_DISABLE_DISCORD_GATEWAY=1 disables the in-process Discord gateway',
    '  DISCORD_TOKEN             Discord bot token; falls back to DISCORD_BLASTER_TOKEN, then Consul',
    '  ACP_DISCORD_TOKEN_KV      Consul KV path for token fallback',
    '  ACP_DISCORD_CONTROL_PLANE_CHANNEL_ID fixed room-ledger mirror channel; falls back to Consul',
    '  ACP_DISCORD_RETAIN_TURN_PROGRESS=0 removes tool traces from final reply cards (default: 1)',
    '                              LaunchAgent env changes require bootout/bootstrap; kickstart does not re-read plists',
    '  ACP_LAUNCHD_LABEL         LaunchAgent label (default: com.praesidium.acp-server)',
  ].join('\n')
}

function hasFlag(args: readonly string[], ...names: string[]): boolean {
  return args.some((arg) => names.includes(arg))
}

function valueAfter(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name)
  if (index < 0) {
    return undefined
  }
  return args[index + 1]
}

function parseTimeoutMs(args: readonly string[], fallback: number): number {
  const raw = valueAfter(args, '--timeout-ms')
  if (raw === undefined) {
    return fallback
  }
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new CliUsageError('--timeout-ms must be a positive integer')
  }
  return parsed
}

function stripLifecycleArgs(args: readonly string[]): string[] {
  const stripped: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === undefined) {
      continue
    }
    if (
      arg === '--foreground' ||
      arg === '--daemon' ||
      arg === '-d' ||
      arg === '--background' ||
      arg === '--no-discord' ||
      arg === '--force' ||
      arg === '--json'
    ) {
      continue
    }
    if (arg === '--timeout-ms') {
      index += 1
      continue
    }
    stripped.push(arg)
  }
  return stripped
}

function resolveServerMode(
  args: readonly string[],
  defaultMode: 'foreground' | 'daemon'
): 'foreground' | 'daemon' {
  const wantsDaemon = hasFlag(args, '--daemon', '-d', '--background')
  const wantsForeground = hasFlag(args, '--foreground')
  if (wantsDaemon && wantsForeground) {
    throw new CliUsageError('choose either --foreground or --daemon/--background, not both')
  }
  if (wantsForeground) {
    return 'foreground'
  }
  if (wantsDaemon) {
    return 'daemon'
  }
  return defaultMode
}

export function resolveAcpServerPaths(env: NodeJS.ProcessEnv = process.env): AcpServerPaths {
  const runtimeRoot = env['ACP_RUNTIME_DIR'] ?? DEFAULT_RUNTIME_ROOT
  return {
    runtimeRoot,
    pidPath: `${runtimeRoot}/server.pid`,
    logPath: env['ACP_LOG_PATH'] ?? DEFAULT_LOG_PATH,
  }
}

function readPidFile(pidPath: string): number | undefined {
  try {
    const raw = readFileSync(pidPath, 'utf8').trim()
    if (raw.length === 0) {
      return undefined
    }
    const pid = Number.parseInt(raw, 10)
    return Number.isFinite(pid) && pid > 0 ? pid : undefined
  } catch {
    return undefined
  }
}

function isLiveProcess(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    if (code === 'ESRCH') {
      return false
    }
    if (code === 'EPERM') {
      return true
    }
    throw error
  }
}

async function isTcpResponsive(host: string, port: number, timeoutMs = 200): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const socket = connect({ host, port })
    let settled = false

    const finish = (value: boolean): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(value)
    }

    const timer = setTimeout(() => finish(false), timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

async function waitForCondition(
  check: () => boolean | Promise<boolean>,
  timeoutMs: number,
  intervalMs = 50
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) {
      return true
    }
    await delay(intervalMs)
  }
  return await check()
}

export async function execProcess(argv: string[]): Promise<{
  stdout: string
  stderr: string
  exitCode: number
}> {
  const proc = Bun.spawn(argv, {
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
    env: { ...process.env, PRAESIDIUM_CALLER: 'acp-cli' },
    ...(argv[0] === 'launchctl' && { timeout: 15_000, killSignal: 'SIGKILL' as const }),
  })

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])

  return { stdout, stderr, exitCode }
}

export async function detectLaunchdOwner(
  env: NodeJS.ProcessEnv = process.env
): Promise<LaunchdOwner | null> {
  if (process.platform !== 'darwin') {
    return null
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid === undefined) {
    return null
  }

  const label = env['ACP_LAUNCHD_LABEL'] ?? DEFAULT_LAUNCHD_LABEL
  const domain = `gui/${uid}`
  const serviceTarget = `${domain}/${label}`
  const result = await execProcess(['launchctl', 'print', serviceTarget])
  if (result.exitCode !== 0) {
    return null
  }
  return { label, domain, serviceTarget }
}

export async function launchctlKickstart(
  owner: LaunchdOwner,
  opts: { kill?: boolean } = {}
): Promise<void> {
  const argv = ['launchctl', 'kickstart']
  if (opts.kill) {
    argv.push('-k')
  }
  argv.push(owner.serviceTarget)
  const result = await execProcess(argv)
  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout).trim()
    throw new CliServerError(
      `launchctl kickstart failed (exit ${result.exitCode})${detail ? `: ${detail}` : ''}`
    )
  }
}

async function launchdPid(owner: LaunchdOwner) {
  const result = await execProcess(['launchctl', 'print', owner.serviceTarget])
  if (result.exitCode !== 0)
    throw new CliServerError(`Cannot inspect ${owner.serviceTarget}: ${result.stderr.trim()}`)
  const pid = /^\s*pid = (\d+)$/m.exec(result.stdout)?.[1]
  return pid ? Number(pid) : undefined
}

async function restartLaunchd(owner: LaunchdOwner, args: readonly string[]) {
  const { host, port } = resolveStatusEndpoint(args)
  const health = `http://${formatHostForUrl(host)}:${port}/health`
  const old = await launchdPid(owner)
  if (old !== undefined) {
    // kickstart -k grants only five seconds here. Signal the loaded job
    // without starting launchd's forced termination countdown.
    const term = await execProcess(['launchctl', 'kill', 'SIGTERM', owner.serviceTarget])
    if (term.exitCode !== 0 && (await launchdPid(owner)) === old)
      throw new CliServerError(`Cannot signal ${owner.serviceTarget}: ${term.stderr.trim()}`)
    if (
      !(await waitForCondition(() => !isLiveProcess(old), 13_000)) &&
      (await launchdPid(owner)) === old
    ) {
      process.stderr.write(
        `acp: pid ${old} still running after 13s, falling back to launchctl kickstart -k\n`
      )
      await launchctlKickstart(owner, { kill: true })
    }
  }
  // KeepAlive may already have replaced the process. A plain kickstart
  // starts an inactive service and leaves a concurrent start alone.
  if ((await launchdPid(owner)) === undefined) await launchctlKickstart(owner)
  const started = await waitForCondition(async () => {
    const pid = await launchdPid(owner)
    if (pid === undefined || pid === old) return false
    try {
      const response = await fetch(health, { signal: AbortSignal.timeout(500), redirect: 'error' })
      const body = (await response.json()) as { ok?: boolean; pid?: number; service?: string }
      return response.ok && body.ok === true && body.service === 'acp-server' && body.pid === pid
    } catch {
      return false
    }
  }, 15_000)
  if (!started)
    throw new CliServerError(`No new ${owner.serviceTarget} PID serving ${health} within 15s`)
}

function resolveStatusEndpoint(args: readonly string[]): {
  host: string
  port: number
} {
  const host = resolvePrimaryBindHost(valueAfter(args, '--host') ?? process.env['ACP_HOST'])
  const rawPort = valueAfter(args, '--port') ?? process.env['ACP_PORT']
  const port = rawPort === undefined ? DEFAULT_PORT : Number.parseInt(rawPort, 10)
  if (!Number.isFinite(port) || port <= 0) {
    throw new CliUsageError('--port must be a positive integer')
  }
  return { host, port }
}

function resolvePrimaryBindHost(hostValue: string | undefined): string {
  const [host = DEFAULT_HOST] = resolveBindHosts(hostValue ?? DEFAULT_HOST)
  return host
}

function resolveBindHosts(hostValue: string): string[] {
  const hosts = hostValue.split(',').map((host) => host.trim())
  if (hosts.length === 0 || hosts.some((host) => host.length === 0)) {
    throw new CliUsageError('ACP_HOST/--host must contain one or more non-empty hosts')
  }

  for (const host of hosts) {
    if (DISALLOWED_BIND_HOSTS.has(host)) {
      throw new CliUsageError(`ACP_HOST/--host must not bind ${host}; list specific hosts instead`)
    }
  }

  return hosts
}

function formatHostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

function resolvePrimaryServerBaseUrl(options: AcpServerCliOptions): string {
  return `http://${formatHostForUrl(resolvePrimaryBindHost(options.host))}:${options.port}`
}

export async function collectAcpServerStatus(
  args: readonly string[] = []
): Promise<AcpServerRuntimeStatus> {
  const paths = resolveAcpServerPaths()
  const { host, port } = resolveStatusEndpoint(args)
  const pid = readPidFile(paths.pidPath)
  const pidAlive = pid !== undefined ? isLiveProcess(pid) : false
  const endpointResponsive = await isTcpResponsive(host, port)
  return {
    running: endpointResponsive && (pid === undefined || pidAlive),
    ...(pid !== undefined ? { pid } : {}),
    pidAlive,
    pidPath: paths.pidPath,
    endpoint: `http://${formatHostForUrl(host)}:${port}`,
    endpointResponsive,
  }
}

export function formatAcpServerStatus(status: AcpServerRuntimeStatus): string {
  return `${[
    'ACP Server Status',
    `  running:     ${status.running ? 'yes' : 'no'}`,
    `  pid:         ${status.pid ?? '(none)'}`,
    `  pid alive:   ${status.pidAlive ? 'yes' : 'no'}`,
    `  pid file:    ${status.pidPath}`,
    `  endpoint:    ${status.endpoint}${status.endpointResponsive ? ' (responsive)' : ' (down)'}`,
  ].join('\n')}\n`
}

function gatewayDisabled(args: readonly string[], env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    hasFlag(args, '--no-discord') ||
    env['ACP_DISABLE_DISCORD_GATEWAY'] === '1' ||
    env['ACP_SERVER_NO_DISCORD'] === '1'
  )
}

function optionalEnvValue(env: NodeJS.ProcessEnv, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name]
    if (value !== undefined && value.length > 0) {
      return value
    }
  }
  return undefined
}

export function resolveDiscordRetainTurnProgress(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = optionalEnvValue(env, 'ACP_DISCORD_RETAIN_TURN_PROGRESS')
  if (raw === undefined) return true
  return !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase())
}

function resolveGatewayId(env: NodeJS.ProcessEnv = process.env): string {
  return optionalEnvValue(env, 'ACP_GATEWAY_ID', 'CP_GATEWAY_ID') ?? DEFAULT_GATEWAY_ID
}

async function consulKvGet(key: string): Promise<string | undefined> {
  const result = await execProcess(['consul', 'kv', 'get', key])
  if (result.exitCode !== 0) {
    return undefined
  }

  const value = result.stdout.trim()
  return value.length > 0 ? value : undefined
}

async function resolveDiscordToken(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const envToken = optionalEnvValue(env, 'DISCORD_TOKEN', 'DISCORD_BLASTER_TOKEN')
  if (envToken !== undefined) {
    return envToken
  }

  const keys = [
    env['ACP_DISCORD_TOKEN_KV'] ?? 'cfg/dev/_global/discord/master_token',
    'cfg/dev/_global/discord/blaster_token',
  ]
  for (const key of keys) {
    const token = await consulKvGet(key)
    if (token !== undefined) {
      return token
    }
  }

  throw new CliServerError(
    'Missing Discord token: set DISCORD_TOKEN or DISCORD_BLASTER_TOKEN, ' +
      'or make Consul key cfg/dev/_global/discord/master_token available'
  )
}

/** Resolve the fixed #job-runs channel id for lifecycle cards (T-05245). Env wins
 * over Consul; unset returns undefined so the gateway's job-runs loop stays off.
 * This is host config — no channel-name or interface-binding lookup. */
async function resolveJobRunsChannelId(
  env: NodeJS.ProcessEnv = process.env
): Promise<string | undefined> {
  const envValue = optionalEnvValue(env, 'ACP_DISCORD_JOB_RUNS_CHANNEL_ID')
  if (envValue !== undefined) {
    return envValue
  }
  const key =
    env['ACP_DISCORD_JOB_RUNS_CHANNEL_KV'] ?? 'cfg/dev/_global/discord/job_runs_channel_id'
  return consulKvGet(key)
}

/** Resolve the fixed #work-activity channel id for wrkq's task event cards (T-05270). Env wins over Consul; unset returns undefined so only those
 * cards stay off (job-runs is unaffected). Host config — no channel-name lookup. */
async function resolveWorkActivityChannelId(
  env: NodeJS.ProcessEnv = process.env
): Promise<string | undefined> {
  const envValue = optionalEnvValue(env, 'ACP_DISCORD_WORK_ACTIVITY_CHANNEL_ID')
  if (envValue !== undefined) {
    return envValue
  }
  const key =
    env['ACP_DISCORD_WORK_ACTIVITY_CHANNEL_KV'] ??
    'cfg/dev/_global/discord/work_activity_channel_id'
  return consulKvGet(key)
}

/** Resolve the fixed room-ledger mirror channel. Env wins over Consul; unset
 * leaves the root mirror off while routed human notices remain live. */
async function resolveControlPlaneChannelId(
  env: NodeJS.ProcessEnv = process.env
): Promise<string | undefined> {
  const envValue = optionalEnvValue(env, 'ACP_DISCORD_CONTROL_PLANE_CHANNEL_ID')
  if (envValue !== undefined) return envValue
  return consulKvGet('cfg/dev/_global/discord/control_plane_channel_id')
}

async function startGatewayInProcess(
  options: AcpServerCliOptions,
  commitWaker: Awaited<ReturnType<typeof startAcpServeBin>>['commitWaker'],
  env: NodeJS.ProcessEnv = process.env
): Promise<GatewayDiscordApp> {
  const jobRunsChannelId = await resolveJobRunsChannelId(env)
  const workActivityChannelId = await resolveWorkActivityChannelId(env)
  const controlPlaneChannelId = await resolveControlPlaneChannelId(env)
  const acpBaseUrl = resolvePrimaryServerBaseUrl(options)
  const ledgerClient = await createClient({
    dbLocator: options.wrkqDbLocator,
    principalRef: 'agent:gateway-discord',
    clientInfo: { name: 'gateway-discord', version: '0.1.0' },
    env: { ...env, PRAESIDIUM_CALLER: 'acp-server:gateway-discord' },
  })
  const ledgerStore = openInterfaceStore({ dbPath: options.interfaceDbPath })
  const app = new GatewayDiscordApp({
    acpBaseUrl,
    gatewayId: resolveGatewayId(env),
    discordToken: await resolveDiscordToken(env),
    maxChars: envNumber(['DISCORD_MAX_CHARS'], DEFAULT_MAX_CHARS),
    retainTurnProgress: resolveDiscordRetainTurnProgress(env),
    bindingsRefreshMs: envNumber(['ACP_BINDINGS_REFRESH_MS'], DEFAULT_BINDINGS_REFRESH_MS),
    deliveryPollMs: envNumber(['ACP_DELIVERY_POLL_MS'], DEFAULT_DELIVERY_POLL_MS),
    deliveryIdleMs: envNumber(['ACP_DELIVERY_IDLE_MS'], DEFAULT_DELIVERY_IDLE_MS),
    ...(jobRunsChannelId !== undefined ? { jobRunsChannelId } : {}),
    ...(workActivityChannelId !== undefined ? { workActivityChannelId } : {}),
    kernelSocketPath:
      optionalEnvValue(env, 'PRAESIDIUM_KERNEL_SOCKET') ??
      join(homedir(), 'praesidium/var/run/praesidium/kernel.sock'),
    ...(controlPlaneChannelId !== undefined ? { controlPlaneChannelId } : {}),
    maxDeliveryAttempts: envNumber(
      ['ACP_DISCORD_LEDGER_MAX_DELIVERY_ATTEMPTS'],
      DEFAULT_LEDGER_MAX_DELIVERY_ATTEMPTS
    ),
    maxRateLimitAttempts: envNumber(
      ['ACP_DISCORD_LEDGER_MAX_RATE_LIMIT_ATTEMPTS'],
      DEFAULT_LEDGER_MAX_RATE_LIMIT_ATTEMPTS
    ),
    ledgerHumanEgress: {
      client: ledgerClient,
      store: ledgerStore,
      closeOnStop: true,
      commitWaker,
    },
  })
  try {
    await app.start()
  } catch (error) {
    await ledgerClient.close()
    ledgerStore.close()
    throw error
  }
  return app
}

async function serverForeground(args: readonly string[]): Promise<void> {
  process.env['ACP_REAL_HRC_LAUNCHER'] ??= '1'

  const serverArgs = stripLifecycleArgs(args)
  const resolved = resolveCliOptions(serverArgs)
  if (resolved.help) {
    printText(renderServerHelp())
    return
  }

  const paths = resolveAcpServerPaths()
  await mkdir(dirname(paths.pidPath), { recursive: true })

  let server: Awaited<ReturnType<typeof startAcpServeBin>> | undefined
  let gateway: GatewayDiscordApp | undefined
  try {
    server = await startAcpServeBin(resolved.options)
    await writeFile(paths.pidPath, `${process.pid}\n`)

    const discordEnabled = !gatewayDisabled(args)
    if (discordEnabled) {
      gateway = await startGatewayInProcess(resolved.options, server.commitWaker)
    }

    // Startup stays on stderr (acp-server.err.log), where it has always gone.
    writeLogLine(
      {
        level: 'info',
        component: 'acp-server',
        event: 'server.listening',
        data: {
          endpoint: resolvePrimaryServerBaseUrl(resolved.options),
          pid: process.pid,
          discordGateway: discordEnabled ? resolveGatewayId() : null,
          ...server.startupConfig,
        },
      },
      'stderr'
    )

    let shuttingDown = false
    const shutdown = async () => {
      if (shuttingDown) {
        return
      }
      shuttingDown = true
      await server?.closeServer()
      await gateway?.stop()
      await server?.shutdown()
      try {
        await unlink(paths.pidPath)
      } catch {}
      process.exit(0)
    }

    process.on('SIGHUP', () => {})
    process.on('SIGINT', () => void shutdown())
    process.on('SIGTERM', () => void shutdown())
  } catch (error) {
    await gateway?.stop()
    await server?.shutdown()
    try {
      await unlink(paths.pidPath)
    } catch {}
    throw error
  }
}

async function daemonizeAndWait(args: readonly string[], timeoutMs = 5_000): Promise<number> {
  const paths = resolveAcpServerPaths()
  const { host, port } = resolveStatusEndpoint(args)
  await mkdir(paths.runtimeRoot, { recursive: true })
  await mkdir(dirname(paths.logPath), { recursive: true })

  const logFd = openSync(paths.logPath, 'a')
  const proc = Bun.spawn(
    ['bun', process.argv[1] ?? import.meta.path, 'server', 'serve', ...stripLifecycleArgs(args)],
    {
      detached: true,
      stdout: logFd,
      stderr: logFd,
      stdin: 'ignore',
      env: { ...process.env, PRAESIDIUM_CALLER: 'acp-cli' },
    }
  )

  proc.unref()
  await writeFile(paths.pidPath, `${proc.pid}\n`)

  const ready = await waitForCondition(() => isTcpResponsive(host, port), timeoutMs)
  if (!ready) {
    throw new CliServerError(
      `daemon did not become responsive within ${timeoutMs}ms (pid ${proc.pid}); log at ${paths.logPath}`
    )
  }

  process.stderr.write(`acp: daemon started (pid ${proc.pid}), log at ${paths.logPath}\n`)
  return proc.pid
}

async function stopServerProcess(
  args: readonly string[],
  options?: {
    timeoutMs?: number | undefined
    force?: boolean | undefined
    allowNotRunning?: boolean | undefined
  }
): Promise<void> {
  const paths = resolveAcpServerPaths()
  const { host, port } = resolveStatusEndpoint(args)
  const pid = readPidFile(paths.pidPath)
  const endpointResponsive = await isTcpResponsive(host, port)

  if (pid === undefined) {
    if (!endpointResponsive || options?.allowNotRunning) {
      return
    }
    throw new CliServerError(
      `daemon is responsive on http://${host}:${port}, but pid file is missing at ${paths.pidPath}`
    )
  }

  const timeoutMs = options?.timeoutMs ?? 5_000
  const force = options?.force ?? false

  if (!isLiveProcess(pid)) {
    try {
      await unlink(paths.pidPath)
    } catch {}
    if (!endpointResponsive || options?.allowNotRunning) {
      return
    }
    throw new CliServerError(`daemon endpoint is responsive, but pid ${pid} is not alive`)
  }

  process.kill(pid, 'SIGTERM')
  let stopped = await waitForCondition(
    async () => !isLiveProcess(pid) && !(await isTcpResponsive(host, port)),
    timeoutMs
  )

  if (!stopped && force) {
    process.kill(pid, 'SIGKILL')
    stopped = await waitForCondition(
      async () => !isLiveProcess(pid) && !(await isTcpResponsive(host, port)),
      timeoutMs
    )
  }

  if (!stopped) {
    throw new CliServerError(
      `daemon pid ${pid} did not stop within ${timeoutMs}ms${force ? ' after SIGTERM/SIGKILL' : ''}`
    )
  }

  try {
    await unlink(paths.pidPath)
  } catch {}
}

export async function runServerCommand(args: string[]): Promise<void> {
  const command = args[0]?.startsWith('-') ? undefined : args[0]
  const rest = command === undefined ? args : args.slice(1)

  if (command === '--help' || command === '-h' || rest.includes('--help') || rest.includes('-h')) {
    printText(renderServerHelp())
    return
  }

  if (command === undefined || command === 'start') {
    const mode = resolveServerMode(rest, 'foreground')
    const timeoutMs = parseTimeoutMs(rest, 5_000)
    const status = await collectAcpServerStatus(rest)
    if (status.running) {
      throw new CliServerError(
        `daemon already running at ${status.endpoint} (pid ${status.pid ?? 'unknown'})`
      )
    }

    const owner = await detectLaunchdOwner()
    if (owner !== null) {
      await launchctlKickstart(owner)
      process.stderr.write(`acp: launchd service started via ${owner.serviceTarget}\n`)
      return
    }

    if (mode === 'daemon') {
      await daemonizeAndWait(rest, timeoutMs)
      return
    }
    await serverForeground(rest)
    return
  }

  if (command === 'serve') {
    const status = await collectAcpServerStatus(rest)
    if (status.running) {
      throw new CliServerError(
        `daemon already running at ${status.endpoint} (pid ${status.pid ?? 'unknown'})`
      )
    }
    await serverForeground(rest)
    return
  }

  if (command === 'stop') {
    const before = await collectAcpServerStatus(rest)
    if (!before.running && before.pid === undefined) {
      process.stderr.write('acp: daemon is not running\n')
      return
    }

    const owner = await detectLaunchdOwner()
    if (owner !== null) {
      throw new CliServerError(
        `daemon is supervised by launchd (${owner.serviceTarget}); launchd will respawn it. ` +
          `To stop permanently: launchctl unload -w ~/Library/LaunchAgents/${owner.label}.plist`
      )
    }

    await stopServerProcess(rest, {
      timeoutMs: parseTimeoutMs(rest, 5_000),
      force: hasFlag(rest, '--force'),
      allowNotRunning: true,
    })
    process.stderr.write('acp: daemon stopped\n')
    return
  }

  if (command === 'restart') {
    const owner = await detectLaunchdOwner()
    if (owner !== null) {
      await restartLaunchd(owner, rest)
      process.stderr.write(`acp: launchd service restarted via ${owner.serviceTarget}\n`)
      return
    }

    const mode = resolveServerMode(rest, 'daemon')
    const timeoutMs = parseTimeoutMs(rest, 5_000)
    await stopServerProcess(rest, {
      timeoutMs: parseTimeoutMs(rest, 5_000),
      force: hasFlag(rest, '--force'),
      allowNotRunning: true,
    })
    if (mode === 'foreground') {
      await serverForeground(rest)
      return
    }
    await daemonizeAndWait(rest, timeoutMs)
    process.stderr.write('acp: daemon restarted\n')
    return
  }

  if (command === 'status') {
    const status = await collectAcpServerStatus(rest)
    if (hasFlag(rest, '--json')) {
      printJson(status)
    } else {
      printText(formatAcpServerStatus(status))
    }
    return
  }

  if (command === 'health') {
    const status = await collectAcpServerStatus(rest)
    if (!status.running) {
      throw new CliServerError(`ACP server is not responsive at ${status.endpoint}`)
    }
    printText('ok')
    return
  }

  throw new CliUsageError(`unknown server subcommand: ${command}`)
}
