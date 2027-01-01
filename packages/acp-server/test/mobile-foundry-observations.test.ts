import { expect, test } from 'bun:test'
import type { ResolvedAcpServerDeps } from '../src/deps.js'
import { Foundry, FoundryRefusal } from '../src/fitkit/foundry.js'
import { authorizeMobileRequest } from '../src/mobile-auth/gate.js'
import { createMobileAuthStore } from '../src/mobile-auth/store.js'
import { buildExactRouteHandlers, exactRouteKey } from '../src/routing/exact-routes.js'

const pathname = '/v1/mobile/foundry/observations'
test('only Foundry UI can GET observations, including on loopback', () => {
  const store = createMobileAuthStore()
  const check = (address: string, scope?: string, method = 'GET') => {
    const token = store.redeemPairingCode(store.mintPairingCode(scope).code, 'test', scope)?.token
    return authorizeMobileRequest({
      pathname,
      method,
      peer: { address },
      store,
      authorization: `Bearer ${token}`,
    }).kind
  }
  for (const address of ['127.0.0.1', '100.64.0.1']) {
    expect(check(address, 'api:foundry-ui')).toBe('allow')
    expect(check(address, 'api:foundry-ui', 'POST')).toBe('scope_denied')
    expect(check(address, 'api:vox')).toBe('scope_denied')
    expect(check(address)).toBe('scope_denied')
  }
})

const source = { path: 'src/a.ts', line: 1, symbol: null, extractor: 'ts', verified: false }
const provenance = { source, origin: 'discovered' }
const snapshot = {
  schema_version: 1,
  project: 'a',
  seen_head: 'a'.repeat(40),
  observed_at: '2026-12-30T11:00:00Z',
  coverage: {
    status: 'partial',
    enabled_observers: ['ts'],
    discovered_observers: ['ts'],
    extractors: [
      {
        name: 'ts',
        origin: 'discovered',
        status: 'ok',
        error: null,
        counts: { entities: 1, edges: 1, states: 1, transitions: 1, facts: 1 },
      },
    ],
  },
  entities: [
    {
      ...provenance,
      id: 'a',
      kind: 'module',
      name: 'A',
      value: null,
      edges: [{ relation: 'uses', target_id: 'b', target_label: 'B' }],
    },
  ],
  states: [{ ...provenance, id: 'm:on', machine: 'm', name: 'on', summary: null }],
  transitions: [
    {
      ...provenance,
      id: 'm:on->on:tick',
      machine: 'm',
      trigger: 'tick',
      from: 'on',
      to: 'on',
      guard: null,
      effect: 'emit',
    },
  ],
  facts: [{ ...provenance, id: 'n', group: 'size', label: 'Count', value: '1', unit: null }],
}
function setup(...projects: object[]) {
  let calls = 0
  const foundry = new Foundry(async () => {
    calls++
    if (projects.length === 0) throw new FoundryRefusal('private')
    return JSON.stringify({ kind: 'success', result: { projects } })
  })
  const deps = { foundry } as ResolvedAcpServerDeps
  const get = buildExactRouteHandlers(deps)[exactRouteKey('GET', pathname)]!
  const read = async (query = '') => {
    const url = new URL(pathname + query, 'http://localhost')
    return get({ url, request: new Request(url), deps, params: {} })
  }
  return { read, calls: () => calls }
}
const extraFields = JSON.parse(
  JSON.stringify(snapshot, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v) ? { ...v, privateField: 'omit' } : v
  )
)
const readable = { project: 'a', snapshot: extraFields }
const refused = { project: 'b', error: { code: 'unsupported', message: 'private' } }
test('projects only named fields and isolates a project that cannot answer', async () => {
  const response = await setup(readable, refused).read()
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toEqual({
    version: 1,
    generatedAt: expect.stringMatching(/Z$/),
    projects: [
      snapshot,
      {
        schema_version: 1,
        project: 'b',
        seen_head: null,
        observed_at: null,
        coverage: {
          status: 'unavailable',
          enabled_observers: [],
          discovered_observers: [],
          extractors: [],
        },
        entities: [],
        states: [],
        transitions: [],
        facts: [],
      },
    ],
  })
})
test('selects one project from one call and rejects unknown projects', async () => {
  const { read, calls } = setup(readable, refused)
  expect(await (await read('?project=a')).json()).toMatchObject({ projects: [snapshot] })
  expect((await read('?project=missing')).status).toBe(404)
  expect(calls()).toBe(1)
})
test('invalid nested fields or mismatched identity degrade only that snapshot', async () => {
  for (const invalid of [
    { project: 'wrong' },
    { facts: [{ ...snapshot.facts[0], source: { ...source, verified: 1 } }] },
  ]) {
    const { read } = setup({ project: 'a', snapshot: { ...snapshot, ...invalid } })
    expect(await (await read('?project=a')).json()).toMatchObject({
      projects: [{ project: 'a', coverage: { status: 'unavailable' }, facts: [] }],
    })
  }
})
test('returns 503 without owner details when Foundry cannot be reached', async () => {
  const response = await setup().read()
  expect(response.status).toBe(503)
  expect(await response.json()).toEqual({
    ok: false,
    code: 'observations_unavailable',
    message: expect.any(String),
  })
})
