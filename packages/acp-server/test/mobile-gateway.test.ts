import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const peerLocal = { address: '127.0.0.1', family: 'IPv4', port: 12345 }
const peerRemote = { address: '100.96.0.10', family: 'IPv4', port: 12345 }
const publicUrl = 'http://100.112.230.29:18470'

const authPath = process.env['ACP_MOBILE_GATEWAY_TEST_AUTH_PATH']
if (authPath === undefined) {
  test('gateway allowlist, scoped pairing and relay attribution', async () => {
    const upstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        return Response.json({
          path: new URL(request.url).pathname,
          id: request.headers.get('x-praesidium-mobile-device'),
          tag: request.headers.get('x-praesidium-mobile-device-tag'),
        })
      },
    })
    const dir = mkdtempSync(join(tmpdir(), 'acp-mobile-gateway-'))
    try {
      // Isolate the upstream override from the process-wide API registry used by other tests.
      const child = Bun.spawn({
        cmd: [process.execPath, '--no-env-file', 'test', import.meta.path],
        env: {
          ...process.env,
          ACP_SIGNAL_DIAL_URL: upstream.url.origin,
          ACP_MOBILE_GATEWAY_TEST_AUTH_PATH: join(dir, 'mobile-auth.json'),
        },
        stderr: 'pipe',
        stdout: 'ignore',
      })
      const [exitCode, stderr] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ])
      expect(exitCode, stderr).toBe(0)
    } finally {
      upstream.stop(true)
      rmSync(dir, { recursive: true, force: true })
    }
  })
} else {
  test('drive the gateway with the isolated upstream', async () => {
    const { createMobileGatewayRouter } = await import('../src/serve-mobile-gateway.js')
    const { createMobileAuthStore } = await import('../src/mobile-auth/store.js')
    const router = createMobileGatewayRouter(
      createMobileAuthStore({ path: authPath, defaultEnforce: true }),
      publicUrl
    )
    type CallOptions = {
      body?: Record<string, unknown>
      token?: string
      local?: boolean
      method?: string
      headers?: Record<string, string>
    }
    const call = (path: string, { body, token, local, method, headers = {} }: CallOptions = {}) =>
      router.handler(
        new Request(publicUrl + path, {
          method: method ?? (body === undefined ? 'GET' : 'POST'),
          headers: {
            ...headers,
            ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        { peer: local ? peerLocal : peerRemote }
      )
    const json = async (path: string, options?: CallOptions) => (await call(path, options)).json()

    expect(await json('/v1/mobile/health')).toMatchObject({
      ok: true,
      hrc: { ok: false },
      capabilities: { pairing: true, sessions: false },
    })
    expect(await json('/v1/mobile/pairing', { headers: { host: 'spoof.test' } })).toMatchObject({
      baseURL: publicUrl,
      capabilities: {
        sessions: false,
        timeline: false,
        dashboard: false,
        diagnostics: false,
        input: false,
        interrupt: false,
      },
    })
    const mintPath = '/v1/mobile/auth/pairing-code'
    expect((await call(mintPath, { local: true, body: { tag: 42 } })).status).toBe(400)
    const mint = await json(mintPath, {
      local: true,
      body: { scope: 'api:signal-dial', tag: 'family:phone' },
    })
    expect(Object.keys(mint).sort()).toEqual(['code', 'expiresAt', 'ok'])
    const paired = await json('/v1/mobile/pair', { body: { pairingCode: mint.code, tag: 'spoof' } })
    expect(paired.baseURL).toBe(publicUrl)
    expect(paired.tag).toBeUndefined()
    expect((await call('/v1/mobile/pair', { body: { pairingCode: mint.code } })).status).toBe(401)
    expect((await call('/v1/mobile/pair', { body: {} })).status).toBe(401)
    expect(await json('/v1/mobile/auth/devices', { local: true })).toMatchObject({
      devices: [{ deviceId: paired.deviceId, tag: 'family:phone' }],
    })
    const reopened = createMobileAuthStore({ path: authPath })
    expect(reopened.verifyToken(paired.token).tag).toBe('family:phone')

    const relay = '/v1/mobile/apis/signal-dial/v1/health'
    expect((await call(relay)).status).toBe(401)
    const spoofed = {
      'X-Praesidium-Mobile-Device': 'spoofed-id',
      'X-Praesidium-Mobile-Device-Tag': 'spoofed-tag',
    }
    expect(await json(relay, { token: paired.token, headers: spoofed })).toEqual({
      path: '/api/dial/v1/health',
      id: paired.deviceId,
      tag: 'family:phone',
    })
    expect(await json(relay, { local: true, headers: spoofed })).toEqual({
      path: '/api/dial/v1/health',
      id: 'loopback',
      tag: null,
    })
    expect((await call(relay, { token: paired.token, method: 'PUT' })).status).toBe(200)
    const escapePath = '/v1/mobile/apis/signal-dial/..%2F..%2Fadmin'
    expect((await call(escapePath, { token: paired.token })).status).toBe(400)
    for (const path of [
      '/v1/sessions',
      '/v1/c2/threads',
      '/v1/mobile/history',
      '/v1/mobile/c2/threads',
      '/v2/mobile/sessions',
      '/v1/mobile/jobhunt/leads/123',
      '/v1/mobile/plugins/demo/pages/home',
      '/v1/mobile/apis/unconfigured/v1/health',
      '/v1/mobile/apis/signal-dial/',
      '/v1/cap/rpc',
      '/v1/mobile/session-generations',
    ]) {
      expect((await call(path, { token: paired.token })).status).toBe(404)
    }
    expect((await call(relay, { method: 'OPTIONS' })).status).toBe(404)
    expect((await call(mintPath, { body: {}, token: paired.token })).status).toBe(403)
    const full = await json(mintPath, { local: true, body: {} })
    const unscoped = await json('/v1/mobile/pair', { body: { pairingCode: full.code } })
    expect((await call(mintPath, { body: {}, token: unscoped.token })).status).toBe(404)
    expect(
      (await call('/v1/mobile/auth/enforce', { local: true, body: { enforce: true } })).status
    ).toBe(200)
    expect(
      (
        await call('/v1/mobile/auth/devices/revoke', {
          local: true,
          body: { deviceId: paired.deviceId },
        })
      ).status
    ).toBe(200)
    expect((await call(relay, { token: paired.token })).status).toBe(401)
    const opaqueTag = ' café %\n'
    const opaque = await json(mintPath, { local: true, body: { tag: opaqueTag } })
    const { token } = await json('/v1/mobile/pair', { body: { pairingCode: opaque.code } })
    expect(decodeURIComponent((await json(relay, { token })).tag)).toBe(opaqueTag)
  })
}
