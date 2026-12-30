import { isAbsolute } from 'node:path'

export type OwnerRow = Record<string, unknown>

export type Resident = {
  project: string
  root: string
}

export type MeasurementWrite =
  | { kind: 'dispatch'; note: string | undefined }
  | { kind: 'waive'; reason: string; reviewAfterDays: number }

const measurementStatuses = {
  dispatch: ['requested', 'already_requested', 'in_flight', 'waived', 'gone'],
  waive: ['waived', 'already_waived', 'gone'],
} as const

export type MeasurementStatus =
  (typeof measurementStatuses)[keyof typeof measurementStatuses][number]

export type Definition = OwnerRow & {
  definition: string
  version: number
  kind: 'check' | 'play'
  hash: string
  loaded_at: string
  body: OwnerRow
  notes: string | null
}

export type ResidentRead = {
  profile: OwnerRow
  adoptions: OwnerRow[]
  checks: OwnerRow[]
  waivers: OwnerRow[]
  observing: OwnerRow[]
  declined: OwnerRow[]
  deferred: OwnerRow[]
  reviewDue: OwnerRow[]
  plays: OwnerRow[]
  windows: OwnerRow[]
  findings: OwnerRow[]
  bootstrapping: boolean
}

export type Standup = {
  phase: string | null
  workflow_status: string | null
  task_state: string | null
}

export function isRow(value: unknown): value is OwnerRow {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length !== 0 ? value : undefined
}

export function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function row(value: unknown): OwnerRow {
  if (!isRow(value)) throw new OwnerRefusal('invalid_owner_reply')
  return value
}

function rows(value: unknown): OwnerRow[] {
  if (!Array.isArray(value) || !value.every(isRow)) throw new OwnerRefusal('invalid_owner_reply')
  return value
}

export class OwnerRefusal extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'FitkitOwnerRefusal'
  }
}

export function ownerErrorCode(error: unknown): string {
  return error instanceof OwnerRefusal ? error.code : 'owner_unavailable'
}

type DirectOperation =
  | 'observer.snapshot'
  | 'fitkit.status'
  | 'fitkit.profile'
  | 'fitkit.definitions'
  | 'fitkit.standards'
  | 'situation.read'
  | 'fitkit.ledger'
  | 'fitkit.history'
  | 'fitkit.request'
  | 'fitkit.waive'

const OWNER_PROCESS_TIMEOUT_MS = 5_000
const OWNER_READ_TIMEOUT_MS = 20_000
const OWNER_PAGE_LIMIT = 500
const OWNER_PROCESS_CONCURRENCY = 4

class ProcessPool {
  private active = 0
  private waiters: Array<() => void> = []
  peak = 0

  constructor(private readonly limit: number) {}

  async run<T>(
    signal: AbortSignal,
    timeoutCode: () => string,
    launch: () => Promise<T>
  ): Promise<T> {
    if (signal.aborted) throw new OwnerRefusal(timeoutCode())
    if (this.active < this.limit) this.active++
    else {
      await new Promise<void>((resolve, reject) => {
        const dequeue = () => {
          signal.removeEventListener('abort', abort)
          resolve()
        }
        const abort = () => {
          const index = this.waiters.indexOf(dequeue)
          if (index >= 0) this.waiters.splice(index, 1)
          reject(new OwnerRefusal(timeoutCode()))
        }
        this.waiters.push(dequeue)
        signal.addEventListener('abort', abort, { once: true })
      })
    }
    this.peak = Math.max(this.peak, this.active)
    try {
      if (signal.aborted) throw new OwnerRefusal(timeoutCode())
      return await launch()
    } finally {
      const next = this.waiters.shift()
      if (next === undefined) this.active--
      else next()
    }
  }
}

export class FitkitOwner {
  private readonly pool: ProcessPool

  constructor(
    private readonly lifecycle: AbortSignal,
    private readonly registryStateRoot?: string,
    concurrency = OWNER_PROCESS_CONCURRENCY
  ) {
    this.pool = new ProcessPool(concurrency)
  }

