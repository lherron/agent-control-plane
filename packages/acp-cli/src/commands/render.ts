import { CliUsageError } from '../cli-runtime.js'
import { AcpClientHttpError, AcpClientTransportError } from '../http-client.js'
import {
  type RenderedView,
  parseNdjsonText,
  reduceEventStream,
  reduceEvents,
  streamNdjsonEvents,
} from '../output/replay-reducer.js'
import { hasFlag, parseArgs, readStringFlag, requireNoPositionals } from './options.js'

import { acpCliFetch } from '../user-agent.js'
import { resolveConcreteSessionId } from './session-shared.js'
import {
  type CommandDependencies,
  type CommandOutput,
  renderJsonOrTable,
  resolveEnv,
  resolveOptionalActorAgentId,
  resolveServerUrl,
} from './shared.js'

export async function runRenderCommand(
  args: string[],
  deps: CommandDependencies = {}
): Promise<CommandOutput> {
  const parsed = parseArgs(args, {
    booleanFlags: ['--json', '--table'],
    stringFlags: [
      '--session',
      '--scope-ref',
      '--lane-ref',
      '--server',
      '--actor',
      '--project',
      '--source',
    ],
  })

  if (hasFlag(parsed, '--help')) {
    throw new CliUsageError('render help is handled by the top-level CLI')
  }
  requireNoPositionals(parsed)

  const source = readStringFlag(parsed, '--source') ?? 'replay'
  if (source !== 'replay') {
    throw new CliUsageError('--source must be "replay"')
  }

  const sessionId = await resolveConcreteSessionId(parsed, deps)

  return renderFromReplay(parsed, sessionId, deps)
}

// ---------------------------------------------------------------------------
// Replay-backed render
// ---------------------------------------------------------------------------

async function renderFromReplay(
  parsed: ReturnType<typeof parseArgs>,
  sessionId: string,
  deps: CommandDependencies
): Promise<CommandOutput> {
  const env = resolveEnv(deps)
  const serverUrl = resolveServerUrl(readStringFlag(parsed, '--server'), env).replace(/\/+$/, '')
  const actorAgentId = resolveOptionalActorAgentId(readStringFlag(parsed, '--actor'), env)
  const fetchImpl = deps.fetchImpl ?? acpCliFetch

  const url = `${serverUrl}/v1/sessions/${encodeURIComponent(sessionId)}/events`
  const headers = new Headers()
  if (actorAgentId !== undefined) {
    headers.set('x-acp-actor-agent-id', actorAgentId)
  }

  let response: Response
  try {
    response = await fetchImpl(url, { method: 'GET', headers })
  } catch (error) {
    throw new AcpClientTransportError(`failed to reach ACP server at ${serverUrl}`, {
      cause: error,
    })
  }

  if (!response.ok) {
    const text = await response.text()
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      body = text
    }
    throw new AcpClientHttpError(response.status, body)
  }

  let view: RenderedView
  if (response.body !== null) {
    view = await reduceEventStream(streamNdjsonEvents(response.body))
  } else {
    const text = await response.text()
    view = reduceEvents(parseNdjsonText(text))
  }

  const body = {
    sessionId,
    source: 'replay',
    frame: {
      kind: 'replay',
      text: view.text,
      eventCount: view.eventCount,
      lastSeq: view.lastSeq ?? null,
    },
  }

  return renderJsonOrTable(parsed, body, () => view.text)
}
