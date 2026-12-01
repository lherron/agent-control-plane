import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveAcpServerPaths, resolveDiscordRetainTurnProgress } from '../src/server-runtime.js'
import { runCli } from './cli-test-helpers.js'

describe('acp server runtime', () => {
  const originalRuntimeDir = process.env.ACP_RUNTIME_DIR
  const originalHost = process.env.ACP_HOST
  const originalLogPath = process.env.ACP_LOG_PATH
  const originalPort = process.env.ACP_PORT
  let tempDir: string | undefined

  afterEach(() => {
    if (tempDir !== undefined) {
      rmSync(tempDir, { recursive: true, force: true })
      tempDir = undefined
    }
    if (originalRuntimeDir === undefined) {
      Reflect.deleteProperty(process.env, 'ACP_RUNTIME_DIR')
    } else {
      process.env.ACP_RUNTIME_DIR = originalRuntimeDir
    }
    if (originalPort === undefined) {
      Reflect.deleteProperty(process.env, 'ACP_PORT')
    } else {
      process.env.ACP_PORT = originalPort
    }
    if (originalHost === undefined) {
      Reflect.deleteProperty(process.env, 'ACP_HOST')
    } else {
      process.env.ACP_HOST = originalHost
    }
    if (originalLogPath === undefined) {
      Reflect.deleteProperty(process.env, 'ACP_LOG_PATH')
    } else {
      process.env.ACP_LOG_PATH = originalLogPath
    }
  })

  test('resolves ACP daemon paths from ACP_RUNTIME_DIR', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'acp-server-runtime-'))
    process.env.ACP_RUNTIME_DIR = tempDir
    process.env.ACP_LOG_PATH = join(tempDir, 'server.log')

    expect(resolveAcpServerPaths()).toEqual({
      runtimeRoot: tempDir,
      pidPath: join(tempDir, 'server.pid'),
      logPath: join(tempDir, 'server.log'),
    })
  })

  test('reports a down endpoint without requiring ACP_WRKQ_DB_PATH', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'acp-server-status-'))
    process.env.ACP_RUNTIME_DIR = tempDir
    process.env.ACP_PORT = '65534'

    const result = await runCli(['server', 'status'])
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('ACP Server Status')
    expect(result.stdout).toContain('running:     no')
    expect(result.stdout).toContain('http://127.0.0.1:65534')
  })

  test('status uses the first host from a comma-separated bind host list', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'acp-server-status-'))
    process.env.ACP_RUNTIME_DIR = tempDir
    process.env.ACP_HOST = '127.0.0.1,100.73.60.81'
    process.env.ACP_PORT = '65534'

    const result = await runCli(['server', 'status', '--json'])
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      running: false,
      endpoint: 'http://127.0.0.1:65534',
    })
  })

  test('retains Discord turn progress by default and accepts explicit off values', () => {
    expect(resolveDiscordRetainTurnProgress({})).toBe(true)
    expect(resolveDiscordRetainTurnProgress({ ACP_DISCORD_RETAIN_TURN_PROGRESS: '1' })).toBe(true)
    expect(resolveDiscordRetainTurnProgress({ ACP_DISCORD_RETAIN_TURN_PROGRESS: '0' })).toBe(false)
    expect(resolveDiscordRetainTurnProgress({ ACP_DISCORD_RETAIN_TURN_PROGRESS: 'false' })).toBe(
      false
    )
  })
})
