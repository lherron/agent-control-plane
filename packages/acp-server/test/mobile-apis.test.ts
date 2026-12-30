import { expect, test } from 'bun:test'

import { createMobileAuthStore } from '../src/mobile-auth/store.js'

import { withWiredServer } from './fixtures/wired-server.js'

const loopback = { address: '127.0.0.1', family: 'IPv4', port: 12345 }
const tailnet = { address: '100.96.0.10', family: 'IPv4', port: 12345 }
const relay = '/v1/mobile/apis/signal-dial/v1/health'

if (process.env['ACP_RELAY_TEST_CHILD'] === undefined) {
  test('relay attribution, scope and path limits', async () => {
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
    try {
      // The API registry reads its upstream override once, at import, so it needs its own process.
      const child = Bun.spawn({
        cmd: [process.execPath, '--no-env-file', 'test', import.meta.path],
        env: {
          ...process.env,
          ACP_SIGNAL_DIAL_URL: upstream.url.origin,
          ACP_RELAY_TEST_CHILD: '1',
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
    }
  })
} else {
  test('drive the relay with the isolated upstream', async () => {
    const store = createMobileAuthStore()
    const pair = (scope?: string, tag?: string) => {
      const redeemed = store.redeemPairingCode(store.mintPairingCode(scope, tag).code)
      if (redeemed === undefined) throw new Error('fixture pairing failed')
      return {
        id: redeemed.device.deviceId,
        headers: { authorization: `Bearer ${redeemed.token}` },
      }
    }
    const phone = pair('api:signal-dial', 'family:phone')
    store.setEnforce(true)

    await withWiredServer(
      async ({ request, json }) => {
        const get = (path: string, headers = {}, peer = tailnet) =>
          request({ method: 'GET', path, headers, peer })

        // A device header sent by the client never reaches the upstream.
        const spoofed = {
          'X-Praesidium-Mobile-Device': 'spoofed-id',
          'X-Praesidium-Mobile-Device-Tag': 'spoofed-tag',
        }
        expect(await json(await get(relay, { ...phone.headers, ...spoofed }))).toEqual({
          path: '/api/dial/v1/health',
          id: phone.id,
          tag: 'family:phone',
        })
        expect(await json(await get(relay, spoofed, loopback))).toEqual({
          path: '/api/dial/v1/health',
          id: 'loopback',
          tag: null,
        })
        const put = { method: 'PUT', path: relay, headers: phone.headers, peer: tailnet }
        expect((await request(put)).status).toBe(200)

        const opaqueTag = ' café %\n'
        const { tag } = await json<{ tag: string }>(
          await get(relay, pair(undefined, opaqueTag).headers)
        )
        expect(decodeURIComponent(tag)).toBe(opaqueTag)

        const escapePath = '/v1/mobile/apis/signal-dial/..%2F..%2Fadmin'
        expect((await get(escapePath, phone.headers)).status).toBe(400)
        for (const path of ['/v1/mobile/history', '/v1/mobile/apis/unconfigured/v1/health'])
          expect((await get(path, phone.headers)).status).toBe(403)

        expect((await get(relay)).status).toBe(401)
        store.revokeDevice(phone.id)
        expect((await get(relay, phone.headers)).status).toBe(401)
      },
      { mobileAuthStore: store }
    )
  })
}
