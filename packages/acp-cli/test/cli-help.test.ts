import { describe, expect, test } from 'bun:test'

import { runCli } from './cli-test-helpers.js'

describe('acp CLI help', () => {
  test('top-level --help prints usage and lists every command family', async () => {
    const result = await runCli(['--help'])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toMatch(/usage:\s+acp/i)
    expect(result.stdout).toContain('admin')
    expect(result.stdout).toContain('runtime')
    expect(result.stdout).toContain('session')
    expect(result.stdout).toContain('send')
    expect(result.stdout).toContain('tail')
    expect(result.stdout).toContain('render')
    expect(result.stdout).toContain('delivery')
  })

  test('server help uses the full runtime help for both command forms', async () => {
    for (const args of [
      ['server', '--help'],
      ['server', 'serve', '--help'],
    ]) {
      const result = await runCli(args)

      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain('acp server serve [options]')
      expect(result.stdout).toContain('Environment:')
      expect(result.stdout).toContain('ACP_ACCESS_LOG_PATH')
      // Combined HTTP plus Discord process surface (folded from server-runtime.test.ts).
      expect(result.stdout).toContain('--no-discord')
      expect(result.stdout).toContain('Comma-separated bind host list')
      expect(result.stdout).toContain('ACP_DISCORD_RETAIN_TURN_PROGRESS=0')
      expect(result.stdout).toContain('bootout/bootstrap')
    }
  })
})