  peakProcessConcurrency(): number {
    return this.pool.peak
  }

  private async command(
    argv: string[],
    root?: string,
    readSignal = this.lifecycle,
    readStderrRefusal = false,
    write = false
  ): Promise<OwnerRow> {
    const signal = AbortSignal.any([this.lifecycle, readSignal])
    const timeoutCode = () =>
      write ? (readSignal.aborted ? 'owner_timeout' : 'owner_unavailable') : 'owner_read_timeout'
    return this.pool.run(signal, timeoutCode, async () => {
      let output: string
      let status: number
      let errors: string
      try {
        const child = Bun.spawn(['foundry', ...argv], {
          ...(root === undefined ? {} : { cwd: root }),
          env: { ...process.env, PRAESIDIUM_CALLER: 'acp:fitkit' },
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: readStderrRefusal ? 'pipe' : 'ignore',
          signal,
          ...(write ? {} : { timeout: OWNER_PROCESS_TIMEOUT_MS }),
          killSignal: 'SIGKILL',
        })
        ;[output, status, errors] = await Promise.all([
          new Response(child.stdout).text(),
          child.exited,
          child.stderr ? new Response(child.stderr).text() : '',
        ])
      } catch {
        throw new OwnerRefusal(signal.aborted ? timeoutCode() : 'owner_unavailable')
      }
      if (write && signal.aborted) throw new OwnerRefusal(timeoutCode())
      let parsed: unknown
      try {
        parsed = JSON.parse(output || errors)
      } catch {
        throw new OwnerRefusal('invalid_owner_reply')
      }
      const reply = row(parsed)
      if (reply['kind'] === 'refuse') {
        const refusal = row(reply['refusal'])
        throw new OwnerRefusal(string(refusal['code']) ?? 'owner_refusal')
      }
      if (status !== 0) throw new OwnerRefusal('owner_unavailable')
      return reply
    })
  }

  private async direct(
    resident: Resident,
    operation: DirectOperation,
    args: OwnerRow,
    signal: AbortSignal
  ): Promise<OwnerRow> {
    const write = operation === 'fitkit.request' || operation === 'fitkit.waive'
    const reply = await this.command(
      ['direct', operation, JSON.stringify(args)],
      resident.root,
      signal,
      write || operation === 'fitkit.history',
      write
    )
    if (reply['kind'] !== 'success') throw new OwnerRefusal('invalid_owner_reply')
    return row(reply['result'])
  }

  async residents(): Promise<Resident[]> {
    const argv = ['resident', 'list']
    if (this.registryStateRoot !== undefined) argv.push('--state-root', this.registryStateRoot)
    const reply = await this.command(argv)
    const seen = new Set<string>()
    return rows(reply['residents'])
      .map((resident) => {
        const project = string(resident['project'])
        const root = string(resident['root'])
        if (project === undefined || root === undefined || !isAbsolute(root) || seen.has(project)) {
          throw new OwnerRefusal('invalid_resident_registry')
        }
        seen.add(project)
        return { project, root }
      })
      .sort((left, right) => left.project.localeCompare(right.project))
  }

  readObservation(resident: Resident, signal: AbortSignal): Promise<OwnerRow> {
    return this.direct(resident, 'observer.snapshot', {}, signal)
  }

  async writeMeasurements(
    resident: Resident,
    check: string,
    subjects: string[],
    write: MeasurementWrite,
    by: string
  ): Promise<ReadonlyMap<string, MeasurementStatus>> {
    const request = write.kind === 'dispatch'
    const reply = await this.direct(
      resident,
      request ? 'fitkit.request' : 'fitkit.waive',
      {
        check,
        subjects,
        by,
        ...(request
          ? { note: write.note }
          : {
              reason: write.reason,
              review_after_days: write.reviewAfterDays,
            }),
      },
      AbortSignal.timeout(OWNER_PROCESS_TIMEOUT_MS)
    )
    const allowed = new Set(subjects)
    const outcomes = new Map<string, MeasurementStatus>()
    for (const result of rows(reply['results'])) {
      const subject = string(result['subject'])
      if (subject === undefined || !allowed.delete(subject)) {
        throw new OwnerRefusal('invalid_owner_reply')
      }
      const status = measurementStatuses[write.kind].find((status) => status === result['status'])
      if (status !== undefined) outcomes.set(subject, status)
    }
    return outcomes
  }

