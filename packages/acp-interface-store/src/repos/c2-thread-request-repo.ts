import type { RepoContext } from './shared.js'

type ThreadOpenRow = {
  request_id: string
  thread_id: string
  recorded_at: number
  session_json: string | null
}

export class C2ThreadRequestRepo {
  constructor(private readonly context: RepoContext) {}

  get(requestId: string): ThreadOpenRow | undefined {
    return this.context.sqlite
      .prepare('SELECT * FROM c2_thread_opens WHERE request_id = ?')
      .get(requestId) as ThreadOpenRow | undefined
  }

  reserve(requestId: string, threadId: string, now: number, receipt?: string): boolean {
    return (
      this.context.sqlite
        .prepare(
          'INSERT INTO c2_thread_opens (request_id, thread_id, recorded_at, session_json) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING'
        )
        .run(requestId, threadId, now, receipt ?? null).changes === 1
    )
  }

  finish(requestId: string, now: number, receipt: string): void {
    this.context.sqlite
      .prepare('UPDATE c2_thread_opens SET recorded_at = ?, session_json = ? WHERE request_id = ?')
      .run(now, receipt, requestId)
  }
}
