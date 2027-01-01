import { describe, expect, test } from 'bun:test'

import type { TaskEventRow } from '../kernel-stream.js'
import { type WorkCardTask, buildWorkCard } from '../work-activity.js'

const TASK: WorkCardTask = {
  id: 'T-05270',
  slug: 'discord-cards',
  title: 'Improve Discord cards\nwith compact details',
  path: 'agent-control-plane/inbox/discord-cards',
  labels: [],
}
const STAMPS = { campaign_uuid: null, container_uuid: 'c' }

function row(kind: string, payload: Record<string, unknown> = {}): TaskEventRow {
  return {
    eventId: 7,
    kind,
    taskId: 'T-05270',
    principalRef: 'agent:cody',
    timestamp: '2026-06-28T09:59:00Z',
    payload: { ...STAMPS, ...payload },
  }
}

type Embed = { title: string; description: string; color: number; footer: { text: string } } & {
  fields?: { name: string; value: string }[]
}
function build(event: TaskEventRow, task: WorkCardTask | undefined = TASK) {
  const card = buildWorkCard(event, task)
  const embed = card?.embeds?.[0] as Embed
  const fields = Object.fromEntries((embed?.fields ?? []).map(({ name, value }) => [name, value]))
  return { card, embed, fields }
}

describe('buildWorkCard', () => {
  test('a state change shows the arrow, the state colour and the task', () => {
    const { card, embed, fields } = build(
      row('task.updated', { state: 'in_progress', state_from: 'open', priority: 2 }),
      { ...TASK, labels: ['a', 'b', 'c', 'd', 'e', 'f'] }
    )
    expect(card?.username).toBe('cody · wrkq')
    expect(embed.title).toBe('◆ open → in_progress · T-05270 discord-cards')
    expect(embed.color).toBe(0xe0a23c)
    expect(embed.description).toBe('-# by cody')
    expect(embed.footer.text).toBe('event wrkq:evt_7')
    expect(fields).toEqual({
      Task: 'Improve Discord cards with compact details',
      Path: 'agent-control-plane/inbox',
      Changed: 'priority, state',
      Labels: 'a, b, c, d, e, +1',
      Taskboard:
        '[Open task](http://max3.tail53cc3b.ts.net:18450/inbox-hub/agent-control-plane/T-05270)',
      Terminal: '[Focus](http://max3.tail53cc3b.ts.net:18450/focus/T-05270)',
    })
  })

  test.each([
    ['task.created', { title: 't', slug: 's' }, '✦ created', 'slug, title'],
    ['task.copied', { source_uuid: 'u' }, '✦ created', 'source_uuid'],
    ['task.updated', { title: 't' }, '◆ updated', 'title'],
    [
      'task.restored',
      { target_state: 'open', state_from: 'archived', changed: ['state', 'archived_at'] },
      '◆ archived → open',
      'archived_at, state',
    ],
    ['task.moved', { old_slug: 'a', slug: 'b' }, '⇄ moved', 'container_path, project_uuid, slug'],
    ['task.archived', { slug: 's' }, '▽ archived', 'archived_at, state'],
    ['comment.created', { comment_id: 'C-1' }, '❝ comment', undefined],
  ])('%s', (kind, payload, title, changed) => {
    const { embed, fields } = build(row(kind, payload))
    expect(embed.title).toBe(`${title} · T-05270 discord-cards`)
    expect(fields['Changed']).toBe(changed as string)
  })

  test('a purged task is described by its own row; a purged subtask has no card', () => {
    const payload = { id: 'T-9', slug: 'gone', title: 'Gone', container_path: 'wrkq/inbox' }
    const purged = { ...row('task.purged', payload), taskId: undefined }
    const card = buildWorkCard(purged, undefined)
    expect((card?.embeds?.[0] as Embed).title).toBe('⌫ purged · T-9 gone')
    const cascade = { ...purged, payload: { ...payload, cascadeRootTaskUuid: 'u' } }
    expect(buildWorkCard(cascade, undefined)).toBeUndefined()
  })

  test('a workflow step makes one workflow card and no update card', () => {
    const meta = JSON.stringify({ workflow: { template: { id: 'standup', version: '3' } } })
    const step = { event_id: 'wfe_1', instance_id: 'wfi_1', to: { status: 'open', phase: 'new' } }
    const attached = build(
      row('task.updated', { meta, workflow_event: { ...step, type: 'workflow.attached' } })
    )
    expect(attached.card?.username).toBe('system · wrkf')
    expect(attached.embed.title).toBe('⚙ workflow attached · T-05270 discord-cards [standup@3]')
    expect(attached.embed.footer.text).toBe('event wrkq:wfe_1')
    expect(attached.fields).toMatchObject({ Workflow: 'wfi_1', Template: 'standup@3' })

    const moved = {
      ...step,
      type: 'workflow.transitioned',
      transition: 'abandon',
      outcome: 'abandoned',
      from: { status: 'open', phase: 'new' },
      to: { status: 'completed' },
    }
    const transitioned = build(row('task.updated', { meta, workflow_event: moved }))
    expect(transitioned.embed.title).toBe(
      '⟶ open:new → completed · T-05270 discord-cards (abandoned)'
    )
    expect(transitioned.embed.color).toBe(0x3ba55d)
    const suspended = { ...step, type: 'workflow.suspended' }
    expect(build(row('task.updated', { workflow_event: suspended })).card).toBeUndefined()
  })

  test("a workflow refresh has no card; a person's meta edit has one", () => {
    const refresh = row('task.updated', { meta: '{}', workflow_refresh: true })
    expect(buildWorkCard(refresh, TASK)).toBeUndefined()
    expect(build(row('task.updated', { meta: '{}' })).fields['Changed']).toBe('meta')
  })

  test('a comment on a container has no card', () => {
    const event = { ...row('comment.created'), taskId: undefined }
    expect(buildWorkCard(event, undefined)).toBeUndefined()
  })

  test.each([
    ['T-12345.render-preview', true],
    ['W-18455', false],
    ['T-12345.2', false],
  ])('%s has Taskboard links: %p', (id, linked) => {
    expect(build(row('comment.created'), { ...TASK, id }).fields['Taskboard'] !== undefined).toBe(
      linked
    )
  })
})
