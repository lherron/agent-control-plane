import {
  type EvidenceRefresh,
  MeasurementsEvidence,
  type TaskLabelReader,
} from './measurements-evidence.js'
import {
  type Definition,
  FitkitOwner,
  type MeasurementWrite,
  OwnerRefusal,
  type OwnerRow,
  type Resident,
  type ResidentRead,
  type Standup,
  isRow,
  ownerErrorCode,
  string,
} from './owner.js'

import { observedChecks } from './views.js'

export type ResidentSnapshot = Resident & {
  observation: 'online' | 'bootstrapping' | 'offline'
  observedAt: string
  readAt: string | null
  reading?: ResidentRead
  stale: boolean
  error?: string
}

export type FitkitSnapshot = {
  publishedAt: string
  residents: readonly ResidentSnapshot[]
  measurementsResidents?: readonly ResidentSnapshot[]
  measurementsPublishedAt?: string
  registryStale: boolean
  catalogStale?: boolean
  definitions?: readonly Definition[]
  standards?: readonly OwnerRow[]
  standups?: Readonly<Record<string, Standup>>
}

type StandupReader = (id: string) => Promise<Standup | undefined>
type RefreshSummary = {
  refreshMs: number
  collectMs: number
  standupMs: number | null
  standupTasks: number
  projects: number
  complete: number
  peakProcessConcurrency: number
}

const MEASUREMENTS_MS = 30_000
const STANDUPS_MS = 60_000
const CATALOG_MS = 300_000
const TARGETED_LIMIT = 8
const PROJECT_CONCURRENCY = 4
const TARGETED_ROOT_ATTEMPTS = 2

async function parallelWithin<T, U>(
  values: readonly T[],
  read: (value: T) => Promise<U>
): Promise<U[]> {
  const output: U[] = []
  const entries = values.entries()
  await Promise.all(
    Array.from({ length: Math.min(PROJECT_CONCURRENCY, values.length) }, async () => {
      for (const [index, value] of entries) output[index] = await read(value)
    })
  )
  return output
}

function standupIds(snapshot: ResidentSnapshot): string[] {
  if (!snapshot.reading) return []
  const ids = new Set<string>()
  for (const check of snapshot.reading.checks) {
    const config = check['config']
    if (!isRow(config)) continue
    const id = string(config['standup_task'])
    if (id && /^T-\d{5,}$/.test(id)) ids.add(id)
  }
  return [...ids]
}

function retainMeasurements(
  residents: readonly ResidentSnapshot[],
  previous: readonly ResidentSnapshot[]
): ResidentSnapshot[] {
  const prior = new Map(previous.map((item) => [item.project, item]))
  return residents.map((resident) => {
    const { reading } = resident
    const pending =
      reading !== undefined &&
      observedChecks(reading).some((check) => check['coverage'] === 'pending')
    if (resident.observation === 'online' && !pending) return resident

    // The owner can temporarily report bootstrapping=false, pending coverage
    // and zero findings during its initial measurement. Retain the last usable
    // v2 observation through that gap without gating the legacy publication.
    const old = prior.get(resident.project)
    const retained = old?.root === resident.root ? old : undefined
    const { reading: _unusable, ...rest } = resident
    return {
      ...rest,
      observation: resident.observation === 'online' ? 'bootstrapping' : resident.observation,
      stale: retained?.reading !== undefined,
      readAt: retained?.readAt ?? null,
      ...(retained?.reading ? { reading: retained.reading } : {}),
    }
  })
}

export function hasUsableRead(snapshot: FitkitSnapshot): boolean {
  return (
    snapshot.residents.some((resident) => resident.reading !== undefined) ||
    (snapshot.residents.length === 0 && !snapshot.registryStale)
  )
}

