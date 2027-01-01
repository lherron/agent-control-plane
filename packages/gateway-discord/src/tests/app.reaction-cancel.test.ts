import { describe, expect, test } from 'bun:test'

import {
  type LiveProgressHarness,
  createLiveProgressHarness,
  waitFor,
} from './live-progress-test-helpers.test.js'

/*
 * T-12177: ❌ on a ledger-routed placeholder. Ways it fails, pinned below:
 *  - the reaction is recorded as deferred forever (the original defect)
 *  - the cancel names the wrong envelope or room
 *  - a ❌ before ingress returns is dropped
 *  - an outcome (or a failed call) leaves the placeholder unchanged: silent
 *  - a second ❌ cancels twice
 */

function reaction(messageId: string, name = 'X') {
  return { partial: false, emoji: { name }, message: { id: messageId } } as never
}

function user(id = 'user_cancel', bot = false) {
  return { id, bot, partial: false } as never
}

async function sendAndReact(harness: LiveProgressHarness) {
  await harness.app.refreshBindings()
  await harness.app.handleMessageCreate(harness.inboundMessage())
  const messageId = harness.webhook().sent[0]!.message.id
  await harness.app.handleMessageReactionAdd(reaction(messageId), user())
  return messageId
}

const lastEdit = (harness: LiveProgressHarness) =>
  String(harness.webhook().edits.at(-1)?.payload.content ?? '')

describe('GatewayDiscordApp ❌ on a ledger-routed placeholder', () => {
  test('cancels the ledger input envelope and shows Cancelled', async () => {
    const harness = createLiveProgressHarness()
    const messageId = await sendAndReact(harness)

    expect(harness.ledgerCancels).toEqual([
      {
        envelopeId: 'EN-1',
        body: {
          gatewayId: 'discord_prod',
          roomUuid: 'room_live_progress',
          actorRef: 'discord:user:user_cancel',
        },
      },
    ])
    expect(lastEdit(harness)).toContain('🛑 **Cancelled:**')

    // Retired: a second ❌ does nothing more.
    await harness.app.handleMessageReactionAdd(reaction(messageId), user())
    expect(harness.ledgerCancels).toHaveLength(1)
  })

  test('a Cancel reaction works too, from a person or the smoke-test bot but no other bot', async () => {
    const harness = createLiveProgressHarness()
    await harness.app.refreshBindings()
    await harness.app.handleMessageCreate(harness.inboundMessage())
    const messageId = harness.webhook().sent[0]!.message.id

    await harness.app.handleMessageReactionAdd(reaction(messageId), user('some_bot', true))
    expect(harness.ledgerCancels).toHaveLength(0)
    await harness.app.handleMessageReactionAdd(
      reaction(messageId, 'Cancel'),
      user('1165644636807778414', true)
    )
    expect(harness.ledgerCancels).toHaveLength(1)
  })

  test('withdrawn shows Cancelled (withdrawn before presentation)', async () => {
    const harness = createLiveProgressHarness({
      ledgerCancelResponse: () => Response.json({ outcome: 'withdrawn' }),
    })
    await sendAndReact(harness)
    expect(lastEdit(harness)).toContain('🛑 **Cancelled (withdrawn before presentation):**')
  })

  test('not_applied shows the reason, never silent', async () => {
    const harness = createLiveProgressHarness({
      ledgerCancelResponse: () =>
        Response.json({ outcome: 'not_applied', reason: 'runtime_unavailable: svc down' }),
    })
    await sendAndReact(harness)
    expect(lastEdit(harness)).toContain('⚠️ **Cancel not applied:** runtime_unavailable: svc down')
  })

  test('a failing cancel route shows Cancel not applied', async () => {
    const harness = createLiveProgressHarness({
      ledgerCancelResponse: () => new Response('boom', { status: 500 }),
    })
    await sendAndReact(harness)
    expect(lastEdit(harness)).toContain('⚠️ **Cancel not applied:**')
  })

  test('❌ before ingress returns is applied once the ledger route is known', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const harness = createLiveProgressHarness({ beforeInterfaceMessageResponse: () => gate })
    await harness.app.refreshBindings()
    const pending = harness.app.handleMessageCreate(harness.inboundMessage())
    await waitFor(() => [...harness.channel.webhooks.values()].some((w) => w.sent.length > 0))
    await harness.app.handleMessageReactionAdd(
      reaction(harness.webhook().sent[0]!.message.id),
      user()
    )
    expect(harness.ledgerCancels).toEqual([])

    release?.()
    await pending
    await waitFor(() => harness.ledgerCancels.length === 1)
    expect(harness.ledgerCancels[0]?.envelopeId).toBe('EN-1')
    await waitFor(() => lastEdit(harness).includes('🛑 **Cancelled:**'))
  })
})
