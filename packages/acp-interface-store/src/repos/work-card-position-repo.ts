import type { RepoContext } from './shared.js'

/** The last kernel task event whose Discord work card is settled, for each gateway. */
export class WorkCardPositionRepo {
  constructor(private readonly context: RepoContext) {}

  get(gatewayId: string): { incarnation: string; seq: number } | undefined {
    const row = this.context.sqlite
      .prepare('SELECT incarnation, seq FROM work_card_positions WHERE gateway_id = ?')
      .get(gatewayId) as { incarnation: string; seq: number } | undefined
    return row ?? undefined
  }

  save(gatewayId: string, position: { incarnation: string; seq: number }): void {
    this.context.sqlite
      .prepare(
        `INSERT INTO work_card_positions (gateway_id, incarnation, seq, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(gateway_id) DO UPDATE SET
           incarnation = excluded.incarnation,
           seq = excluded.seq,
           updated_at = excluded.updated_at`
      )
      .run(gatewayId, position.incarnation, position.seq, new Date().toISOString())
  }
}
