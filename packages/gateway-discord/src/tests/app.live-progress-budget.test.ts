import { describe, expect, test } from 'bun:test'

import {
  createLiveProgressHarness,
  toolEnd,
  toolStart,
  waitFor,
} from './live-progress-test-helpers.test.js'

describe('GatewayDiscordApp live progress final budget', () => {
  test('renders shell display label for wrapped command_execution in live progress edit', async () => {
    const harness = createLiveProgressHarness()
    await harness.app.refreshBindings()
    await harness.app.handleMessageCreate(harness.inboundMessage())
    const webhook = harness.webhook()

    harness.emit(
      toolStart(1, 'tool_shell', 'command_execution', { command: "/bin/zsh -lc 'printf X'" })
    )
    harness.emit(toolEnd(2, 'tool_shell', 'command_execution'))

    await waitFor(() => webhook.edits.length > 0)

    const content = webhook.edits.at(-1)?.payload.content ?? ''
    expect(content).toContain('shell: printf X')
    expect(content).not.toContain('command_execution: /bin/zsh -lc')
  })
})
