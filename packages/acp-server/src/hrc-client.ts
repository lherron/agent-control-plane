/**
 * ACP's HRC client: the pinned hrc-sdk `HrcClient` plus the HRC routes ACP reads that it has no method for yet.
 */
import type {
  DispatchTurnRequest,
  DispatchTurnResponse,
  HrcRunRecord,
  HrcRuntimeSnapshot,
  HrcSessionRecord,
} from 'hrc-core'
import { HrcClient } from 'hrc-sdk'
/** One `POST /v1/sessions/read {hostSessionIds}` item: a session record, or a miss in its slot. */
export type HrcHostSessionReadItem =
  | HrcSessionRecord
  | { hostSessionId: string; error: { code: string; message?: string | undefined } }

/** One seat handoff as `GET /v1/seat-handoffs` lists it (max3 HRC 57000d0a, 2026-11-07). */
export type HrcSeatHandoff = {
  id: string
  scopeRef: string
  laneRef: string
  state: string
  createdAt: string
  acknowledgedAt?: string | null | undefined
}

export type ListSeatHandoffsQuery = {
  scopeRef?: string | undefined
  project?: string | undefined
  /** Acknowledged ones too; HRC lists only pending ones otherwise. */
  all?: boolean | undefined
}

/** Independently fenced HRC continuity work register (`/v1/sessions/work`). */
export type SessionWork =
  | { kind: 'none' }
  | { kind: 'task'; taskId: string }
  | { kind: 'workstream'; workstreamId: string }
export type SessionWorkState = { work: SessionWork; workEtag: number }
export type SessionWorkWrite = { scopeRef: string; work: SessionWork; ifMatch: number }

/** `GET /v1/node/load` (hrc-runtime T-18445): `load` is null when the node is off or its HRC predates it. */
export type HrcNodeLoad = {
  nodeId: string
  reachable: boolean
  load: {
    measure: 'loadAverage1m' | 'processorQueueLength'
    value: number
    cores: number
  } | null
}

/** `GET /v1/sessions/generations` (hrc-runtime T-18565), newest first. */
export type SessionGenerationsQuery = {
  scopeRef: string
  laneRef: string
  limit: number
  before?: number | undefined
}

type Params = Record<string, string | number | boolean | readonly string[] | undefined>

function query(params: Params): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === false || value === '') continue
    if (Array.isArray(value)) {
      if (value.length > 0) search.set(key, value.join(','))
      continue
    }
    search.set(key, String(value))
  }
  const text = search.toString()
  return text.length > 0 ? `?${text}` : ''
}

export class AcpHrcSdkClient extends HrcClient {
  dispatchMobileQueueInput(input: DispatchTurnRequest): Promise<DispatchTurnResponse> {
    return this.postJson('/v1/turns', input, AbortSignal.timeout(10_000))
  }

  async readMobileQueueRun(
    hostSessionId: string,
    generation: number,
    dispatchIdempotencyKey: string,
    ownerRunId?: string
  ): Promise<HrcRunRecord | undefined> {
    const result = await this.unixFetch(
      `/v1/runs${query({ hostSessionId, generation, dispatchIdempotencyKey, runId: ownerRunId, limit: 2 })}`,
      { method: 'GET', signal: AbortSignal.timeout(5_000) }
    )
    if (!result.ok) await this.throwTypedError(result)
    const runs = (await result.json()) as HrcRunRecord[]
    if (
      !Array.isArray(runs) ||
      runs.length > 1 ||
      runs.some(
        (run) =>
          typeof run.runId !== 'string' ||
          run.runId.length === 0 ||
          (ownerRunId !== undefined && run.runId !== ownerRunId) ||
          run.hostSessionId !== hostSessionId ||
          run.generation !== generation ||
          run.dispatchIdempotencyKey !== dispatchIdempotencyKey
      )
    ) {
      throw new Error('HRC did not return an exact queue run lookup.')
    }
    return runs[0]
  }

  readNodeLoad(node: string): Promise<HrcNodeLoad> {
    return this.getJson(`/v1/node/load${query({ node })}`)
  }

  /** Which generations of a seat can be resumed. The caller checks the answer; an older HRC has none. */
  async listSessionGenerations(
    input: SessionGenerationsQuery,
    timeoutMs: number
  ): Promise<unknown> {
    const response = await this.unixFetch(`/v1/sessions/generations${query(input)}`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) await this.throwTypedError(response)
    return response.json()
  }

  /** Thread routes use HRC's independently fenced continuity work register. */
  getSessionWork(scopeRef: string): Promise<SessionWorkState> {
    return this.getJson(`/v1/sessions/work?scopeRef=${encodeURIComponent(scopeRef)}&laneRef=main`)
  }

  async putSessionWork(input: SessionWorkWrite, principalRef: string): Promise<SessionWorkState> {
    const response = await this.unixFetch('/v1/sessions/work', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-hrc-principal-ref': principalRef },
      body: JSON.stringify({ ...input, laneRef: 'main' }),
    })
    if (!response.ok) await this.throwTypedError(response)
    return (await response.json()) as SessionWorkState
  }

  /** `GET /v1/seat-handoffs` (T-12715): what `prae seat handoff find` reads. */
  listSeatHandoffs(query: ListSeatHandoffsQuery): Promise<{ handoffs: HrcSeatHandoff[] }> {
    const params = new URLSearchParams()
    if (query.scopeRef !== undefined) params.set('scopeRef', query.scopeRef)
    if (query.project !== undefined) params.set('project', query.project)
    if (query.all === true) params.set('all', 'true')
    return this.getJson(`/v1/seat-handoffs?${params}`)
  }

  /**
   * `POST /v1/sessions/read` by host session id (hrc-runtime T-14818): in
   * request order, each the `GET /v1/sessions/by-host/:id` record, or a
   * `not_found` slot. At most 500 ids.
   */
  async readSessionsByHostSessionIds(hostSessionIds: string[]): Promise<HrcHostSessionReadItem[]> {
    const reply = await this.postJson<{ items: HrcHostSessionReadItem[] }>('/v1/sessions/read', {
      hostSessionIds,
    })
    return reply.items
  }

  /**
   * `POST /v1/runtimes/read` by host session id with `all` (hrc-runtime
   * T-14818): the rows of `GET /v1/runtimes?hostSessionId=&all=true` for each
   * id, terminal statuses included. At most 500 ids.
   */
  async readRuntimesByHostSessionIds(hostSessionIds: string[]): Promise<HrcRuntimeSnapshot[]> {
    const reply = await this.postJson<{ runtimes: HrcRuntimeSnapshot[] }>('/v1/runtimes/read', {
      hostSessionIds,
      all: true,
    })
    return reply.runtimes
  }
}
