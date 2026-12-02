import { describe, expect, test } from 'bun:test'

import { type WrkqWebhookEvent, adaptWrkqWebhookEvent, parseWrkqWebhookEvent } from '../index.js'

function event(overrides: Partial<WrkqWebhookEvent> = {}): WrkqWebhookEvent {
  return {
    schema_version: 2,
    event_id: 'evt_1',
    event_seq: 1,
    event: 'created',
    occurred_at: '2026-06-07T00:00:00Z',
    origin: { actor: 'human:lance', via: 'cli' },
    ticket_id: 'T-00042',
    project_scope_id: 'agent-control-plane',
    transition: { from: null, to: 'idea' },
    container_path: 'agent-control-plane/inbox',
    labels: ['research'],
    kind: 'task',
    title: 'Investigate widget',
    slug: 'investigate-widget',
    ...overrides,
  }
}

describe('parseWrkqWebhookEvent', () => {
  test('rejects wrong schema_version', () => {
    const result = parseWrkqWebhookEvent({ ...event(), schema_version: 1 })
    expect(result).toEqual({
      ok: false,
      error: `unsupported schema_version: 1 (expected 2) for event ${event().event}`,
    })
  })

  test('rejects missing event_id / event_seq', () => {
    expect(parseWrkqWebhookEvent({ ...event(), event_id: '' })).toEqual({
      ok: false,
      error: 'event_id is required',
    })
    expect(parseWrkqWebhookEvent({ ...event(), event_seq: 'x' as unknown as number })).toEqual({
      ok: false,
      error: 'event_seq must be a finite number',
    })
  })

  test('rejects malformed recognized enrichment objects while accepting current changes maps', () => {
    // T-05316 red bar: optional renderer enrichments are fail-closed when present,
    // while existing wrkq `changes` maps with non-renderer keys stay compatible.
    expect(
      parseWrkqWebhookEvent(
        event({
          event: 'comment_added',
          comment: {
            id: 'comment-1',
            preview: 'looks fine',
          },
        })
      ).ok
    ).toBe(true)

    expect(
      parseWrkqWebhookEvent(
        event({
          event: 'comment_added',
          comment: {
            id: 123,
            preview: ['raw', 'body'],
          },
        })
      )
    ).toEqual({ ok: false, error: 'id must be a string when present' })

    expect(
      parseWrkqWebhookEvent(
        event({
          event: 'updated',
          changes: {
            title: { from: 'old title', to: 'new title' },
            project_uuid: { from: 'project-a', to: 'project-b' },
            workflow: { from: null, to: { instance_id: 'wf-1' } },
          },
        })
      ).ok
    ).toBe(true)
  })
})

describe('adaptWrkqWebhookEvent', () => {
  test('adapts wrkq v2 into the canonical model while preserving wrkq fields', () => {
    const adapted = adaptWrkqWebhookEvent(event())
    expect(adapted.source).toBe('wrkq')
    expect(adapted.canonical_event_id).toBe('wrkq:evt_1')
    expect(adapted.subject).toEqual({ type: 'task', id: 'T-00042' })
    expect(adapted.payload['ticket_id']).toBe('T-00042')
    expect(adapted.payload['project_scope_id']).toBe('agent-control-plane')
  })
})
