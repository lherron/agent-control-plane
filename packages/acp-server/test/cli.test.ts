import { describe, expect, test } from 'bun:test'

import {
  bindAcpHostListeners,
  formatStartupConfig,
  isEnabledEnvFlag,
  renderHelp,
  resolveAttachmentBaseUrl,
  resolveBindHosts,
  resolveCliOptions,
} from '../src/server-config.js'

describe('acp-server cli helpers', () => {
  test('resolves defaults from environment', () => {
    const resolved = resolveCliOptions([], {
      WRKQ_DB_PATH: '/tmp/wrkq.db',
      WRKQ_ACTOR: 'wrkq-default',
    })

    expect(resolved.help).toBe(false)
    expect(resolved.options).toEqual({
      wrkqDbLocator: '/tmp/wrkq.db',
      interfaceDbPath: '/Users/lherron/praesidium/var/db/acp-interface.db',
      stateDbPath: '/Users/lherron/praesidium/var/db/acp-state.db',
      host: '127.0.0.1',
      port: 18470,
      actor: 'wrkq-default',
    })
  })

  test('flags override environment values', () => {
    const resolved = resolveCliOptions(
      [
        '--wrkq-db-path',
        '/tmp/override-wrkq.db',
        '--interface-db-path',
        '/tmp/interface.db',
        '--state-db-path',
        '/tmp/state.db',
        '--host',
        '127.0.0.1, 100.73.60.81',
        '--port',
        '19000',
        '--actor',
        'cli-actor',
      ],
      {
        WRKQ_DB_PATH: '/tmp/wrkq.db',
        ACP_INTERFACE_DB_PATH: '/tmp/env-interface.db',
        ACP_STATE_DB_PATH: '/tmp/env-state.db',
        ACP_HOST: '127.0.0.9',
        ACP_PORT: '18000',
        ACP_ACTOR: 'env-actor',
      }
    )

    expect(resolved.options).toEqual({
      wrkqDbLocator: '/tmp/override-wrkq.db',
      interfaceDbPath: '/tmp/interface.db',
      stateDbPath: '/tmp/state.db',
      host: '127.0.0.1,100.73.60.81',
      port: 19000,
      actor: 'cli-actor',
    })
  })

  describe('canonical wrkq locator configuration', () => {
    test('resolves the full precedence table, ignores blank candidates, and never selects WRKF_DB_PATH', () => {
      const cases: Array<{
        name: string
        args: string[]
        env: NodeJS.ProcessEnv
        expected: string
      }> = [
        {
          name: '--wrkq-db wins over every lower-precedence input',
          args: ['--wrkq-db', '/cli-locator.db'],
          env: {
            ACP_WRKQ_DB: '/acp-locator.db',
            WRKQ_DB: '/wrkq-locator.db',
            ACP_WRKQ_DB_PATH: '/acp-path.db',
            WRKQ_DB_PATH: '/wrkq-path.db',
          },
          expected: '/cli-locator.db',
        },
        {
          name: '--wrkq-db-path wins over locator and path environment inputs',
          args: ['--wrkq-db-path', '/cli-path.db'],
          env: {
            ACP_WRKQ_DB: '/acp-locator.db',
            WRKQ_DB: '/wrkq-locator.db',
            ACP_WRKQ_DB_PATH: '/acp-path.db',
            WRKQ_DB_PATH: '/wrkq-path.db',
          },
          expected: '/cli-path.db',
        },
        {
          name: 'ACP_WRKQ_DB wins over WRKQ_DB and path environment inputs',
          args: [],
          env: {
            ACP_WRKQ_DB: ' rpc://acp:7171 ',
            WRKQ_DB: 'rpc://wrkq:7171',
            ACP_WRKQ_DB_PATH: '/acp-path.db',
            WRKQ_DB_PATH: '/wrkq-path.db',
          },
          expected: 'rpc://acp:7171',
        },
        {
          name: 'WRKQ_DB wins over path environment inputs and divergent WRKF_DB_PATH',
          args: [],
          env: {
            WRKQ_DB: 'rpc://wrkq:7171',
            ACP_WRKQ_DB_PATH: '/acp-path.db',
            WRKQ_DB_PATH: '/wrkq-path.db',
            WRKF_DB_PATH: '/divergent-wrkf.db',
          },
          expected: 'rpc://wrkq:7171',
        },
        {
          name: 'ACP_WRKQ_DB_PATH wins over WRKQ_DB_PATH',
          args: [],
          env: { ACP_WRKQ_DB_PATH: '/acp-path.db', WRKQ_DB_PATH: '/wrkq-path.db' },
          expected: '/acp-path.db',
        },
        {
          name: 'WRKQ_DB_PATH is the final compatibility fallback',
          args: [],
          env: { WRKQ_DB_PATH: '/wrkq-path.db' },
          expected: '/wrkq-path.db',
        },
        {
          name: 'blank higher-precedence values are absent and fall through',
          args: ['--wrkq-db', ' ', '--wrkq-db-path', '\t'],
          env: {
            ACP_WRKQ_DB: ' ',
            WRKQ_DB: '\t',
            ACP_WRKQ_DB_PATH: '\n',
            WRKQ_DB_PATH: ' /fallback.db ',
          },
          expected: '/fallback.db',
        },
      ]

      for (const { name, args, env, expected } of cases) {
        expect(resolveCliOptions(args, env).options.wrkqDbLocator, name).toBe(expected)
      }

      expect(() =>
        resolveCliOptions(['--wrkq-db', ' ', '--wrkq-db-path', '\t'], {
          ACP_WRKQ_DB: ' ',
          WRKQ_DB: '\t',
          ACP_WRKQ_DB_PATH: '\n',
          WRKQ_DB_PATH: '',
        })
      ).toThrow('wrkq database locator is required')
    })

    test('permits equal local dual flags and rejects differing dual flags', () => {
      expect(
        resolveCliOptions(['--wrkq-db', '/same.db', '--wrkq-db-path', '/same.db'], {}).options
          .wrkqDbLocator
      ).toBe('/same.db')

      expect(() =>
        resolveCliOptions(['--wrkq-db', '/canonical.db', '--wrkq-db-path', '/legacy.db'], {})
      ).toThrow('conflict')
    })

    test('rejects rpc:// on every path-named compatibility input, even beside an equal canonical locator', () => {
      const cases: Array<{ name: string; args: string[]; env: NodeJS.ProcessEnv }> = [
        {
          name: '--wrkq-db-path',
          args: ['--wrkq-db', 'rpc://mini:7171', '--wrkq-db-path', 'rpc://mini:7171'],
          env: {},
        },
        {
          name: 'ACP_WRKQ_DB_PATH',
          args: ['--wrkq-db', 'rpc://mini:7171'],
          env: { ACP_WRKQ_DB_PATH: 'rpc://mini:7171' },
        },
        {
          name: 'WRKQ_DB_PATH',
          args: [],
          env: { WRKQ_DB: 'rpc://mini:7171', WRKQ_DB_PATH: 'rpc://mini:7171' },
        },
      ]

      for (const { name, args, env } of cases) {
        expect(() => resolveCliOptions(args, env), name).toThrow('path-only')
      }
    })
  })

  test('parses and validates comma-separated bind hosts', () => {
    expect(resolveBindHosts('127.0.0.1, 100.73.60.81')).toEqual(['127.0.0.1', '100.73.60.81'])
    expect(() =>
      resolveCliOptions([], { WRKQ_DB_PATH: '/tmp/wrkq.db', ACP_HOST: '0.0.0.0' })
    ).toThrow('must not bind 0.0.0.0')
    expect(() => resolveBindHosts('127.0.0.1,')).toThrow('non-empty hosts')
  })

  test('announces attachments at the first non-loopback bind so other nodes can fetch them', () => {
    expect(resolveAttachmentBaseUrl({ host: '127.0.0.1,100.73.60.81', port: 18470 })).toBe(
      'http://100.73.60.81:18470'
    )
    expect(resolveAttachmentBaseUrl({ host: '127.0.0.1', port: 18470 })).toBe(
      'http://127.0.0.1:18470'
    )
  })

  test('binds one listener per host and closes partial binds on failure', () => {
    const stopped: string[] = []
    const bound = bindAcpHostListeners(
      ['127.0.0.1', '100.73.60.81'],
      (host) => ({
        host,
        stop: () => {
          stopped.push(host)
        },
      }),
      18470
    )

    expect(bound.map((server) => server.host)).toEqual(['127.0.0.1', '100.73.60.81'])
    expect(stopped).toEqual([])

    const stoppedAfterFailure: string[] = []
    expect(() =>
      bindAcpHostListeners(
        ['127.0.0.1', '100.73.60.81'],
        (host) => {
          if (host === '100.73.60.81') {
            throw new Error('EADDRNOTAVAIL')
          }
          return {
            stop: () => {
              stoppedAfterFailure.push(host)
            },
          }
        },
        18470
      )
    ).toThrow('failed to bind ACP server listener on 100.73.60.81:18470: EADDRNOTAVAIL')
    expect(stoppedAfterFailure).toEqual(['127.0.0.1'])
  })

  test('startup log lists one endpoint per bind host, and --help documents the wrkq locator inputs but not WRKF_DB_PATH', () => {
    expect(
      formatStartupConfig({
        wrkqDbLocator: 'rpc://mini:7171',
        interfaceDbPath: '/tmp/interface.db',
        stateDbPath: '/tmp/state.db',
        host: '127.0.0.1,100.73.60.81',
        port: 18470,
        actor: 'acp-server',
      })
    ).toEqual({
      endpoints: ['http://127.0.0.1:18470', 'http://100.73.60.81:18470'],
      wrkqLocator: 'rpc://mini:7171',
      interfaceDb: '/tmp/interface.db',
      stateDb: '/tmp/state.db',
    })
    expect(renderHelp()).toContain('acp-server')
    expect(renderHelp()).toContain('--wrkq-db <locator>')
    expect(renderHelp()).toContain('--wrkq-db-path <path>')
    expect(renderHelp()).toContain('ACP_WRKQ_DB')
    expect(renderHelp()).toContain('WRKQ_DB')
    expect(renderHelp()).toContain('ACP_WRKQ_DB_PATH')
    expect(renderHelp()).toContain('WRKQ_DB_PATH')
    expect(renderHelp()).not.toContain('WRKF_DB_PATH')
    expect(renderHelp()).toContain('ACP_INTERFACE_DB_PATH')
    expect(renderHelp()).toContain('ACP_STATE_DB_PATH')
    expect(renderHelp()).toContain('Comma-separated bind host list')
  })

  test('treats 1 and true as enabled scheduler flags', () => {
    expect(isEnabledEnvFlag('1')).toBe(true)
    expect(isEnabledEnvFlag('true')).toBe(true)
    expect(isEnabledEnvFlag('TRUE')).toBe(true)
    expect(isEnabledEnvFlag('0')).toBe(false)
    expect(isEnabledEnvFlag(undefined)).toBe(false)
  })
})
