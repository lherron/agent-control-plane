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

  pending(prefix: string): { request_id: string; session_json: string }[] {
    return this.context.sqlite
      .prepare(
        "SELECT request_id, session_json FROM c2_thread_opens WHERE request_id GLOB ? AND json_extract(session_json, '$.status') = 'pending' ORDER BY recorded_at"
      )
      .all(`${prefix}*`) as { request_id: string; session_json: string }[]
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

  initialStart(threadId: string): 'pending' | 'admitted' | undefined {
    const row = this.context.sqlite
      .prepare('SELECT admitted FROM c2_thread_initial_starts WHERE thread_id = ?')
      .get(threadId) as { admitted: number } | undefined
    return row && (row.admitted ? 'admitted' : 'pending')
  }

  reserveInitialStart(threadId: string): boolean {
    return (
      this.context.sqlite
        .prepare(
          'INSERT INTO c2_thread_initial_starts (thread_id) VALUES (?) ON CONFLICT DO NOTHING'
        )
        .run(threadId).changes === 1
    )
  }

  admitInitialStart(threadId: string): void {
    this.context.sqlite
      .prepare('UPDATE c2_thread_initial_starts SET admitted = 1 WHERE thread_id = ?')
      .run(threadId)
  }

  rejectInitialStart(threadId: string): void {
    this.context.sqlite
      .prepare('DELETE FROM c2_thread_initial_starts WHERE thread_id = ? AND admitted = 0')
      .run(threadId)
  }
}
