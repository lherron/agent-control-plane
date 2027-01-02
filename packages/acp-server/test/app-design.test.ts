import { expect, test } from 'bun:test'
import { authorizeMobileRequest } from '../src/mobile-auth/gate.js'
import { createMobileAuthStore } from '../src/mobile-auth/store.js'
import { buildParamRoutes, matchParamRoute } from '../src/routing/param-routes.js'

const root = '/v1/mobile/app-design/runewright'
const routes = buildParamRoutes()
for (const [method, path] of [
  ['POST', 'open'],
  ['GET', 'comments'],
  ['POST', 'comments'],
  ['PATCH', 'comments/T-12345.vox-abc'],
] as const) {
  test(`Vox alone can use ${method} ${path}, even on loopback`, () => {
    const store = createMobileAuthStore()
    const token = (scope?: string) => {
      const { code } = store.mintPairingCode(scope)
      return `Bearer ${store.redeemPairingCode(code, 'test', scope)?.token}`
    }
    const url = `${root}/${path}`
    expect(matchParamRoute(routes, method, url)).toBeDefined()
    for (const address of ['127.0.0.1', '100.64.0.1']) {
      const check = (authorization?: string, pathname = url) =>
        authorizeMobileRequest({ method, pathname, peer: { address }, authorization, store }).kind
      expect(check()).toBe('unauthorized')
      expect(check(token())).toBe('scope_denied')
      expect(check(token('api:foundry-ui'))).toBe('scope_denied')
      const vox = token('api:vox')
      expect(check(vox)).toBe('allow')
      expect(check(vox, url.replace('runewright', 'other'))).toBe('scope_denied')
      expect(check(vox, '/v1/mobile/sessions')).toBe('scope_denied')
    }
  })
}
test('message routes remain absent', () => {
  for (const method of ['GET', 'POST'])
    expect(matchParamRoute(routes, method, `${root}/messages`)).toBeUndefined()
})

test('design context preserves a long quotation but bounds the agent line', async () => {
  const { parseDesignComment } = await import('../src/c2/design-comments.js')
  const quote = `a\nb${'😀'.repeat(1997)}`
  const body = {
    page: 'gear',
    pageTitle: 'Gear',
    heading: 'Decided',
    quote,
    requestId: 'one',
    target: 'target',
    appVersion: '1',
    build: '2',
    text: 'words',
  }
  const result = parseDesignComment(body)
  expect(result.context.quote).toBe(quote)
  expect(result.description).toBe(`words\n\n— Vox · Gear › Decided · "a b${'😀'.repeat(116)}…"`)
  for (const change of [
    { page: '' },
    { quote: `${quote}a` },
    { section: 'a\nb' },
    { text: 'é'.repeat(8193) },
    { heading: 'x'.repeat(121) },
  ]) {
    expect(() => parseDesignComment({ ...body, ...change })).toThrow()
  }
})

test('Vox session methods are exact for HTTP and WebSocket handshakes', () => {
  const allowed = [
    'GET /v2/mobile/sessions',
    'GET /v2/mobile/dashboard',
    'GET /v1/mobile/history',
    'GET /v1/mobile/session-generations',
    'GET /v1/mobile/sessions/h/timeline',
    'POST /v1/mobile/sessions/h/input',
    'GET /v1/mobile/sessions/h/inputs',
    'GET /v1/mobile/sessions/h/inputs/id',
    'POST /v1/mobile/sessions/h/uploads',
    'GET /v1/mobile/sessions/h/uploads/id',
    'GET /v1/mobile/sessions/h/images/12',
    'GET /v1/mobile/sessions/h/files/12/0',
    'POST /v1/mobile/sessions/h/interrupt',
    'POST /v2/mobile/sessions/h/restart',
    'GET /v2/mobile/sessions/h/revival',
    'POST /v2/mobile/sessions/h/revival',
    'GET /v2/mobile/sessions/h/revival/requests/id',
  ]
  const denied = [
    'POST /v1/mobile/sessions',
    'POST /v2/mobile/sessions',
    'GET /v1/mobile/sessions/h/attach-info',
    'GET /v1/mobile/sessions/h/diagnostics',
    'POST /v1/mobile/sessions/h/restart',
    'POST /v2/mobile/sessions/h/resume',
    'GET /v2/mobile/sessions/h/resume/requests/id',
    'POST /v1/mobile/sessions/h/read-aloud',
    'GET /v1/mobile/sessions/h/read-aloud',
    'GET /v1/mobile/c2/threads',
    'GET /v1/mobile/c2/cards',
    'GET /v1/mobile/c2/v2/snapshot',
    'GET /v1/mobile/jobhunt/summary',
    'GET /v1/mobile/plugins',
    'POST /v1/mobile/messages/dm',
    'GET /v1/mobile/dm/targets',
    'GET /v1/mobile/auth/devices',
    'POST /v1/mobile/auth/devices/revoke',
    'POST /v1/mobile/auth/enforce',
    'POST /v1/mobile/auth/pairing-code',
    'GET /v1/mobile/foundry/jobs',
    'GET /v1/mobile/api/signal-dial',
    'GET /v1/mobile/sessions/h/timeline/more',
    'GET /v1/mobile/sessions/h/input',
    'POST /v1/mobile/history',
    'GET /v1/mobile/sessions//inputs',
    'GET /v1/mobile/dashboard',
  ]
  const store = createMobileAuthStore()
  const mint = (scope?: string) =>
    store.redeemPairingCode(store.mintPairingCode(scope).code, 'test', scope)?.token
  const vox = mint('api:vox')
  const full = mint()
  const foundry = mint('api:foundry-ui')
  const signal = mint('api:signal-dial')
  for (const address of ['127.0.0.1', '100.64.0.1']) {
    const check = (pair: string, token?: string) => {
      const [method, pathname] = pair.split(' ')
      return authorizeMobileRequest({
        method: method!,
        pathname: pathname!,
        peer: { address },
        authorization: token ? `Bearer ${token}` : undefined,
        store,
      }).kind
    }
    for (const pair of allowed) {
      expect(check(pair, vox)).toBe('allow')
      expect(check(pair, full)).toBe('allow')
      expect(check(pair, foundry)).toBe('scope_denied')
    }
    for (const pair of denied) expect(check(pair, vox)).toBe('scope_denied')
    expect(check('GET /v2/mobile/sessions', signal)).toBe(
      address === '127.0.0.1' ? 'allow' : 'scope_denied'
    )
    expect(check('POST /v1/mobile/app-design/runewright/open', signal)).toBe('scope_denied')
    expect(check('GET /v2/mobile/sessions')).toBe('allow')
  }
})
