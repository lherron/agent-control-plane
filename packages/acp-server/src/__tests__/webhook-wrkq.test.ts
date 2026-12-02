import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { call, jsonRequest, makeDeps } from '../../test/fixtures/wrkq-webhook-http.js'

describe('POST /v1/webhooks/wrkq', () => {
  const payload = {
    schema_version: 2,
    event_id: 'evt_7',
    event_seq: 7,
    event: 'created',
    occurred_at: '2026-06-07T00:00:00Z',
    origin: { actor: 'human:lance' },
    ticket_id: 'T-1',
    project_scope_id: 'acp',
    transition: { from: null, to: 'idea' },
  }

  test('unsupported schema_version → 400', async () => {
    const { deps } = makeDeps()
    const res = await call(
      jsonRequest('POST', '/v1/webhooks/wrkq', { ...payload, schema_version: 1 }),
      deps
    )
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatchObject({
      code: 'malformed_request',
      message: expect.stringContaining('unsupported schema_version'),
      details: { field: 'webhook' },
    })
  })

  // T-12175: wrkq delivers envelope.* and promise.* to a bare (un-narrowed)
  // subscription in their own typed shapes with no schema_version. These are
  // real bodies captured from mini wrkqd. They are not v2 task events: the
  // route stays fail-closed, writes nothing, and names the event so the log
  // says which family arrived (the fix is narrowing the subscription).
  test.each([
    ['envelope-created.json', 'envelope.created'],
    ['promise-created.json', 'promise.created'],
  ])('real wrkq %s body → 400 naming the event, no lifecycle system event', async (file, event) => {
    const body = JSON.parse(
      readFileSync(new URL(`../../test/fixtures/wrkq-webhook/${file}`, import.meta.url), 'utf8')
    )
    expect(body.schema_version).toBeUndefined()
    const { adminStore, deps } = makeDeps()
    const res = await call(jsonRequest('POST', '/v1/webhooks/wrkq', body), deps)
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatchObject({
      code: 'malformed_request',
      message: `unsupported schema_version: undefined (expected 2) for event ${event}`,
    })
    expect(adminStore.systemEvents.list()).toHaveLength(0)
  })

  // T-05270: recognized event appends exactly one lifecycle system event.
  test('recognized event and replay append one wrkq.* system event', async () => {
    const { adminStore, deps } = makeDeps()
    const res = await call(jsonRequest('POST', '/v1/webhooks/wrkq', payload), deps)
    expect(res.status).toBe(204)
    const duplicate = await call(jsonRequest('POST', '/v1/webhooks/wrkq', payload), deps)
    expect(duplicate.status).toBe(204)
    const rows = adminStore.systemEvents.list({ kind: 'wrkq.created' })
    expect(rows).toHaveLength(1)
    expect((rows[0]?.payload as Record<string, unknown>)['canonicalEventId']).toBe('wrkq:evt_7')
  })

  test('unknown event name → 204, no lifecycle system event', async () => {
    const { adminStore, deps } = makeDeps()
    const res = await call(
      jsonRequest('POST', '/v1/webhooks/wrkq', {
        ...payload,
        event: 'snoozed',
        event_id: 'evt_unknown',
      }),
      deps
    )
    expect(res.status).toBe(204)
    expect(adminStore.systemEvents.list()).toHaveLength(0)
  })
})
