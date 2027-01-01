import { createConnection } from 'node:net'

/** A place in the kernel's `task.events` ledger. */
export type TaskEventPosition = { incarnation: string; seq: number }

/** One wrkq event about a task or a comment, as wrkq logged it. */
export type TaskEventRow = {
  eventId: number
  kind: string
  /** Absent on a purged task's row and on a comment that belongs to a container. */
  taskId?: string | undefined
  principalRef?: string | undefined
  timestamp: string
  payload: Record<string, unknown>
}

/** `row` is absent when the kernel only reports how far it has read. */
export type TaskEventStep = { position: TaskEventPosition; row?: TaskEventRow }

/** The kernel can't continue from the position given; `resumeAt` is where it can. */
export class TaskEventsLag extends Error {
  constructor(
    message: string,
    readonly resumeAt: TaskEventPosition | undefined
  ) {
    super(message)
  }
}

type KernelError = { code?: string; message?: string; details?: LagDetails }
type LagDetails = { current_incarnation?: string; floor?: number; head?: number }
type WrkqRow = {
  id: number
  event_type: string
  task_id?: string
  principal_ref?: string
  timestamp: string
  payload?: string
}
type KernelLine = {
  ok?: boolean
  error?: KernelError
  result?: {
    incarnation?: string
    cursor?: number
    rows?: { payload: { agentId?: string; avatar?: string } }[]
  }
  event?: LagDetails & {
    kind: string
    incarnation: string
    cursor: number
    row?: { payload: WrkqRow }
  }
}

/** Send one request and yield each line of the answer until the kernel or `signal` ends it. */
async function* kernelLines(
  socketPath: string,
  op: string,
  args: Record<string, unknown>,
  signal: AbortSignal
): AsyncGenerator<KernelLine> {
  if (signal.aborted) return
  const socket = createConnection(socketPath)
  const stop = () => socket.destroy()
  signal.addEventListener('abort', stop, { once: true })
  try {
    socket.setEncoding('utf8')
    socket.write(`${JSON.stringify({ id: 1, op, args })}\n`)
    let buffer = ''
    for await (const chunk of socket) {
      const lines = (buffer + chunk).split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) yield JSON.parse(line) as KernelLine
    }
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    signal.removeEventListener('abort', stop)
    socket.destroy()
  }
}

function lag(
  details: LagDetails,
  after: TaskEventPosition | undefined,
  message: string
): TaskEventsLag {
  const { current_incarnation: incarnation, floor, head } = details
  if (incarnation !== undefined) return new TaskEventsLag(message, { incarnation, seq: 0 })
  const seq = floor ?? head
  return new TaskEventsLag(
    message,
    after !== undefined && seq !== undefined ? { ...after, seq } : undefined
  )
}

/**
 * Follow `task.events` from `after`, or from its end without one. The first step is
 * the position the kernel admitted. Ends when the kernel closes the connection.
 */
export async function* followTaskEvents(input: {
  socketPath: string
  after: TaskEventPosition | undefined
  kinds: readonly string[]
  signal: AbortSignal
}): AsyncGenerator<TaskEventStep> {
  const { after } = input
  const args = {
    source: 'task.events',
    filter: { kinds: input.kinds },
    ...(after !== undefined ? { after: after.seq, incarnation: after.incarnation } : {}),
  }
  for await (const line of kernelLines(input.socketPath, 'events.subscribe', args, input.signal)) {
    const { error, result, event } = line
    if (error !== undefined) {
      const message = error.message ?? 'task.events refused'
      throw error.code === 'lag' ? lag(error.details ?? {}, after, message) : new Error(message)
    }
    if (result?.incarnation !== undefined && result.cursor !== undefined) {
      yield { position: { incarnation: result.incarnation, seq: result.cursor } }
      continue
    }
    if (event === undefined) throw new Error('unexpected task.events line')
    if (event.kind === 'lag') throw lag(event, after, 'task.events ended the stream')
    const position = { incarnation: event.incarnation, seq: event.cursor }
    const wrkq = event.row?.payload
    yield wrkq === undefined
      ? { position }
      : {
          position,
          row: {
            eventId: wrkq.id,
            kind: wrkq.event_type,
            taskId: wrkq.task_id,
            principalRef: wrkq.principal_ref,
            timestamp: wrkq.timestamp,
            payload: JSON.parse(wrkq.payload ?? '{}') as Record<string, unknown>,
          },
        }
  }
}

const AGENT_READ_MS = 5_000

/** The picture each agent's profile declares, from the kernel's `agent` records. */
export async function readAgentPictures(socketPath: string): Promise<Map<string, string>> {
  const args = { graph: 'praesidium', type: 'agent', fields: ['agentId', 'avatar'] }
  const signal = AbortSignal.timeout(AGENT_READ_MS)
  for await (const { result, error } of kernelLines(socketPath, 'query.subscribe', args, signal)) {
    if (result?.rows === undefined) throw new Error(error?.message ?? 'invalid agent records')
    return new Map(
      result.rows.flatMap(({ payload: { agentId, avatar } }) =>
        agentId && avatar ? [[agentId.replace(/^agent:/, ''), avatar] as const] : []
      )
    )
  }
  throw new Error('the kernel did not answer with its agent records')
}