  private async situation(
    resident: Resident,
    type: 'metric.window' | 'fitkit.finding',
    signal: AbortSignal
  ): Promise<{ values: OwnerRow[]; bootstrapping: boolean }> {
    const values: OwnerRow[] = []
    const seen = new Set<string>()
    let after: string | undefined
    let bootstrapping = false
    do {
      const page = await this.direct(
        resident,
        'situation.read',
        {
          type,
          limit: OWNER_PAGE_LIMIT,
          after,
        },
        signal
      )
      const truncated = page['truncated']
      const boot = page['bootstrapping']
      if (typeof truncated !== 'boolean' || typeof boot !== 'boolean') {
        throw new OwnerRefusal('invalid_situation_page')
      }
      values.push(...rows(page['nodes']).map((node) => row(node['payload'])))
      bootstrapping ||= boot
      const next = page['next']
      after = next === null || next === undefined ? undefined : string(next)
      if ((truncated || next != null) && (after === undefined || seen.has(after))) {
        throw new OwnerRefusal('incomplete_situation_page')
      }
      if (after !== undefined) seen.add(after)
    } while (after !== undefined)
    return { values, bootstrapping }
  }

  async readResident(resident: Resident): Promise<ResidentRead> {
    const deadline = AbortSignal.timeout(OWNER_READ_TIMEOUT_MS)
    const status = await this.direct(
      resident,
      'fitkit.status',
      {
        include_inactive: true,
        include_waivers: true,
      },
      deadline
    )
    if (typeof status['bootstrapping'] !== 'boolean')
      throw new OwnerRefusal('invalid_fitkit_status')
    const profile = await this.direct(resident, 'fitkit.profile', {}, deadline)
    const windows = await this.situation(resident, 'metric.window', deadline)
    const findings = await this.situation(resident, 'fitkit.finding', deadline)
    const adoptions = rows(status['adoptions'])
    const checks = rows(status['checks'])
    for (const adoption of adoptions) {
      if (
        !string(adoption['check']) ||
        !positiveInteger(adoption['version']) ||
        !string(adoption['stage']) ||
        !string(adoption['policy_stage']) ||
        (adoption['source'] !== 'policy' && adoption['source'] !== 'deviation')
      )
        throw new OwnerRefusal('invalid_fitkit_adoption')
    }
    for (const waiver of rows(status['waivers'])) {
      if (!string(waiver['check']) || !string(waiver['subject']))
        throw new OwnerRefusal('invalid_fitkit_waiver')
    }
    return {
      profile,
      adoptions,
      checks,
      waivers: rows(status['waivers']),
      observing: rows(status['observing']),
      declined: rows(status['declined']),
      deferred: rows(status['deferred']),
      reviewDue: rows(status['review_due']),
      plays: rows(status['plays']),
      windows: windows.values,
      findings: findings.values,
      bootstrapping: status['bootstrapping'] || windows.bootstrapping || findings.bootstrapping,
    }
  }

  async catalog(resident: Resident): Promise<Definition[]> {
    const reply = await this.direct(
      resident,
      'fitkit.definitions',
      { catalog: true },
      AbortSignal.timeout(OWNER_PROCESS_TIMEOUT_MS)
    )
    return rows(reply['catalog'])
      .map((item) => {
        if (
          !string(item['definition']) ||
          !positiveInteger(item['version']) ||
          (item['kind'] !== 'check' && item['kind'] !== 'play') ||
          !string(item['hash']) ||
          !string(item['loaded_at']) ||
          !isRow(item['body']) ||
          (item['notes'] !== null && typeof item['notes'] !== 'string')
        )
          throw new OwnerRefusal('invalid_fitkit_catalog')
        return item as Definition
      })
      .sort(
        (left, right) =>
          left.definition.localeCompare(right.definition) || right.version - left.version
      )
  }

