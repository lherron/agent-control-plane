import { expect, test } from 'bun:test'
import { resolveCliOptions } from '../src/cli.js'

test('port parsing retains numeric prefixes and the env zero value', () => {
  for (const [args, port, expected] of [
    [[], '0', 0],
    [[], '19001suffix', 19001],
    [[], 'invalid', 18470],
    [['--port', '19002suffix'], '19001', 19002],
  ] as const) {
    expect(resolveCliOptions(args, { WRKQ_DB: '/tmp/wrkq.db', ACP_PORT: port }).options.port).toBe(
      expected
    )
  }
  expect(() => resolveCliOptions(['--port', '0'], {})).toThrow('positive integer')
})

test('help bypasses a missing locator but retains input validation', () => {
  expect(resolveCliOptions(['--help'], {}).options.wrkqDbLocator).toBe('')
  expect(() => resolveCliOptions(['--help'], { ACP_HOST: '::' })).toThrow('must not bind')
})
