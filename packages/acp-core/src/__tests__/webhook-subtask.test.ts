import { describe, expect, test } from 'bun:test'

import { type WrkqWebhookEvent, parseWrkqWebhookEvent } from '../index.js'

// T-09903: fixture payloads per named-subtasks spec *Events → Webhook payload*
// (wrkq 5f22203). A subtask event's ticket_id/ticket_uuid is the subtask; the
// additive subtask_owner_id/subtask_owner_uuid name its owner. Ordinary task
// events omit both fields.
const OWNER_ID = 'T-12345'
const OWNER_UUID = '0199a000-0000-7000-8000-000000012345'
const SUBTASK_ID = 'T-12345.architecture-diagram'
const SUBTASK_UUID = '0199a000-0000-7000-8000-00000001234a'

function ownerEvent(overrides: Partial<WrkqWebhookEvent> = {}): WrkqWebhookEvent {
  return {
    schema_version: 2,
    event_id: 'evt_owner',
    event_seq: 10,
    event: 'comment_added',
    occurred_at: '2026-09-30T13:00:00Z',
    origin: { actor: 'human:lance', via: 'cli' },
    ticket_id: OWNER_ID,
    ticket_uuid: OWNER_UUID,
    project_scope_id: 'demo',
    container_path: 'demo/inbox',
    labels: ['design'],
    kind: 'task',
    title: 'Owner brief',
    slug: 'owner-brief',
    state: 'open',
    comment: { id: 'C-1', author: 'human:lance', preview: 'owner comment' },
    ...overrides,
  }
}

function subtaskEvent(overrides: Partial<WrkqWebhookEvent> = {}): WrkqWebhookEvent {
  return {
    ...ownerEvent(),
    event_id: 'evt_subtask',
    event_seq: 11,
    ticket_id: SUBTASK_ID,
    ticket_uuid: SUBTASK_UUID,
    subtask_owner_id: OWNER_ID,
    subtask_owner_uuid: OWNER_UUID,
    labels: ['diagram'],
    title: 'Architecture diagram',
    slug: 'architecture-diagram',
    comment: { id: 'C-2', author: 'human:lance', preview: 'subtask comment' },
    ...overrides,
  }
}

describe('parseWrkqWebhookEvent: subtask owner fields', () => {
  test('parses subtask_owner_id/subtask_owner_uuid as typed fields', () => {
    const parsed = parseWrkqWebhookEvent(subtaskEvent())
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.event.subtask_owner_id).toBe(OWNER_ID)
      expect(parsed.event.subtask_owner_uuid).toBe(OWNER_UUID)
    }
  })

  test('ordinary task events without owner fields still parse', () => {
    const parsed = parseWrkqWebhookEvent(ownerEvent())
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.event.subtask_owner_id).toBeUndefined()
    }
  })

  test('malformed owner fields are rejected fail-closed', () => {
    expect(parseWrkqWebhookEvent({ ...subtaskEvent(), subtask_owner_id: 12345 })).toEqual({
      ok: false,
      error: 'subtask_owner_id must be a string when present',
    })
    expect(parseWrkqWebhookEvent({ ...subtaskEvent(), subtask_owner_uuid: '' })).toEqual({
      ok: false,
      error: 'subtask_owner_uuid must be non-empty when present',
    })
    expect(parseWrkqWebhookEvent({ ...subtaskEvent(), subtask_owner_id: ' ' })).toEqual({
      ok: false,
      error: 'subtask_owner_id must be non-empty when present',
    })
  })
})