  async standards(resident: Resident): Promise<OwnerRow[]> {
    const reply = await this.direct(
      resident,
      'fitkit.standards',
      {},
      AbortSignal.timeout(OWNER_PROCESS_TIMEOUT_MS)
    )
    return rows(reply['standards'])
  }

  async revisions(
    resident: Resident,
    scope: string,
    slug: string,
    rev: number | undefined
  ): Promise<OwnerRow | OwnerRow[]> {
    const reply = await this.direct(
      resident,
      'fitkit.standards',
      { scope, slug, rev },
      AbortSignal.timeout(OWNER_PROCESS_TIMEOUT_MS)
    )
    return rev === undefined ? rows(reply['revisions']) : row(reply['revision'])
  }

  async measurementHistory(
    resident: Resident,
    days: number,
    zone: string,
    activityDays: number
  ): Promise<OwnerRow> {
    const read = (args: OwnerRow) =>
      this.direct(resident, 'fitkit.history', args, AbortSignal.timeout(OWNER_PROCESS_TIMEOUT_MS))
    try {
      return await read({ days, zone, activity_days: activityDays })
    } catch (error) {
      if (!(error instanceof OwnerRefusal) || error.code !== 'invalid_input') throw error
      const legacy = await read({ days, zone })
      return { ...legacy, activity: undefined }
    }
  }

  async remediationPage(resident: Resident, kinds: readonly string[], before?: number) {
    const page = await this.direct(
      resident,
      'fitkit.ledger',
      { all_projects: true, events: kinds, limit: OWNER_PAGE_LIMIT, before_seq: before },
      AbortSignal.timeout(OWNER_PROCESS_TIMEOUT_MS)
    )
    const events = rows(page['events'])
    let previous = before ?? Number.POSITIVE_INFINITY
    for (const event of events) {
      const seq = event['seq']
      if (!positiveInteger(seq) || seq >= previous) throw new OwnerRefusal('invalid_fitkit_ledger')
      previous = seq
    }
    const next = page['next_before_seq']
    if (next == null && events.length < OWNER_PAGE_LIMIT) return { events }
    if (!positiveInteger(next) || next !== previous || events.length !== OWNER_PAGE_LIMIT) {
      throw new OwnerRefusal('invalid_fitkit_ledger_cursor')
    }
    return { events, before: next }
  }

  async playHistory(resident: Resident, play: string): Promise<OwnerRow[]> {
    const deadline = AbortSignal.timeout(OWNER_READ_TIMEOUT_MS)
    const history: OwnerRow[] = []
    let before: number | undefined
    let prior = Number.POSITIVE_INFINITY
    do {
      const page = await this.direct(
        resident,
        'fitkit.ledger',
        {
          all_projects: true,
          check: play,
          subject: `play:${play}`,
          events: ['play.called', 'play.settled'],
          limit: OWNER_PAGE_LIMIT,
          before_seq: before,
        },
        deadline
      )
      const events = rows(page['events'])
      for (const event of events) {
        const seq = event['seq']
        if (
          !positiveInteger(seq) ||
          seq >= prior ||
          (before !== undefined && seq >= before) ||
          !string(event['project']) ||
          event['check'] !== play ||
          event['subject'] !== `play:${play}` ||
          (event['event'] !== 'play.called' && event['event'] !== 'play.settled')
        )
          throw new OwnerRefusal('invalid_fitkit_ledger')
        prior = seq
        history.push(event)
      }
      const next = page['next_before_seq']
      if (next === null || next === undefined) {
        if (events.length >= OWNER_PAGE_LIMIT) throw new OwnerRefusal('incomplete_fitkit_ledger')
        before = undefined
      } else {
        if (!positiveInteger(next) || next > prior || (before !== undefined && next >= before)) {
          throw new OwnerRefusal('invalid_fitkit_ledger_cursor')
        }
        before = next
      }
    } while (before !== undefined)
    return history
  }
}
