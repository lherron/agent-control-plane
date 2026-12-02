#!/usr/bin/env bun
import { writeLogLine } from 'acp-core'
import { startMobileGateway } from './serve-mobile-gateway.js'
import { startAcpServeBin } from './serve-runtime.js'
import { renderHelp, resolveCliOptions, resolveMobileGatewayOptions } from './server-config.js'

// Existing executable-module exports are retained for external compatibility.
// Package and internal consumers import each responsibility from its owner.
export {
  type AcpServerCliOptions,
  bindAcpHostListeners,
  formatStartupConfig,
  isEnabledEnvFlag,
  parseCliArgs,
  renderHelp,
  resolveAttachmentBaseUrl,
  resolveBindHosts,
  resolveCliOptions,
} from './server-config.js'
export {
  type ResolveLauncherDepsOptions,
  resolveLauncherDeps,
  resolveRealLauncherAgentRoot,
  resolveRealLauncherPlacement,
} from './launcher-deps.js'
export { startAcpServeBin } from './serve-runtime.js'

export async function main(args: readonly string[] = process.argv.slice(2)): Promise<number> {
  let runtime: { shutdown(): Promise<void>; startupConfig: Record<string, unknown> } | undefined

  try {
    const profile = process.env['ACP_SERVER_PROFILE'] ?? 'full'
    if (profile !== 'full' && profile !== 'mobile-gateway') {
      throw new Error('ACP_SERVER_PROFILE must be full or mobile-gateway')
    }
    const resolved =
      profile === 'mobile-gateway' ? resolveMobileGatewayOptions(args) : resolveCliOptions(args)
    if (resolved.help) {
      console.log(renderHelp())
      return 0
    }

    runtime =
      'profile' in resolved
        ? startMobileGateway(resolved.options)
        : await startAcpServeBin(resolved.options)
    writeLogLine({
      level: 'info',
      component: 'acp-server',
      event: 'server.listening',
      data: { pid: process.pid, ...runtime.startupConfig },
    })

    let shuttingDown = false
    const shutdown = async () => {
      if (shuttingDown) {
        return
      }

      shuttingDown = true
      if (runtime !== undefined) {
        await runtime.shutdown()
      }
      process.exit(0)
    }

    process.on('SIGINT', () => void shutdown())
    process.on('SIGTERM', () => void shutdown())
    return 0
  } catch (error) {
    if (runtime !== undefined) {
      await runtime.shutdown()
    }

    writeLogLine({
      level: 'error',
      component: 'acp-server',
      event: 'server.start_failed',
      err: error,
    })
    return 1
  }
}

if (import.meta.main) {
  const exitCode = await main()
  if (exitCode !== 0) {
    process.exit(exitCode)
  }
}
