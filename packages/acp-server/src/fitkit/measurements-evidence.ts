import { type TaskLabel, artifactTask } from './measurements-current.js'
import { MeasurementHistory } from './measurements-history.js'
import { RemediationLedger } from './measurements-remediation.js'
import { FitkitOwner, string } from './owner.js'
import type { FitkitSnapshot } from './snapshot.js'

export type TaskLabelReader = (task: string) => Promise<TaskLabel | undefined>
export type EvidenceRefresh = (
  source: 'history' | 'ledger' | 'task_labels',
  elapsedMs: number
) => void

const LABEL_TTL = 5 * 60_000

export class MeasurementsEvidence {
  readonly history = new MeasurementHistory()
  readonly remediation = new RemediationLedger()

  private readonly owner: FitkitOwner
  private readonly labels = new Map<string, { value: TaskLabel | undefined; expires: number }>()
  private readonly pending = new Map<string, Promise<void>>()

  constructor(
    private readonly signal: AbortSignal,
    private readonly readTask?: TaskLabelReader,
    private readonly onRefresh?: EvidenceRefresh
  ) {
    this.owner = new FitkitOwner(signal, undefined, 2)
  }

  taskLabels(): ReadonlyMap<string, TaskLabel> {
    return new Map([...this.labels].flatMap(([task, { value }]) => (value ? [[task, value]] : [])))
  }

  refresh(snapshot: FitkitSnapshot): void {
    if (this.signal.aborted) return
    const online = snapshot.residents.filter((row) => row.observation === 'online')
    const roots = (online.length > 0 ? online : snapshot.residents).slice(0, 2)
    this.run('ledger', () => this.remediation.refresh(this.owner, roots))
    this.run('history', () => this.history.refresh(this.owner, roots))
    this.run('task_labels', () => this.refreshLabels(snapshot))
  }

  async stop(): Promise<void> {
    await Promise.allSettled(this.pending.values())
  }

  private run(source: Parameters<EvidenceRefresh>[0], read: () => Promise<void>) {
    if (this.pending.has(source)) return
    const started = performance.now()
    const work = read().finally(() => {
      this.pending.delete(source)
      this.onRefresh?.(source, Math.round(performance.now() - started))
    })
    this.pending.set(source, work)
  }

  private async refreshLabels(snapshot: FitkitSnapshot) {
    const readTask = this.readTask
    if (!readTask) return
    const ids = new Set<string>()
    for (const resident of snapshot.measurementsResidents ?? snapshot.residents) {
      for (const row of resident.reading?.findings ?? []) {
        const id = artifactTask(string(row['check']) ?? '', string(row['subject']) ?? '')
        if (id) ids.add(id)
      }
    }
    for (const id of this.labels.keys()) {
      if (!ids.has(id)) this.labels.delete(id)
    }
    const now = Date.now()
    const pending = [...ids].filter((id) => (this.labels.get(id)?.expires ?? 0) <= now).values()
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (const id of pending) {
          if (this.signal.aborted) return
          try {
            const value = await readTask(id)
            this.labels.set(id, { value, expires: now + LABEL_TTL })
          } catch {
            // Keep a prior owner label while WRKQ is unavailable.
          }
        }
      })
    )
  }
}