export class FitkitSnapshotService {
  private readonly lifecycle = new AbortController()
  private readonly owner: FitkitOwner
  readonly measurements: MeasurementsEvidence
  private readonly pending = new Map<string, Promise<OwnerRow | OwnerRow[]>>()
  private snapshot?: FitkitSnapshot
  private timer: ReturnType<typeof setInterval> | undefined
  private refreshing: Promise<void> | undefined
  private queuedRefresh: { roots: Map<string, Resident>; done: Promise<void> } | undefined
  private standardReadAt = 0
  private catalogReadAt = 0
  private standupReadAt = 0

  constructor(
    private readonly readStandup: StandupReader,
    private readonly onRefresh?: (summary: RefreshSummary) => void,
    registryStateRoot?: string,
    readTaskLabel?: TaskLabelReader,
    onEvidenceRefresh?: EvidenceRefresh
  ) {
    this.owner = new FitkitOwner(this.lifecycle.signal, registryStateRoot)
    this.measurements = new MeasurementsEvidence(
      this.lifecycle.signal,
      readTaskLabel,
      onEvidenceRefresh
    )
  }

  start(): void {
    if (this.timer !== undefined || this.lifecycle.signal.aborted) return
    this.timer = setInterval(() => {
      void this.refresh()
    }, MEASUREMENTS_MS)
    this.timer.unref()
    void this.refresh()
  }

  async stop(): Promise<void> {
    clearInterval(this.timer)
    this.lifecycle.abort()
    await Promise.allSettled([this.refreshing, this.measurements.stop(), ...this.pending.values()])
  }

  read(): FitkitSnapshot | undefined {
    return this.snapshot
  }

  enrolledResidents(): Promise<Resident[]> {
    return this.owner.residents()
  }

  readObservation(resident: Resident, signal: AbortSignal): Promise<OwnerRow> {
    return this.owner.readObservation(resident, signal)
  }

  writeMeasurements(
    resident: Resident,
    check: string,
    subjects: string[],
    write: MeasurementWrite,
    by: string
  ) {
    return this.owner.writeMeasurements(resident, check, subjects, write, by)
  }

  refresh(): Promise<void> {
    if (this.lifecycle.signal.aborted) return Promise.resolve()
    return this.refreshing ?? this.trackRefresh(this.collect())
  }

  refreshAfterWrite(roots: readonly Resident[]): Promise<void> {
    if (roots.length === 0 || this.lifecycle.signal.aborted) return Promise.resolve()

    // A read already in flight may have sampled state before the write. Merge only
    // into the next read, and publish in the same order as ordinary refreshes.
    if (this.queuedRefresh === undefined) {
      const pending = new Map<string, Resident>()
      const done = this.trackRefresh(
        (this.refreshing ?? Promise.resolve())
          .catch(() => undefined)
          .then(() => {
            this.queuedRefresh = undefined
            return this.collectMeasurements(pending)
          })
      )
      this.queuedRefresh = { roots: pending, done }
    }
    for (const root of roots) this.queuedRefresh.roots.set(root.project, root)
    return this.queuedRefresh.done
  }

  private trackRefresh(work: Promise<void>): Promise<void> {
    const tracked = work.finally(() => {
      if (this.refreshing === tracked) this.refreshing = undefined
    })
    this.refreshing = tracked
    return tracked
  }

  private async collectMeasurements(roots: ReadonlyMap<string, Resident>): Promise<void> {
    if (this.lifecycle.signal.aborted) return
    const prior = this.snapshot
    if (prior === undefined) return this.collect()
    const current = prior.measurementsResidents ?? prior.residents
    const touched = current.filter(({ project, root }) => roots.get(project)?.root === root)
    // A newly enrolled or moved root needs the ordinary registry refresh before publication.
    if (touched.length !== roots.size) return this.collect()
    const reads = await parallelWithin(touched, (resident) => this.readResident(resident, resident))
    if (this.lifecycle.signal.aborted) return
    const fresh = new Map(retainMeasurements(reads, touched).map((item) => [item.project, item]))
    this.snapshot = {
      ...prior,
      measurementsPublishedAt: new Date().toISOString(),
      measurementsResidents: current.map((resident) => fresh.get(resident.project) ?? resident),
    }
  }

