import { mkdtempSync, rmSync } from 'node:fs'
import { type Socket, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

type Ledger = {
  incarnation: string
  floor: number
  rows: { seq: number; row: Record<string, unknown> }[]
}

/** The two kernel reads the gateway makes, answered as the live kernel answers them. */
export async function startFakeKernel(input: {
  pictures?: Record<string, string>
  ledger?: Ledger
}) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-kernel-'))
  const socketPath = join(dir, 'k.sock')
  const followers = new Set<Socket>()
  const ledger = input.ledger ?? { incarnation: 'one', floor: 0, rows: [] }
  const event = (seq: number, row: Record<string, unknown>) => ({
    event: {
      kind: 'ledger.row',
      source: 'task.events',
      incarnation: ledger.incarnation,
      cursor: seq,
      row: { kind: row['event_type'], identity: { wrkqEventId: row['id'] }, payload: row },
    },
  })
  const server = createServer((socket) => {
    const write = (line: unknown) => socket.write(`${JSON.stringify(line)}\n`)
    socket.on('error', () => undefined)
    socket.on('close', () => followers.delete(socket))
    socket.once('data', (data) => {
      const { op, args } = JSON.parse(String(data))
      if (op === 'query.subscribe') {
        const rows = Object.entries(input.pictures ?? {}).map(([id, avatar]) => ({
          payload: { agentId: `agent:${id}`, avatar },
        }))
        return write({ id: 1, ok: true, result: { cursor: 1, rows } })
      }
      const refuse = (details: unknown) =>
        write({ id: 1, ok: false, error: { code: 'lag', message: 'lag', details } })
      const after = args.after ?? ledger.rows.at(-1)?.seq ?? 0
      if (args.incarnation !== undefined && args.incarnation !== ledger.incarnation) {
        return refuse({ current_incarnation: ledger.incarnation })
      }
      if (after < ledger.floor) return refuse({ floor: ledger.floor })
      write({ id: 1, ok: true, result: { incarnation: ledger.incarnation, cursor: after } })
      for (const { seq, row } of ledger.rows) if (seq > after) write(event(seq, row))
      followers.add(socket)
    })
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  return {
    socketPath,
    append(seq: number, row: Record<string, unknown>) {
      ledger.rows.push({ seq, row })
      for (const socket of followers) socket.write(`${JSON.stringify(event(seq, row))}\n`)
    },
    /** What a client sees when the kernel restarts. */
    dropConnections() {
      for (const socket of followers) socket.destroy()
    },
    async stop() {
      for (const socket of followers) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