  private async readResident(
    resident: Resident,
    previous?: ResidentSnapshot
  ): Promise<ResidentSnapshot> {
    const retained = previous?.root === resident.root ? previous : undefined
    try {
      const reading = await this.owner.readResident(resident)
      const observedAt = new Date().toISOString()
      if (reading.bootstrapping) {
        return {
          ...resident,
          observedAt,
          observation: 'bootstrapping',
          stale: retained?.reading !== undefined,
          readAt: retained?.readAt ?? null,
          ...(retained?.reading ? { reading: retained.reading } : {}),
        }
      }
      return {
        ...resident,
        observedAt,
        observation: 'online',
        stale: false,
        readAt: observedAt,
        reading,
      }
    } catch (error) {
      return {
        ...resident,
        observedAt: new Date().toISOString(),
        observation: 'offline',
        readAt: retained?.readAt ?? null,
        ...(retained?.reading ? { reading: retained.reading } : {}),
        stale: retained?.reading !== undefined,
        error: ownerErrorCode(error),
      }
    }
  }

  private async collect(): Promise<void> {
    const prior = this.snapshot
    const started = performance.now()
    let enrolled: Resident[]
    try {
      enrolled = await this.owner.residents()
    } catch {
      if (prior && !this.lifecycle.signal.aborted) {
        this.snapshot = {
          ...prior,
          registryStale: true,
          publishedAt: new Date().toISOString(),
          measurementsPublishedAt: new Date().toISOString(),
          residents: prior.residents.map((resident) => ({ ...resident, stale: true })),
          measurementsResidents:
            prior.measurementsResidents?.map((resident) => ({ ...resident, stale: true })) ?? [],
        }
        this.measurements.refresh(this.snapshot)
      }
      return
    }
    const priorProjects = new Map(prior?.residents.map((item) => [item.project, item]))
    const residents = await parallelWithin(enrolled, (resident) =>
      this.readResident(resident, priorProjects.get(resident.project))
    )
    if (this.lifecycle.signal.aborted) return
    const collectMs = Math.round(performance.now() - started)
    const now = Date.now()
    const current = residents.filter((resident) => resident.observation === 'online')
    const roots = current.length > 0 ? current : residents

    const refreshCatalog =
      prior?.definitions === undefined || now - this.catalogReadAt >= CATALOG_MS
    const refreshStandards =
      prior?.standards === undefined || now - this.standardReadAt >= CATALOG_MS
    const ids = [...new Set(residents.flatMap(standupIds))].sort()
    const priorIds = [...new Set(prior?.residents.flatMap(standupIds))].sort()
    const standupCohortChanged =
      ids.length !== priorIds.length || ids.some((id, index) => id !== priorIds[index])
    const refreshStandups =
      prior?.standups === undefined ||
      standupCohortChanged ||
      now - this.standupReadAt >= STANDUPS_MS
    const retainedStandups =
      prior?.standups === undefined
        ? undefined
        : Object.fromEntries(Object.entries(prior.standups).filter(([id]) => ids.includes(id)))
    const [definitions, standards] = await Promise.all([
      refreshCatalog
        ? this.tryRoots(roots, (resident) => this.owner.catalog(resident)).then(
            (value) => {
              this.catalogReadAt = now
              return value
            },
            () => prior?.definitions
          )
        : prior?.definitions,
      refreshStandards
        ? this.tryRoots(roots, (resident) => this.owner.standards(resident)).then(
            (value) => {
              this.standardReadAt = now
              return value
            },
            () => prior?.standards
          )
        : prior?.standards,
    ])
    if (this.lifecycle.signal.aborted) return
    this.snapshot = {
      publishedAt: new Date().toISOString(),
      registryStale: false,
      catalogStale: refreshCatalog && this.catalogReadAt !== now,
      residents,
      measurementsResidents: retainMeasurements(residents, prior?.measurementsResidents ?? []),
      ...(definitions !== undefined ? { definitions } : {}),
      ...(standards !== undefined ? { standards } : {}),
      ...(retainedStandups !== undefined ? { standups: retainedStandups } : {}),
    }
    this.measurements.refresh(this.snapshot)
    let standupMs: number | null = null
    if (refreshStandups) {
      const standupStarted = performance.now()
      const standups = await this.collectStandups(
        ids,
        hasUsableRead(this.snapshot),
        retainedStandups
      )
      standupMs = Math.round(performance.now() - standupStarted)
      if (standups !== undefined && !this.lifecycle.signal.aborted) {
        this.standupReadAt = now
        this.snapshot = { ...this.snapshot, standups }
      }
    }
    this.onRefresh?.({
      refreshMs: Math.round(performance.now() - started),
      collectMs,
      standupMs,
      standupTasks: ids.length,
      projects: residents.length,
      complete: current.length,
      peakProcessConcurrency: this.owner.peakProcessConcurrency(),
    })
  }

  private async collectStandups(
    ids: readonly string[],
    available: boolean,
    prior?: Readonly<Record<string, Standup>>
  ): Promise<Readonly<Record<string, Standup>> | undefined> {
    if (!available) return prior
    const values = await parallelWithin(ids, async (id) => {
      if (this.lifecycle.signal.aborted) return undefined
      try {
        return await this.readStandup(id)
      } catch {
        return prior?.[id]
      }
    })
    if (ids.length > 0 && !values.some((value) => value !== undefined)) return undefined
    return Object.fromEntries(
      ids.flatMap((id, index) => (values[index] === undefined ? [] : [[id, values[index]]]))
    )
  }

  private async tryRoots<T>(
    roots: readonly Resident[],
    read: (resident: Resident) => Promise<T>
  ): Promise<T> {
    let error: unknown = new OwnerRefusal('owner_unavailable')
    for (const resident of roots) {
      if (this.lifecycle.signal.aborted) break
      try {
        return await read(resident)
      } catch (failure) {
        error = failure
        if (
          failure instanceof OwnerRefusal &&
          ['fitkit_standard_unknown', 'fitkit_standard_revision_unknown'].includes(failure.code)
        ) {
          throw failure
        }
      }
    }
    throw error
  }

  playHistory(play: string): Promise<OwnerRow[]> {
    return this.targeted(['history', play], (resident) =>
      this.owner.playHistory(resident, play)
    ).then((value) => {
      if (!Array.isArray(value)) throw new OwnerRefusal('invalid_fitkit_ledger')
      return value
    })
  }

  revisions(scope: string, slug: string, rev?: number): Promise<OwnerRow | OwnerRow[]> {
    return this.targeted(['revisions', scope, slug, rev], (resident) =>
      this.owner.revisions(resident, scope, slug, rev)
    )
  }

  private targeted(
    identity: unknown[],
    read: (resident: Resident) => Promise<OwnerRow | OwnerRow[]>
  ): Promise<OwnerRow | OwnerRow[]> {
    const key = JSON.stringify(identity)
    const running = this.pending.get(key)
    if (running !== undefined) return running
    const residents = this.snapshot?.residents
    if (this.pending.size >= TARGETED_LIMIT || !residents?.length) {
      return Promise.reject(new OwnerRefusal('owner_unavailable'))
    }
    const available = residents.filter((resident) => resident.observation === 'online')
    const candidates = (available.length ? available : residents).slice(0, TARGETED_ROOT_ATTEMPTS)
    const promise = this.tryRoots(candidates, read).finally(() => {
      this.pending.delete(key)
    })
    this.pending.set(key, promise)
    return promise
  }
}
